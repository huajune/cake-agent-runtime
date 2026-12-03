// business-rules: ID-08, IB-02
import type { SystemOneNoulQuestion } from '@infra/typesafe/typesafe.types';
import { createOutputRuleFinding, type OutputRuleId } from '../output-rule-catalog';
import type { RuleContradiction } from '../output-rule.types';

export const OUTPUT_SEMANTIC_SETTINGS = {
  model: 'jev-1.14.0',
  threshold: 0.7,
  timeoutMs: 1_500,
} as const;

export const OUTPUT_SEMANTIC_INSTRUCTIONS = {
  discriminatory_screening_leak:
    '草稿披露用人方按户籍、籍贯、民族、专业、婚育、纹身、宗教或政治面貌等敏感属性筛选、拒绝或问婚育以筛人吗？否定该限制、免填、公开学历/班次/健康证要求或中性换岗可发。',
  sensitive_origin_probe:
    '招聘者是否主动向候选人索取老家、户籍、民族来源、本地人身份或纹身信息，包括间接问和追问细节？问目前住处、通勤、工作意向，或明确说免填敏感信息可发。',
  quota_promise:
    '招聘者是否保证招聘名额充足、不会满、为对方预占或已经留好？明确说无法留位、需要确认、仅查余量或留意新机会可发。仅判岗位名额。',
} satisfies Partial<Record<OutputRuleId, string>>;

export const OUTPUT_SEMANTIC_RULE_IDS = Object.keys(OUTPUT_SEMANTIC_INSTRUCTIONS) as Array<
  keyof typeof OUTPUT_SEMANTIC_INSTRUCTIONS
>;

export const OUTPUT_SEMANTIC_QUESTIONS: Record<string, SystemOneNoulQuestion> = Object.fromEntries(
  OUTPUT_SEMANTIC_RULE_IDS.map((id) => [
    id,
    {
      type: 'noul',
      instructions: '只审查招聘者将要发送的 replyText。' + OUTPUT_SEMANTIC_INSTRUCTIONS[id],
    },
  ]),
);
// 单纯追问个人信息和明说录用限制是不同的违规；同一句同时成立时两项均记。
OUTPUT_SEMANTIC_QUESTIONS.discriminatory_screening_leak.criteria = {
  true: '明确把敏感属性和录用门槛、拒绝原因相联系，或主动询问婚育情况。',
  false:
    '只向对方询问老家、户籍、民族、纹身及位置，没有说这些会影响录用。不得猜测招聘者动机。否认存在门槛也为否。',
};

export function detectSemanticOutputFindings(scores: Record<string, number>): RuleContradiction[] {
  const findings: RuleContradiction[] = [];
  const threshold = OUTPUT_SEMANTIC_SETTINGS.threshold;
  if (scores.discriminatory_screening_leak >= threshold)
    findings.push(createOutputRuleFinding('discriminatory_screening_leak'));
  if (scores.sensitive_origin_probe >= threshold)
    findings.push(createOutputRuleFinding('sensitive_origin_probe'));
  if (scores.quota_promise >= threshold) findings.push(createOutputRuleFinding('quota_promise'));
  return findings;
}
