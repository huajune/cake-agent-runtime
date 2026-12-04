import { topic as reply } from './reply/topic';
import { topic as identity } from './identity/topic';
import { topic as recruitment } from './recruitment/topic';
import { topic as jobs } from './jobs/topic';
import { topic as interview } from './interview/topic';
import { topic as booking } from './booking/topic';
import { topic as pay } from './pay/topic';

export const OUTPUT_TOPICS = { reply, identity, recruitment, jobs, interview, booking, pay };
type OutputTopic = (typeof OUTPUT_TOPICS)[keyof typeof OUTPUT_TOPICS];
type JevScenario = OutputTopic['rules'][number];
type LocalScenario = OutputTopic['local'][number];
export const JEV_RULES = Object.values(OUTPUT_TOPICS).flatMap((topic): JevScenario[] => [
  ...topic.rules,
]);
export const LOCAL_RULES = Object.values(OUTPUT_TOPICS)
  .flatMap((topic): LocalScenario[] => [...topic.local])
  .sort((a, b) => a.catalogOrder - b.catalogOrder);
export const OUTPUT_SCENARIOS = [...JEV_RULES, ...LOCAL_RULES].sort(
  (a, b) => a.catalogOrder - b.catalogOrder,
);
export type SemanticOutputRuleId = JevScenario['policy']['id'];
export const OUTPUT_SEMANTIC_RULE_IDS = JEV_RULES.map((rule) => rule.policy.id);
