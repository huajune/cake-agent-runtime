import { Injectable, Logger } from '@nestjs/common';
import { TypesafeClientService } from '@infra/typesafe/typesafe-client.service';
import {
  TYPESAFE_ERROR_KIND,
  TypesafeRequestError,
  type TypesafeErrorKind,
} from '@infra/typesafe/typesafe.types';
import { asRecord } from '@infra/utils/object.util';
import { redactCandidatePhones } from '@resolution/candidate/phone';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { OUTPUT_SEMANTIC_QUESTIONS, OUTPUT_SEMANTIC_SETTINGS } from './rules/semantic-output.rule';

export const OUTPUT_SEMANTIC_UNAVAILABLE = 'output_semantic_unavailable';
type OutputSemanticAssessment =
  | { status: 'ok'; scores: Record<string, number> }
  | { status: 'unavailable'; errorKind: TypesafeErrorKind };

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

  async assess(
    reply: string,
    toolCalls: readonly AgentToolCall[],
    contactName?: string,
  ): Promise<OutputSemanticAssessment> {
    let text = redactCandidatePhones(removeVerifiedFormFields(reply, toolCalls), '[手机号]');
    const name = contactName?.trim();
    if (name) text = text.split(name).join('[候选人]');
    if (!text) return { status: 'ok', scores: {} };
    try {
      const result = await this.client.systemOne(
        {
          model: OUTPUT_SEMANTIC_SETTINGS.model,
          state: { replyText: text },
          questions: OUTPUT_SEMANTIC_QUESTIONS,
        },
        OUTPUT_SEMANTIC_SETTINGS.timeoutMs,
      );
      if (result.model !== OUTPUT_SEMANTIC_SETTINGS.model) {
        throw new TypesafeRequestError(
          TYPESAFE_ERROR_KIND.INVALID_RESPONSE,
          '出站 Jev 返回的模型版本与请求不符',
        );
      }
      return { status: 'ok', scores: result.nouls };
    } catch (error) {
      const errorKind =
        error instanceof TypesafeRequestError ? error.kind : TYPESAFE_ERROR_KIND.NETWORK;
      this.logger.warn(`出站 Jev 判定不可用 kind=${errorKind}`);
      return { status: 'unavailable', errorKind };
    }
  }
}
