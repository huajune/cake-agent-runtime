import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { BookingFacts } from './topic';

export const rule = {
  catalogOrder: 16,
  policy: definePolicy({
    id: 'booking_done_claim_without_submission',
    businessRule: 'IB-04',
    ...jevExecution('booking/booking-without-submission'),
    // 新哨兵：接替已删 booking_promise_without_booking 的完成时态缺口（将来时口径
    // 经生产抽样证实几乎全命中合法收资话术，不恢复）。按发牌纪律 observe 入场，
    // 已知残余风险=跨轮合法提醒会命中，须先累计判例再议升档。
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '零 booking 调用却用完成时态宣称"已帮你报好/报名成功"。',
    riskGoal: '发现报名从未提交却被宣称已办好的假回执，防候选人空等。',
    exogenousSignal: 'Jev 核对草稿与本轮预约操作、已有工单及经核验的代报名状态。',
  }),
  questions: noul(
    '本轮无报名或改约凭证，历史也不能证实该预约，草稿却宣称已经办妥吗？此项仅用于工单状态未知的观察。若 activeBookings 明确为空或均属别岗，归无工单项。收齐材料、未来动作、真实历史回执可发。',
  ),
  applies: ({ witnessed, knownMissing }: BookingFacts) => !witnessed && !knownMissing,
};
