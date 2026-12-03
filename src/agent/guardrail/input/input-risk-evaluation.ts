import type { ConversationRiskSideEffectIntent } from '@agent/runner/turn-side-effect.types';
import type { InputRiskRule } from './input-rule-catalog';
import type { RiskInterceptEvaluation } from './risk-intercept.service';

/**
 * 入站风险命中统一收口成 `conversation_risk` 意图：关键词规则与语义判定共用目录里的
 * 标签与告警摘要，只在 `source` 与 `reason` 上区分来源。
 */
export function buildInputRiskEvaluation(params: {
  rule: InputRiskRule;
  reason: string;
  content: string;
  source: ConversationRiskSideEffectIntent['source'];
}): RiskInterceptEvaluation {
  const { rule, reason, content, source } = params;
  return {
    hit: true,
    riskType: rule.riskType,
    reason,
    label: rule.riskLabel,
    sideEffect: {
      kind: 'conversation_risk',
      source,
      riskType: rule.riskType,
      riskLabel: rule.riskLabel,
      summary: rule.summary,
      reason,
      currentMessageContent: content,
    },
  };
}
