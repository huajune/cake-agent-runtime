import type { RuleCheckInput } from '@agent/guardrail/output/rules/hard-rules.service';
import {
  prepareSemanticOutputRequests,
  type SemanticOutputRuleId,
} from '@agent/guardrail/output/rules/topics';

export function evidenceFor(
  id: SemanticOutputRuleId,
  toolCalls: RuleCheckInput['toolCalls'],
  context: Partial<RuleCheckInput> = {},
) {
  return prepareSemanticOutputRequests(
    { replyText: '测试草稿', toolCalls, ...context },
    '测试草稿',
  ).find((request) => request.ids.includes(id))?.state;
}
