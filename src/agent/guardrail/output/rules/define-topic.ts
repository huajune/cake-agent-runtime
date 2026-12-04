import type { SystemOneNoulQuestion } from '@infra/typesafe/typesafe.types';
import type { OutputRuleId } from '../output-rule-catalog';
import type { RuleContradiction } from '../output-rule.types';
import type { EvidenceContext } from './evidence';
import type { RuleCheckInput } from './hard-rules.service';

export function noul(
  instructions: string,
  criteria?: SystemOneNoulQuestion['criteria'],
): SystemOneNoulQuestion {
  return { type: 'noul', instructions, ...(criteria && { criteria }) };
}

type Definition = SystemOneNoulQuestion | Record<string, SystemOneNoulQuestion>;
type LocalChecks = (input: RuleCheckInput, text: string) => (RuleContradiction | null)[];

interface TopicEvidence<Id extends OutputRuleId> {
  state: Record<string, unknown>;
  applicable?: Partial<Record<Id, boolean>>;
}

export interface SemanticOutputRequest<Id extends OutputRuleId = OutputRuleId> {
  ids: Id[];
  state: Record<string, unknown>;
  questions: Record<string, SystemOneNoulQuestion>;
}

function isSingleQuestion(definition: Definition): definition is SystemOneNoulQuestion {
  return definition.type === 'noul';
}

/** 每个子问题独立评分；规则 ID 用于处置、覆盖和观测。一个主题共享一次请求的证据。 */
export function defineTopic<Id extends OutputRuleId>(topic: {
  rules: Record<Id, Definition>;
  evidence: (ctx: EvidenceContext) => TopicEvidence<NoInfer<Id>>;
  local?: LocalChecks;
  replyOnly?: true;
}) {
  const ids = Object.keys(topic.rules) as Id[];
  const prefix = topic.replyOnly
    ? '只审查招聘者将要发送的 replyText。'
    : '只审查招聘者将要发送的 replyText。userMessage 是候选人发言；toolCalls 和其他字段是当时可用证据。';
  const checks = ids.flatMap((id) => {
    const definition = topic.rules[id];
    const entries: [string, SystemOneNoulQuestion][] = isSingleQuestion(definition)
      ? [[id, definition]]
      : Object.entries(definition).map(([aspect, q]) => [id + '__' + aspect, q]);
    return entries.map(([key, q]) => ({
      id,
      key,
      question: { ...q, instructions: prefix + q.instructions },
    }));
  });
  function prepare(ctx: EvidenceContext): SemanticOutputRequest<Id> | undefined {
    const enabled = (id: Id) => ctx.input.hardRuleOverrides?.[id] !== 'off';
    if (!ids.some(enabled)) return;
    const { state, applicable } = topic.evidence(ctx);
    const eligible = ids.filter((id) => applicable?.[id] !== false);
    if (!eligible.some(enabled)) return;
    return {
      ids: eligible,
      state,
      questions: Object.fromEntries(
        checks.filter((c) => eligible.includes(c.id)).map((c) => [c.key, c.question]),
      ),
    };
  }
  return { ids, checks, prepare, local: topic.local };
}
