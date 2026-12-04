import type { OutputGuardContext } from '@agent/guardrail/output/types';
import { type SemanticOutputRuleId } from '@agent/guardrail/output/topics';
import { prepareSemanticOutputRequests } from '@agent/guardrail/output/jev/questions';

export function evidenceFor(
  id: SemanticOutputRuleId,
  toolCalls: OutputGuardContext['toolCalls'],
  context: Partial<OutputGuardContext> = {},
) {
  return prepareSemanticOutputRequests(
    { replyText: '测试草稿', toolCalls, ...context },
    '测试草稿',
  ).find((request) => request.ids.includes(id))?.state;
}
