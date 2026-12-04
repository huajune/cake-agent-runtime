import { OUTPUT_SCENARIOS } from './topics';
import { findingFromPolicy, type OutputRuleCatalogDefinition } from './topics/policy';
import type { RuleContradiction } from './types';

type Policy = (typeof OUTPUT_SCENARIOS)[number]['policy'];
export type OutputRuleId = Policy['id'];
export type OutputRuleCatalogMetadata = OutputRuleCatalogDefinition<OutputRuleId>;
type PerHitFeedbackRuleId = Extract<Policy, { feedbackSource: 'per_hit' }>['id'];

export const OUTPUT_RULE_CATALOG = OUTPUT_SCENARIOS.map((rule) => rule.policy);
export const OUTPUT_RULE_IDS = OUTPUT_RULE_CATALOG.map((rule) => rule.id);

const OUTPUT_RULE_BY_ID = new Map<string, OutputRuleCatalogMetadata>(
  OUTPUT_RULE_CATALOG.map((rule) => [rule.id, rule]),
);

/** 外部 runtime override 的未知配置仍由调用方忽略；规则执行不能静默使用缺省策略。 */
export function isOutputRuleId(id: string): id is OutputRuleId {
  return OUTPUT_RULE_BY_ID.has(id);
}

export function getOutputRule(id: OutputRuleId): OutputRuleCatalogMetadata {
  const rule = OUTPUT_RULE_BY_ID.get(id);
  if (!rule) throw new Error(`Unregistered output rule: ${id}`);
  return rule;
}

/** detector 只提供命中事实，默认动作与反馈只能由登记目录决定。 */
export function createOutputRuleFinding<Id extends OutputRuleId>(
  id: Id,
  label?: string,
  ...feedback: Id extends PerHitFeedbackRuleId ? [feedbackToGenerator?: string] : []
): RuleContradiction {
  return findingFromPolicy(getOutputRule(id), label, feedback[0]);
}
