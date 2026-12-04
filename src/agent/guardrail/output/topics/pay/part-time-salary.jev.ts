import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { PayFacts } from './topic';

export const rule = {
  catalogOrder: 26,
  policy: definePolicy({
    id: 'part_time_salary_display_mismatch',
    businessRule: 'SW-05',
    ...jevExecution('pay/part-time-salary'),
    // 新规则按发牌纪律 observe 入场：先累计判例看多岗混排/口语月收入的误报占比，再议升档。
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '回复绑定的兼职岗标准展示是时薪，却按月薪金额（月薪N / N元/月）介绍。',
    riskGoal:
      '兼职按小时计薪，报综合月薪会让候选人按月薪预期入职、结算时对不上（生产 trace …_1790233240971）。',
    exogenousSignal: 'Jev 核对草稿与本轮及历史查岗所得的各岗位薪资事实。',
  }),
  questions: noul(
    '依据本轮或历史岗位事实，相关岗位是按时计薪的兼职；草稿是否把它展示成某个数额的月薪/月收入？仅说时薪、月累计工时、每月补贴、否定固定月薪，或介绍另一家全职岗位均可发。',
  ),
  applies: ({ hasJobFacts }: PayFacts) => hasJobFacts,
};
