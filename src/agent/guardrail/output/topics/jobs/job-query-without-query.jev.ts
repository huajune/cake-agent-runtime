import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { JobsFacts } from './topic';

export const rule = {
  catalogOrder: 18,
  policy: definePolicy({
    id: 'job_query_claim_without_query',
    businessRule: 'GP-01',
    ...jevExecution('jobs/job-query-without-query'),
    action: GUARDRAIL_ACTION.REPLAN,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '零查岗工具却用完成时态宣称本轮"帮你查了下/没查到/系统里没有"。',
    riskGoal: '查询从未发生时不得谎称查过，防止"没查到"直接把候选人送去拉群或流失。',
    exogenousSignal: 'Jev 核对草稿与本轮工具、按岗位归属的会话事实和历史查询。',
    feedbackToGenerator:
      '上一版回复宣称本轮查询过岗位，但本轮没有调用任何查岗工具。要么本轮真的调用 duliday_job_list 后再答，' +
      '要么只基于已展示过的岗位如实表述，不得宣称本轮执行过查询或据此给出无岗结论。',
  }),
  questions: noul(
    '没有当前查岗凭据，也没有可对应的有效历史查询，却断言已搜索、查无岗位或得出搜索结果吗？询问条件、将来时及有范围相符的历史查询作证可发。',
  ),
  applies: ({ hasQueryTool }: JobsFacts) => !hasQueryTool,
};
