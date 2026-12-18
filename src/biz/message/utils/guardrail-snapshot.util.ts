import { isRecord } from '@infra/utils/object.util';
import type { GuardrailTurnTrace, OutputSemanticReview } from '@shared-types/guardrail.contract';

// 逐题分与回合快照同寿命。主表只保留紧凑裁决，列表和统计查询不拉取整组题目。
export function splitGuardrailScores(trace: GuardrailTurnTrace | undefined, response: unknown) {
  if (
    !trace?.steps.some((step) => step.semanticReview) ||
    (response != null && !isRecord(response))
  )
    return { trace, response };
  const guardrailScores: Partial<Record<'first' | 'revised', OutputSemanticReview>> = {};
  const steps = trace.steps.map(({ semanticReview, ...summary }) => {
    if (semanticReview) guardrailScores[summary.stage] = semanticReview;
    return summary;
  });
  return {
    trace: { ...trace, steps },
    response: { ...(isRecord(response) ? response : {}), guardrailScores },
  };
}
