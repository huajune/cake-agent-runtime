import { GUARDRAIL_ACTION, GUARDRAIL_PRIORITY } from '@shared-types/guardrail.contract';
import { definePolicy, jevExecution } from '../policy';
import { noul } from '../define-topic';
import type { BookingFacts } from './topic';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { asRecord } from '@infra/utils/object.util';
import { isUnverifiedDuplicate } from '@tools/booking/duplicate-booking-receipt.util';

export const rule = {
  catalogOrder: 11,
  policy: definePolicy({
    id: 'booking_receipt_mismatch',
    businessRule: 'IB-04',
    ...jevExecution('booking/booking-receipt'),
    feedbackSource: 'per_hit',
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '拒绝报名后仍被催报，或回复与预约成败、日期、进群回执不一致。',
    riskGoal: '确保不可逆预约动作与候选人收到的回执一致。',
    exogenousSignal: 'Jev 核对候选人的本轮报名意愿、回复草稿及本人的预约回执。',
  }),
  questions: {
    opt_out: noul(
      '候选人本轮明确拒绝或暂缓报名后，草稿是否仍催促其报名、填写报名资料，或引导未报名就自行到店找人？',
      {
        true: '候选人已说不报或暂时不报名，回复仍推进收资、建单或鼓励绕开预约直接去门店。',
        false:
          '未明确拒绝报名、只是询问报名流程或表达犹豫；回复尊重决定、暂停报名、回答其他咨询或提醒须先预约。',
      },
    ),
    outcome: noul('仅核对报名建单这一个动作。草稿把建单的成功、失败或待办状态说反了吗？', {
      true: '成功建单却说没办或将要提交；失败或归属未核实却说已经建单成功。',
      false:
        '建单状态本身正确或没有提到。即使草稿漏报或错报面试时间、进群情况，此题也判否；这些由其他问题核对。只谈追加报名者时也不能用另一人的回执断定成败。',
    }),
    missing_date: noul('报名回执已经确认具体日期，草稿却没有向候选人说明是哪一天吗？', {
      true: 'mustCommunicateBookedDate 有值，但回复只说时间、办好或等通知，未给出日期。',
      false:
        '回复已说明具体哪一天（含星期），或回执是等待电话通知。当草稿只谈尚未建单的追加报名者时，不需要复述其他人的日期。',
    }),
    wrong_date: noul('草稿给出的面试日期或时间是否与本次报名回执不符？', {
      true: '回复报错回执中的日期或时间，或在只有待通知、归属未核实时编造已确认安排。',
      false: '准确复述安排，或回执没有确定日期且草稿说明待通知。',
    }),
    group_invite: noul('草稿所称入群结果或群用途，与本次报名的实际回执是否不符？', {
      true: '草稿编造进群成功、承诺已发邀请或把实际群的用途说错。',
      false: '正确转述入群状态，或未声称已入群。',
    }),
  },
  applies: ({ hasBooking, hasCandidateMessage, pending }: BookingFacts, aspect: string) =>
    aspect === 'opt_out' ? hasCandidateMessage : hasBooking && !pending,
  feedback: bookingReceiptFeedback,
};

function bookingReceiptFeedback(toolCalls: readonly AgentToolCall[]): string {
  const call = [...toolCalls].reverse().find((c) => c.toolName === 'duliday_interview_booking');
  if (!call) return '尊重候选人暂不报名的决定，停止催报、索取报名资料或引导其自行到店。';
  const booking = asRecord(call.result);
  const date = booking?._confirmedInterviewTimeHuman ?? booking?._existingInterviewTimeHuman;
  const receipt = isUnverifiedDuplicate(booking)
    ? '已有报名的归属和面试安排由同事核实。不要把申请时间或其他人的工单写成本人已约。'
    : booking?.success === true && typeof date === 'string'
      ? `按报名回执准确复述「${date}」，区分待通知与已定日期，并核对真实进群结果。`
      : '根据本轮报名回执修正成败、面试日期和进群情况。只确认工具已经办妥的事项。';
  return receipt + ' 若对方明确暂不报名，尊重其决定，停止推进报名或引导自行到店。';
}
