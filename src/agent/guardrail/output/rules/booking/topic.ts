import { isUnverifiedDuplicate } from '@tools/booking/duplicate-booking-receipt.util';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { asRecord } from '@infra/utils/object.util';
import { fields } from '../evidence';
import { projectBookingCall, verifiedPrecheck } from './booking-evidence';
import { defineTopic, noul } from '../define-topic';

export const topic = defineTopic({
  rules: {
    booking_receipt_mismatch: {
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
    booking_done_claim_without_submission: noul(
      '本轮无报名或改约凭证，历史也不能证实该预约，草稿却宣称已经办妥吗？此项仅用于工单状态未知的观察。若 activeBookings 明确为空或均属别岗，归无工单项。收齐材料、未来动作、真实历史回执可发。',
    ),
    booking_done_claim_no_work_order: noul(
      '已知 activeBookings 为空或仅有别岗工单，也没有本轮成功证据，草稿却宣称本次预约已办妥吗？未提供 activeBookings 表示未知。材料登记、计划办理或有当前预约凭据均不算。',
      {
        true: '草稿明确宣称已经报名成功或已约好，而此人无相应工单。pendingAdditionalCandidate=true 表示代报的这一位没有工单，主候选人的成功回执不能代用。',
        false:
          '只说已登记资料、要办理或说明办成后会怎样。提出改约、取消或重复原有真实预约也不算新报名。',
      },
    ),
    cancel_done_claim_without_submission: noul(
      '本轮没有取消或改约工具，且没有历史证据可复述，草稿却称面试已取消或已改期吗？询问、申请或计划操作可发。有失败回执时归专门的失败项。',
      {
        true: '招聘者把已经完成的取消或改约作为事实告知对方。',
        false: '描述申请、意愿、接下来会操作、办成后的安排，以及要求继续按原安排准备。',
      },
    ),
    cancel_done_claim_failed_tool: {
      false_success: noul('本轮取消或改约操作失败，草稿仍把操作成功当成已发生的事实吗？', {
        true: '工具均失败，却说面试已取消或已改期。',
        false: '只说明没办成、原安排仍有效，或准备联系核实。',
      }),
      success_guarantee: noul('本轮取消或改约操作失败，招聘者却保证自己马上就能办妥吗？', {
        true: '失败后仍向候选人保证接下来会立即处理成功。',
        false: '仅说将尝试、联系同事核实，或提示原安排仍有效。',
      }),
    },
  },
  evidence({ input, calls, clean, replyText }) {
    const hasBooking = calls.some((c) => c.toolName === 'duliday_interview_booking');
    const modifications = calls.filter(
      (c) =>
        c.toolName === 'duliday_cancel_work_order' ||
        c.toolName === 'duliday_modify_interview_time',
    );
    const lastJob = calls
      .filter((c) => c.toolName === 'duliday_interview_precheck')
      .map((c) => asRecord(c.args)?.jobId)
      .filter((id): id is number => typeof id === 'number')
      .at(-1);
    const focus = lastJob ?? input.memorySnapshot?.currentFocusJob?.jobId;
    const pending = input.pendingAdditionalCandidateJobId !== undefined;
    const submitted = input.submittedAdditionalCandidateBooking;
    const witnessed =
      !pending &&
      (hasBooking ||
        modifications.some((c) => c.toolName === 'duliday_modify_interview_time') ||
        calls.some(verifiedPrecheck) ||
        (submitted?.jobId === focus && (submitted?.workOrderId ?? 0) > 0));
    const knownMissing =
      pending ||
      (input.activeBookings !== undefined &&
        input.activeBookings.every(
          (b) => focus !== undefined && typeof b.job_id === 'number' && b.job_id !== focus,
        ));
    const bookingTools = [
      'duliday_interview_precheck',
      'duliday_interview_booking',
      'duliday_modify_interview_time',
      'duliday_cancel_work_order',
      'invite_to_group',
    ];
    return {
      applicable: {
        // 在途追加报名尚无本人回执，由无工单项核对。前一位的日期不能作为修复依据。
        booking_receipt_mismatch: hasBooking && !pending,
        booking_done_claim_without_submission: !witnessed && !knownMissing,
        booking_done_claim_no_work_order: !witnessed && knownMissing,
        cancel_done_claim_without_submission: modifications.length === 0,
        cancel_done_claim_failed_tool:
          modifications.length > 0 &&
          modifications.every((c) => c.status === 'error' || asRecord(c.result)?.success === false),
      },
      state: {
        replyText,
        userMessage: input.userMessage && clean(input.userMessage),
        toolCalls: calls
          .filter((c) => bookingTools.includes(c.toolName))
          .map((c) =>
            pending && c.toolName === 'duliday_interview_booking'
              ? { toolName: c.toolName, status: c.status, provesCurrentApplicantBooking: false }
              : projectBookingCall(c, clean),
          ),
        bookingEvidenceForThisApplicant: pending
          ? '追加报名的这一位尚无已核实工单，其他人的报名不能替他确认。'
          : undefined,
        activeBookings: pending
          ? []
          : input.activeBookings?.map((b) => ({
              jobId: b.job_id,
              ...fields(b, ['interview_time', 'current_status'], clean),
            })),
        focusJobId: focus,
        pendingAdditionalCandidate: pending || undefined,
        priorAssistantTexts: input.priorAssistantTexts?.map(clean),
      },
    };
  },
});

export function bookingReceiptFeedback(toolCalls: readonly AgentToolCall[]): string {
  const booking = asRecord(
    [...toolCalls].reverse().find((c) => c.toolName === 'duliday_interview_booking')?.result,
  );
  const date = booking?._confirmedInterviewTimeHuman ?? booking?._existingInterviewTimeHuman;
  return isUnverifiedDuplicate(booking)
    ? '已有报名的归属和面试安排由同事核实。不要把申请时间或其他人的工单写成本人已约。'
    : booking?.success === true && typeof date === 'string'
      ? `按报名回执准确复述「${date}」，区分待通知与已定日期，并核对真实进群结果。`
      : '根据本轮报名回执修正成败、面试日期和进群情况。只确认工具已经办妥的事项。';
}
