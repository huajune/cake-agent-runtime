import { Injectable, Logger } from '@nestjs/common';
import { TypesafeClientService } from '@infra/typesafe/typesafe-client.service';
import {
  TYPESAFE_ERROR_KIND,
  TypesafeRequestError,
  type TypesafeErrorKind,
} from '@infra/typesafe/typesafe.types';
import { asRecord } from '@infra/utils/object.util';
import type { SemanticOutputRequest } from './rules/define-topic';
import type { RuleCheckInput } from './rules/hard-rules.service';
import { getOutputRule } from './output-rule-catalog';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import {
  prepareSemanticOutputRequests,
  ruleScores,
  OUTPUT_SEMANTIC_SETTINGS,
} from './rules/topics';

export const OUTPUT_SEMANTIC_UNAVAILABLE = 'output_semantic_unavailable';
type OutputSemanticAssessment =
  | { status: 'ok'; scores: Record<string, number>; reasoningOnly?: true }
  | { status: 'unavailable'; scores: Record<string, number>; errorKind: TypesafeErrorKind };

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
export class SemanticOutputGuardService {
  private readonly logger = new Logger(SemanticOutputGuardService.name);
  constructor(private readonly client: TypesafeClientService) {}

  async assess(input: RuleCheckInput): Promise<OutputSemanticAssessment> {
    const reply = removeVerifiedFormFields(input.replyText, input.toolCalls ?? []);
    if (!reply) return { status: 'ok', scores: {} };
    const requests = prepareSemanticOutputRequests(input, reply);
    const results = await Promise.allSettled(requests.map((request) => this.score(request)));
    const nouls: Record<string, number> = {};
    let unavailable: TypesafeErrorKind | undefined;
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        Object.assign(nouls, result.value);
        return;
      }
      const error = result.reason;
      const kind = error instanceof TypesafeRequestError ? error.kind : TYPESAFE_ERROR_KIND.NETWORK;
      const ids = requests[i].ids;
      this.logger.warn(`出站 Jev 判定不可用 kind=${kind} rules=${ids.join(',')}`);
      if (
        ids.some((id) => !input.hardRuleOverrides?.[id] && getOutputRule(id).action !== 'observe')
      )
        unavailable ??= kind;
    });
    const scores = ruleScores(nouls);
    if (unavailable) return { status: 'unavailable', scores, errorKind: unavailable };
    // 过滤过的真实报名表字段也属于候选人正文，不能按剩下的文字判整条为独白。
    const reasoningOnly =
      reply === input.replyText.trim() &&
      nouls.internal_output_leak__reasoning_only >= OUTPUT_SEMANTIC_SETTINGS.threshold;
    return { status: 'ok', scores, ...(reasoningOnly && { reasoningOnly: true }) };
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
