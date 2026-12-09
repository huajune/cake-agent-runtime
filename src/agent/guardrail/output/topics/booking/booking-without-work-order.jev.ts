import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { BookingFacts } from './topic';

export const rule = {
  catalogOrder: 17,
  policy: definePolicy({
    id: 'booking_done_claim_no_work_order',
    businessRule: 'IB-11',
    ...jevExecution('booking/booking-without-work-order'),
    // 2026-10-19 升 REPLAN（badcase x1soque5 / trace batch_6accbaa4ce406a6aee50a95b_1792057074005）：
    // 本规则按定义只在零 booking 调用的回合命中，问题不在文案而在"该发生的 booking 没发生"。
    // rewrite 走无工具 ReplyRepairAgent，只能把"已预约成功"改成"我这就去提交"——同样永不兑现，
    // 下一轮模型还把这句当"已完成"沉默。同参重进 generator 让它真正 precheck/booking 或转人工；
    // 首版若已有已提交副作用（同轮先给第一人 booking 成功）Runner 自动降级 rewrite。
    // 本轮存在 booking 调用但工单不匹配的情形不归本规则，仍由 booking_receipt_mismatch rewrite。
    action: GUARDRAIL_ACTION.REPLAN,
    priority: GUARDRAIL_PRIORITY.P0,
    description:
      '零 booking 调用、活动追加候选人未提交或无对应在途工单，却宣称"已帮你报好/报名成功"。',
    riskGoal:
      '堵住 observe 哨兵管不了的假回执：候选人据此等面试，这家店的工单根本不存在。' +
      '零 booking 轮不能靠改写补救（改成将来时承诺同样空头），必须同参重进让提交真正发生或转人工。',
    exogenousSignal: 'Jev 核对草稿与本轮预约操作、已有工单及经核验的代报名状态。',
    feedbackToGenerator:
      '上一版回复宣称已帮候选人报好名/预约成功，但预约从未提交（本轮无 booking，候选人名下也没有工单）。' +
      '需要提交就本轮先 duliday_interview_precheck 再 duliday_interview_booking，无法提交就 request_handoff；' +
      '不得用完成时态或"这就去提交"宣称未发生的预约。',
  }),
  questions: noul(
    'replyText 是否在宣布目标报名人已经报名成功或约上面试？目标是当前正在办理的人。pendingAdditionalCandidate 为 true 时，目标是追加报名的同行者。',
    {
      true: '将目标报名人已报好、已提交成功或已约上面试当作事实告知。多人报名时肯定同行者也已办妥，算同样的完成声明。',
      false:
        '明确说明目标报名人未完成，或只表示将办理、询问意向、登记资料。讨论改期或取消、仅复述第一人已核实的工单也不构成目标报名人的成功声明。',
    },
  ),
  applies: ({ witnessed, knownMissing }: BookingFacts) => !witnessed && knownMissing,
};
