import { createEvidenceContext } from './evidence';
import type { SemanticOutputRequest } from './define-topic';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { createOutputRuleFinding, OUTPUT_RULE_IDS } from '../output-rule-catalog';
import type { RuleContradiction } from '../output-rule.types';
import type { RuleCheckInput } from './hard-rules.service';
import { topic as reply } from './reply/topic';
import { topic as identity } from './identity/topic';
import { topic as recruitment } from './recruitment/topic';
import { topic as jobs } from './jobs/topic';
import { interviewChangeFeedback, topic as interview } from './interview/topic';
import { bookingReceiptFeedback, topic as booking } from './booking/topic';
import { topic as pay } from './pay/topic';

export const OUTPUT_SEMANTIC_SETTINGS = {
  model: 'jev-1.14.0',
  threshold: 0.7,
  timeoutMs: 1_500,
} as const;

export const OUTPUT_TOPICS = { reply, identity, recruitment, jobs, interview, booking, pay };
export type SemanticOutputRuleId =
  (typeof OUTPUT_TOPICS)[keyof typeof OUTPUT_TOPICS]['ids'][number];
export const OUTPUT_SEMANTIC_RULE_IDS = Object.values(OUTPUT_TOPICS).flatMap(
  (theme): SemanticOutputRuleId[] => theme.ids,
);

export function prepareSemanticOutputRequests(
  input: RuleCheckInput,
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

export function detectLocalOutputFindings(
  input: RuleCheckInput,
  text: string,
): RuleContradiction[] {
  return Object.values(OUTPUT_TOPICS)
    .flatMap((theme) => theme.local?.(input, text) ?? [])
    .filter((hit): hit is RuleContradiction => hit !== null)
    .sort((a, b) => OUTPUT_RULE_IDS.indexOf(a.ruleId) - OUTPUT_RULE_IDS.indexOf(b.ruleId));
}

export function detectSemanticOutputFindings(
  scores: Record<string, number>,
  toolCalls: readonly AgentToolCall[] = [],
): RuleContradiction[] {
  return OUTPUT_SEMANTIC_RULE_IDS.filter(
    (id) => scores[id] >= OUTPUT_SEMANTIC_SETTINGS.threshold,
  ).map((id) => {
    if (id === 'booking_receipt_mismatch')
      return createOutputRuleFinding(id, undefined, bookingReceiptFeedback(toolCalls));
    if (id === 'interview_time_change_unconfirmed')
      return createOutputRuleFinding(id, undefined, interviewChangeFeedback(toolCalls));
    return createOutputRuleFinding(id);
  });
}
