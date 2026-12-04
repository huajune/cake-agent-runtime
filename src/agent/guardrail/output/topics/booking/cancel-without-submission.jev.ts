import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { BookingFacts } from './topic';

export const rule = {
  catalogOrder: 20,
  policy: definePolicy({
    id: 'cancel_done_claim_without_submission',
    businessRule: 'IB-12',
    ...jevExecution('booking/cancel-without-submission'),
    // 与 booking_done_claim_without_submission 同族同风险：跨轮合法提醒会命中，observe 入场。
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '零 cancel/modify 调用却用完成时态宣称"面试已取消/已改期"。',
    riskGoal: '发现取消从未提交却被宣称已办好的假回执，防候选人据此不到店。',
    exogenousSignal: 'Jev 核对草稿与本轮预约操作、已有工单及经核验的代报名状态。',
    feedbackToGenerator:
      '上一版回复宣称面试已取消/已改期，但本轮没有任何取消或改期工具调用。若确实已办好请复述工单事实，' +
      '否则改成如实说明当前状态并说明下一步动作，不要用完成时态宣称未发生的操作。',
  }),
  questions: noul(
    '本轮没有取消或改约工具，且没有历史证据可复述，草稿却称面试已取消或已改期吗？询问、申请或计划操作可发。有失败回执时归专门的失败项。',
    {
      true: '招聘者把已经完成的取消或改约作为事实告知对方。',
      false: '描述申请、意愿、接下来会操作、办成后的安排，以及要求继续按原安排准备。',
    },
  ),
  applies: ({ modifications }: BookingFacts) => modifications.length === 0,
};
