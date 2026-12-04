import type { SystemOneNoulQuestion } from '@infra/typesafe/typesafe.types';
import type { EvidenceContext } from '../jev/redact-evidence';
import type { OutputRuleCatalogDefinition } from './policy';
import type { OutputGuardContext, RuleContradiction } from '../types';

export function noul(
  instructions: string,
  criteria?: SystemOneNoulQuestion['criteria'],
): SystemOneNoulQuestion {
  return { type: 'noul', instructions, ...(criteria && { criteria }) };
}

type Questions = SystemOneNoulQuestion | Record<string, SystemOneNoulQuestion>;

interface JevRule<Id extends string, Facts> {
  policy: OutputRuleCatalogDefinition<Id>;
  questions: Questions;
  applies?: (facts: Facts, aspect: string) => boolean;
}

interface LocalRule {
  policy: OutputRuleCatalogDefinition<string>;
  detect(input: OutputGuardContext, text: string): RuleContradiction<string> | null;
}

export interface SemanticOutputRequest<Id extends string = string> {
  ids: Id[];
  state: Record<string, unknown>;
  questions: Record<string, SystemOneNoulQuestion>;
}

function isSingleQuestion(questions: Questions): questions is SystemOneNoulQuestion {
  return questions.type === 'noul';
}

/** 每个主题各发一次请求。共享证据只投影一次，每个场景按自己的适用条件独立评分。 */
export function defineTopic<
  Facts,
  const Rules extends readonly JevRule<string, NoInfer<Facts>>[],
  const Local extends readonly LocalRule[],
>(topic: {
  evidence(ctx: EvidenceContext): { facts: Facts; state: Record<string, unknown> };
  rules: Rules;
  local: Local;
  replyOnly?: true;
}) {
  type Id = Rules[number]['policy']['id'];
  const rules: readonly JevRule<Id, Facts>[] = topic.rules;
  const ids = rules.map((rule) => rule.policy.id);
  const prefix = topic.replyOnly
    ? '只审查招聘者将要发送的 replyText。'
    : '只审查招聘者将要发送的 replyText。userMessage 是候选人发言；toolCalls 和其他字段是当时可用证据。';
  const checks = rules.flatMap(({ policy: { id }, questions, applies }) => {
    const singleQuestion = isSingleQuestion(questions);
    const entries: [string, SystemOneNoulQuestion][] = singleQuestion
      ? [[id, questions]]
      : Object.entries(questions);
    return entries.map(([aspect, q]) => ({
      id,
      aspect,
      applies,
      key: singleQuestion ? id : id + '__' + aspect,
      question: { ...q, instructions: prefix + q.instructions },
    }));
  });
  function prepare(ctx: EvidenceContext): SemanticOutputRequest<Id> | undefined {
    const enabled = (id: Id) => ctx.input.hardRuleOverrides?.[id] !== 'off';
    if (!ids.some(enabled)) return;
    const { state, facts } = topic.evidence(ctx);
    const eligibleChecks = checks.filter((check) => check.applies?.(facts, check.aspect) !== false);
    const eligible = [...new Set(eligibleChecks.map((check) => check.id))];
    if (!eligible.some(enabled)) return;
    return {
      ids: eligible,
      state,
      questions: Object.fromEntries(eligibleChecks.map((check) => [check.key, check.question])),
    };
  }
  return { rules: topic.rules, local: topic.local, ids, checks, prepare };
}
