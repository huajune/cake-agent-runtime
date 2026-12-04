import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { JobsFacts } from './topic';

export const rule = {
  catalogOrder: 22,
  policy: definePolicy({
    id: 'requested_brand_mismatch',
    businessRule: 'GP-03',
    ...jevExecution('jobs/requested-brand-mismatch'),
    // 降 observe：结构化标题解析可能把门店名当品牌名，确定性修复易改坏正确回复。
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '候选人/工具已指定品牌，回复却结构化推荐了其它品牌的岗位。',
    riskGoal: '候选人指定品牌时不得静默跨品牌推荐，须先说明未找到并征得接受。',
    exogenousSignal: 'Jev 核对草稿与本轮工具、按岗位归属的会话事实和历史查询。',
  }),
  questions: noul(
    '查岗回执明确只应用一个品牌，草稿的岗位推荐卡却换成其他品牌吗？同品牌数字别称、只写店名地标、多品牌并选或仅讨论备选均不算。',
  ),
  applies: ({ hasJobList }: JobsFacts) => hasJobList,
};
