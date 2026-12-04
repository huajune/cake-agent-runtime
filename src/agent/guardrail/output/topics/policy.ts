import type { BusinessRuleLink } from '@shared-types/business-rule.types';
import {
  GUARDRAIL_DATA_SENSITIVITY,
  GUARDRAIL_FEEDBACK_POLICY,
  type GuardrailPriority,
} from '@shared-types/guardrail.contract';
import {
  deriveRulePolicy,
  type GuardrailRuleAction,
  type OutputRulePolicy,
  type RuleContradiction,
} from '../types';

/**
 * 登记确定性检查和 Jev 语义判定共用的草稿处置、风险与修复反馈。
 * observe 哨兵只落档不改变出站裁决；新规则一律 observe
 * 入场，升档须 ≥2 周判例且精确率 ≥90%。
 */
export interface OutputRuleCatalogDefinition<Id extends string>
  extends OutputRulePolicy,
    BusinessRuleLink {
  id: Id;
  action: GuardrailRuleAction;
  priority: GuardrailPriority;
  /** 相对 src/ 的实际执行文件；聚合目录直接复用，不再维护第二张映射。 */
  source: string;
  /** 场景模块导出的运行时定义。 */
  entrypoint: string;
  /** 仅结构化回执的具体时间/场景允许逐次命中提供反馈，其余反馈统一来自目录。 */
  feedbackSource: 'catalog' | 'per_hit';
  description: string;
  riskGoal: string;
  exogenousSignal: string;
  residualRisk: string;
  verification: string;
  repairToolNames: readonly string[];
}

type OutputRuleCatalogSeed = Omit<
  OutputRuleCatalogDefinition<string>,
  keyof OutputRulePolicy | 'feedbackSource'
> &
  Partial<OutputRulePolicy> & { feedbackSource?: 'per_hit' };

type PolicyFor<T extends OutputRuleCatalogSeed> = OutputRuleCatalogDefinition<T['id']> & {
  feedbackSource: T extends { feedbackSource: 'per_hit' } ? 'per_hit' : 'catalog';
};

export function definePolicy<const T extends OutputRuleCatalogSeed>(rule: T): PolicyFor<T> {
  const derived = deriveRulePolicy(rule.action);
  return {
    ...derived,
    allowFailOpen: rule.allowFailOpen ?? true,
    severity: rule.severity ?? rule.priority,
    dataSensitivity: rule.dataSensitivity ?? GUARDRAIL_DATA_SENSITIVITY.NONE,
    feedbackPolicy:
      rule.feedbackPolicy ??
      (derived.currentReplySendable
        ? GUARDRAIL_FEEDBACK_POLICY.NONE
        : GUARDRAIL_FEEDBACK_POLICY.PLAIN_POLICY),
    feedbackToGenerator:
      rule.feedbackToGenerator ??
      (derived.currentReplySendable
        ? ''
        : '上一版回复触发出站守卫。只删除或修正违规部分，保留工具已确认事实，只输出候选人可见回复。'),
    repairToolNames: [],
    feedbackSource: 'catalog',
    ...rule,
  } as PolicyFor<T>;
}

export function jevExecution(scene: string) {
  return {
    source: 'agent/guardrail/output/topics/' + scene + '.jev.ts',
    entrypoint: 'rule',
    verification: 'tests/agent/guardrail/output/jev/evaluator.service.spec.ts',
    residualRisk: '依赖 Jev 对措辞、指代和现有证据的理解，逐项误报与漏报见出站评测。',
  };
}

export function findingFromPolicy<Id extends string>(
  rule: OutputRuleCatalogDefinition<Id>,
  label?: string,
  feedbackToGenerator?: string,
): RuleContradiction<Id> {
  if (feedbackToGenerator !== undefined && rule.feedbackSource !== 'per_hit') {
    throw new Error(`Output rule does not allow per-hit feedback: ${rule.id}`);
  }
  return {
    ruleId: rule.id,
    label: label ?? rule.description,
    action: rule.action,
    ...deriveRulePolicy(rule.action),
    allowFailOpen: rule.allowFailOpen,
    severity: rule.severity,
    dataSensitivity: rule.dataSensitivity,
    feedbackPolicy: rule.feedbackPolicy,
    feedbackToGenerator: feedbackToGenerator ?? rule.feedbackToGenerator,
    repairToolNames: rule.repairToolNames,
  };
}
