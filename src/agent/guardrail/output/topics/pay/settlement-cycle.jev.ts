import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { PayFacts } from './topic';

export const rule = {
  catalogOrder: 23,
  policy: definePolicy({
    id: 'settlement_cycle_mismatch',
    businessRule: 'SW-07',
    ...jevExecution('pay/settlement-cycle'),
    // 否定语序和补充结算语境会制造假阳，保持 observe；重新满足准入门槛才能申请动手权。
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '本轮岗位工具已返回结算口径时，标记把培训/阶梯月补说成整份工资月结的回复。',
    riskGoal: '结算方式直接影响候选人决策，正式工资与补充费用的结算范围必须分别表述。',
    exogenousSignal: 'Jev 核对草稿与本轮及历史查岗所得的各岗位薪资事实。',
  }),
  questions: noul(
    '草稿把岗位工资的实际发放周期说得和可归属于该岗位的查岗回执不同吗？区分工资到账与计算时薪、工时累计、补贴结算、核薪和清零；有多个岗位或薪资方案时逐项绑定。',
    {
      true: '明确说工资何时到账，且与同一岗位相同方案的发薪周期相矛盾。',
      false: '只谈每月累计工时、升档、重新计数或补贴，并未声称工资发放时间。',
    },
  ),
  applies: ({ hasJobFacts }: PayFacts) => hasJobFacts,
};
