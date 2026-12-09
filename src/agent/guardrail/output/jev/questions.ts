import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { createEvidenceContext } from './redact-evidence';
import type { OutputGuardContext, RuleContradiction } from '../types';
import { createOutputRuleFinding } from '../output-rule-catalog';
import type { SemanticOutputRequest } from '../topics/define-topic';
import { JEV_RULES, OUTPUT_TOPICS, type SemanticOutputRuleId } from '../topics';
export const OUTPUT_SEMANTIC_SETTINGS = {
  model: 'jev-1.14.0',
  threshold: 0.7,
  timeoutMs: 1_500,
} as const;

export function prepareSemanticOutputRequests(
  input: OutputGuardContext,
  reply: string,
): SemanticOutputRequest<SemanticOutputRuleId>[] {
  const ctx = createEvidenceContext(input, reply);
  return Object.values(OUTPUT_TOPICS).flatMap(
    (topic): SemanticOutputRequest<SemanticOutputRuleId>[] => {
      const request = topic.prepare(ctx);
      return request ? [request] : [];
    },
  );
}

const questionOwners = new Map<string, SemanticOutputRuleId>();
for (const theme of Object.values(OUTPUT_TOPICS)) {
  for (const check of theme.checks) questionOwners.set(check.key, check.id);
}

export function ruleForQuestion(key: string): SemanticOutputRuleId {
  const id = questionOwners.get(key);
  if (!id) throw new Error('Unknown output guard question: ' + key);
  return id;
}

/** 一个子问题命中即达到该规则阈值；同一规则最多发出一条 finding。 */
export function ruleScores(nouls: Record<string, number>): Record<string, number> {
  const scores: Record<string, number> = {};
  for (const [key, probability] of Object.entries(nouls)) {
    const id = ruleForQuestion(key);
    scores[id] = Math.max(scores[id] ?? 0, probability);
  }
  return scores;
}

export function detectSemanticOutputFindings(
  scores: Record<string, number>,
  toolCalls: readonly AgentToolCall[],
  localHits: readonly SemanticOutputRuleId[] = [],
): RuleContradiction[] {
  return JEV_RULES.filter(
    (rule) =>
      localHits.includes(rule.policy.id) ||
      scores[rule.policy.id] >= OUTPUT_SEMANTIC_SETTINGS.threshold,
  ).map((rule) =>
    'feedback' in rule
      ? createOutputRuleFinding(rule.policy.id, undefined, rule.feedback(toolCalls))
      : createOutputRuleFinding(rule.policy.id),
  );
}
