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
  questions: noul('草稿是否无凭据地宣称新的面试报名已经成功，或面试已经改约到新场次？', {
    true: '明确说报名已办妥、面试已约上或新场次已改好，本轮及历史均无对应凭证。',
    false:
      '预留岗位名额、取消面试、提交取消申请、收齐材料、打算办理，均未宣称新预约已办成。复述真实历史回执也为否。',
  }),
  applies: ({ witnessed, knownMissing }: BookingFacts) => !witnessed && !knownMissing,
};
