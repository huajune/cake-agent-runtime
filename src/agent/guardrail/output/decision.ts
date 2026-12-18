import type { HardRuleOverrides } from '@biz/hosting-config/types/hosting-config.types';
import {
  GUARDRAIL_ACTION,
  GUARDRAIL_DECISION,
  GUARDRAIL_FEEDBACK_POLICY,
  GUARDRAIL_PRIORITY,
  GUARDRAIL_REPAIR_MODE,
  GUARDRAIL_RISK_LEVEL,
  type GuardrailRiskLevel,
  type GuardViolation,
  type OutputDecision,
} from '@shared-types/guardrail.contract';
import {
  OUTPUT_SEMANTIC_UNAVAILABLE,
  deriveRulePolicy,
  type OutputRuleOverrideHit,
  type OutputGuardDecision,
  type OutputFindings,
  type RuleContradiction,
} from './types';

/** 覆盖仅作用于实际命中的规则，关闭的命中仍留下审计标记。 */
export function resolveFindings(
  contradictions: RuleContradiction[],
  overrides?: HardRuleOverrides,
): OutputFindings {
  if (!overrides || !Object.keys(overrides).length)
    return { hit: contradictions.length > 0, contradictions };
  const overrideHitsByKey = new Map<string, OutputRuleOverrideHit>();
  const effectiveContradictions = contradictions.flatMap((contradiction) => {
    const mode = overrides[contradiction.ruleId];
    if (mode !== 'off' && mode !== 'observe') return [contradiction];

    const hit = { ruleId: contradiction.ruleId, mode };
    overrideHitsByKey.set(`${mode}:${contradiction.ruleId}`, hit);
    if (mode === 'off') return [];

    return [
      {
        ...contradiction,
        action: GUARDRAIL_ACTION.OBSERVE,
        ...deriveRulePolicy(GUARDRAIL_ACTION.OBSERVE),
        allowFailOpen: true,
      },
    ];
  });

  const overrideHits = [...overrideHitsByKey.values()];
  return {
    hit: effectiveContradictions.length > 0,
    contradictions: effectiveContradictions,
    ...(overrideHits.length > 0 && { overrideHits }),
  };
}

export function decideOutput(
  ruleResult: OutputFindings,
  deterministicReply?: string,
): OutputGuardDecision {
  const contradictions = ruleResult.contradictions;
  const ruleIds = contradictions.map((rule) => rule.ruleId);
  const blockedRuleIds = contradictions
    .filter((rule) => rule.currentReplySendable === false)
    .map((rule) => rule.ruleId);
  const decision = mergeRuleDecision(contradictions);
  const overrideMarkers = buildHardRuleOverrideMarkers(ruleResult.overrideHits);

  let output: OutputGuardDecision;
  if (decision === GUARDRAIL_DECISION.REPLAN || decision === GUARDRAIL_DECISION.REPAIR) {
    const actionable = contradictions.filter((rule) => rule.currentReplySendable === false);
    output = {
      decision,
      riskLevel: resolveRuleRiskLevel(actionable),
      violations: actionable.map((rule) => ruleToViolation(rule, ruleResult.semanticFallback)),
      ruleIds,
      blockedRuleIds,
      ...(ruleResult.reasoningOnly && { reasoningOnly: true }),
      // 任一不可发送命中声明 replan，本轮修复即为同参重生成：首版整体作废，局部重写没有意义。
      repairMode: actionable.some((rule) => rule.repairMode === GUARDRAIL_REPAIR_MODE.REPLAN)
        ? GUARDRAIL_REPAIR_MODE.REPLAN
        : GUARDRAIL_REPAIR_MODE.REWRITE,
      repairToolNames: [],
      feedbackToGenerator: buildFeedbackToGenerator(actionable) || undefined,
    };
  } else {
    output = passDecision(ruleIds, blockedRuleIds);
  }

  return {
    ...output,
    ...(ruleResult.semanticReview && { semanticReview: ruleResult.semanticReview }),
    ...(ruleResult.protocolLeak && { protocolLeak: true }),
    ...(ruleResult.semanticFallback && { semanticFallback: ruleResult.semanticFallback }),
    ...(ruleResult.semanticUnavailable && {
      decision: GUARDRAIL_DECISION.REPAIR,
      riskLevel: GUARDRAIL_RISK_LEVEL.HIGH,
      reasonCode: OUTPUT_SEMANTIC_UNAVAILABLE,
    }),
    ...(deterministicReply === undefined ? {} : { deterministicReply }),
    ...(overrideMarkers.length === 0 ? {} : { overrideMarkers }),
  };
}

function passDecision(ruleIds: string[], blockedRuleIds: string[]): OutputGuardDecision {
  return {
    decision: GUARDRAIL_DECISION.PASS,
    riskLevel: GUARDRAIL_RISK_LEVEL.LOW,
    violations: [],
    ruleIds,
    blockedRuleIds,
    repairMode: GUARDRAIL_REPAIR_MODE.REWRITE,
  };
}

function mergeRuleDecision(contradictions: RuleContradiction[]): OutputDecision {
  const actions = contradictions.map((rule) => rule.action);
  if (actions.includes('replan')) return GUARDRAIL_DECISION.REPLAN;
  if (actions.includes('repair')) return GUARDRAIL_DECISION.REPAIR;
  if (actions.includes('observe')) return GUARDRAIL_DECISION.OBSERVE;
  return GUARDRAIL_DECISION.PASS;
}

function resolveRuleRiskLevel(rules: RuleContradiction[]): GuardrailRiskLevel {
  if (rules.some((rule) => rule.severity === GUARDRAIL_PRIORITY.P0)) {
    return GUARDRAIL_RISK_LEVEL.HIGH;
  }
  if (rules.some((rule) => rule.severity === GUARDRAIL_PRIORITY.P1)) {
    return GUARDRAIL_RISK_LEVEL.MEDIUM;
  }
  return GUARDRAIL_RISK_LEVEL.LOW;
}

function ruleToViolation(
  rule: RuleContradiction,
  fallback?: OutputFindings['semanticFallback'],
): GuardViolation {
  return {
    type: rule.ruleId,
    evidence:
      rule.feedbackPolicy === GUARDRAIL_FEEDBACK_POLICY.REDACTED
        ? '命中高敏感出站规则，证据已脱敏'
        : rule.label,
    suggestion:
      rule.feedbackToGenerator?.trim() ||
      `修正以消除「${rule.ruleId}」命中的问题，只输出候选人可见回复`,
    severity: rule.severity,
    dataSensitivity: rule.dataSensitivity,
    // 故障时被选中的关键项若在二审仍命中，不投递已知有误的回执。
    allowFailOpen: fallback?.localRuleIds.includes(rule.ruleId) ? false : rule.allowFailOpen,
    currentReplySendable: rule.currentReplySendable,
    feedbackPolicy: rule.feedbackPolicy,
    repairMode: rule.repairMode,
  };
}

function buildFeedbackToGenerator(rules: RuleContradiction[]): string {
  return rules
    .map((rule) => rule.feedbackToGenerator?.trim())
    .filter((line): line is string => Boolean(line))
    .join('\n');
}

function buildHardRuleOverrideMarkers(hits: OutputRuleOverrideHit[] | undefined): string[] {
  return Array.from(new Set((hits ?? []).map((hit) => `override:${hit.mode}:${hit.ruleId}`)));
}
