import { Injectable, Logger } from '@nestjs/common';
import { TypesafeClientService } from '@infra/typesafe/typesafe-client.service';
import {
  TYPESAFE_ERROR_KIND,
  TypesafeRequestError,
  type TypesafeErrorKind,
} from '@infra/typesafe/typesafe.types';
import { asRecord } from '@infra/utils/object.util';
import type { SemanticOutputRequest } from '../topics/define-topic';
import type { OutputGuardContext } from '../types';
import { isReasoningOnlyDraft } from '../topics/reply/internal-output-leak.jev';
import { getOutputRule } from '../output-rule-catalog';
import { localFallbackChecks } from '../fallback';
import { internalOnly } from '../fallback/internal';
import type { SemanticOutputRuleId } from '../topics';
import type {
  OutputSemanticFallbackTrace,
  OutputSemanticReview,
} from '@shared-types/guardrail.contract';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { prepareSemanticOutputRequests, ruleScores, OUTPUT_SEMANTIC_SETTINGS } from './questions';

type OutputSemanticAssessment = (
  | { status: 'ok'; scores: Record<string, number>; reasoningOnly?: true }
  | { status: 'unavailable'; scores: Record<string, number>; errorKind: TypesafeErrorKind }
) & {
  localHits?: SemanticOutputRuleId[];
  fallback?: OutputSemanticFallbackTrace;
  semanticReview?: OutputSemanticReview;
};

/** 只剔除与成功预检返回的表单字段逐行一致的内容，额外提问仍送审。 */
function removeVerifiedFormFields(reply: string, toolCalls: readonly AgentToolCall[]): string {
  const fields = new Set<string>();
  for (const call of toolCalls) {
    if (call.toolName !== 'duliday_interview_precheck' || call.status === 'error') continue;
    const result = asRecord(call.result);
    if (result?.success !== true) continue;
    const checklist = asRecord(result.bookingChecklist);
    if (!Array.isArray(checklist?.requiredFields) || typeof checklist.templateText !== 'string')
      continue;
    const labels = new Set(checklist.requiredFields);
    for (const line of checklist.templateText.split('\n')) {
      const text = line.trim();
      const colon = text.indexOf('：');
      if (colon > 0 && labels.has(text.slice(0, colon))) fields.add(text);
    }
  }
  return fields.size
    ? reply
        .split('\n')
        .filter((line) => !fields.has(line.trim()))
        .join('\n')
        .trim()
    : reply.trim();
}

@Injectable()
export class JevEvaluatorService {
  private readonly logger = new Logger(JevEvaluatorService.name);
  constructor(private readonly client: TypesafeClientService) {}

  async assess(input: OutputGuardContext): Promise<OutputSemanticAssessment> {
    const reply = removeVerifiedFormFields(input.replyText, input.toolCalls ?? []);
    if (!reply) return { status: 'ok', scores: {} };
    const requests = prepareSemanticOutputRequests(input, reply);
    const results = await Promise.allSettled(requests.map((request) => this.score(request)));
    const nouls: Record<string, number> = {};
    const missing = new Map<SemanticOutputRuleId, TypesafeErrorKind>();
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        Object.assign(nouls, result.value);
        return;
      }
      const error = result.reason;
      const kind = error instanceof TypesafeRequestError ? error.kind : TYPESAFE_ERROR_KIND.NETWORK;
      for (const id of requests[i].ids) missing.set(id, kind);
    });
    const scores = ruleScores(nouls);
    const recovery = missing.size ? this.checkLocally(input, reply, missing) : undefined;
    const { model, threshold } = OUTPUT_SEMANTIC_SETTINGS;
    const details = {
      ...(recovery && { localHits: recovery.hits, fallback: recovery.trace }),
      ...(Object.keys(nouls).length && { semanticReview: { model, threshold, scores: nouls } }),
    };
    if (recovery?.unavailable)
      return { status: 'unavailable', scores, errorKind: recovery.unavailable, ...details };
    const reasoningOnly = isReasoningOnlyDraft(
      input,
      reply,
      nouls,
      OUTPUT_SEMANTIC_SETTINGS.threshold,
    );
    const localReasoningOnly =
      recovery?.hits.includes('internal_output_leak') &&
      !input.hardRuleOverrides?.internal_output_leak &&
      reply === input.replyText.trim() &&
      internalOnly(reply);
    return {
      status: 'ok',
      scores,
      ...details,
      ...((reasoningOnly || localReasoningOnly) && { reasoningOnly: true }),
    };
  }

  private checkLocally(
    input: OutputGuardContext,
    reply: string,
    missing: Map<SemanticOutputRuleId, TypesafeErrorKind>,
  ) {
    const trace: OutputSemanticFallbackTrace = {
      errorKinds: [...new Set(missing.values())],
      localRuleIds: [],
      degradedRuleIds: [],
      failedLocalRuleIds: [],
    };
    const hits: SemanticOutputRuleId[] = [];
    let unavailable: TypesafeErrorKind | undefined;
    for (const [id, kind] of missing) {
      const check = localFallbackChecks.get(id);
      if (!check) {
        trace.degradedRuleIds.push(id);
        continue;
      }
      try {
        if (check(input, reply)) hits.push(id);
        trace.localRuleIds.push(id);
      } catch {
        trace.failedLocalRuleIds.push(id);
        if (!input.hardRuleOverrides?.[id] && getOutputRule(id).action !== 'observe')
          unavailable ??= kind;
      }
    }
    this.logger.warn(`出站 Jev 降级 ${JSON.stringify(trace)}`);
    return { hits, trace, unavailable };
  }

  private async score({
    questions,
    state,
  }: SemanticOutputRequest): Promise<Record<string, number>> {
    const result = await this.client.systemOne(
      {
        model: OUTPUT_SEMANTIC_SETTINGS.model,
        state,
        questions,
      },
      OUTPUT_SEMANTIC_SETTINGS.timeoutMs,
    );
    if (result.model !== OUTPUT_SEMANTIC_SETTINGS.model)
      throw new TypesafeRequestError(
        TYPESAFE_ERROR_KIND.INVALID_RESPONSE,
        '出站 Jev 返回的模型版本与请求不符',
      );
    return result.nouls;
  }
}
