import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { JobsFacts } from './topic';

export const rule = {
  catalogOrder: 14,
  policy: definePolicy({
    id: 'brand_alias_fuzzy_match_ignored',
    businessRule: 'GP-03',
    ...jevExecution('jobs/ignored-brand-alias'),
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '工具已高置信回指品牌，回复仍声称该品牌未找到。',
    riskGoal: '让品牌目录高置信回执得到一致使用。',
    exogenousSignal: 'Jev 核对草稿与本轮工具、按岗位归属的会话事实和历史查询。',
  }),
  questions: noul(
    '查岗回执给出唯一高可信品牌别名候选，草稿却否定找得到该品牌、跳过核对吗？候选相近难分、无回执、向对方核对或区分品牌和岗位库存可发。',
  ),
  applies: ({ hasJobList }: JobsFacts) => hasJobList,
};
