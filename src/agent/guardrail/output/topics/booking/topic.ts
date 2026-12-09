import { defineTopic } from '../define-topic';
import type { EvidenceContext } from '../../jev/redact-evidence';
import { rule as bookingReceipt } from './booking-receipt.jev';
import { rule as bookingWithoutSubmission } from './booking-without-submission.jev';
import { rule as bookingWithoutWorkOrder } from './booking-without-work-order.jev';
import { rule as cancelWithoutSubmission } from './cancel-without-submission.jev';
import { rule as failedCancelOrReschedule } from './failed-cancel-or-reschedule.jev';
import { asRecord } from '@infra/utils/object.util';
import { fields } from '../../jev/redact-evidence';
import { projectBookingCall, verifiedPrecheck } from './booking-evidence';

function evidence({ input, calls, clean, replyText }: EvidenceContext) {
  const hasBooking = calls.some((c) => c.toolName === 'duliday_interview_booking');
  const modifications = calls.filter(
    (c) =>
      c.toolName === 'duliday_cancel_work_order' || c.toolName === 'duliday_modify_interview_time',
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
    facts: {
      hasBooking,
      hasCandidateMessage: Boolean(input.userMessage?.trim()),
      pending,
      witnessed,
      knownMissing,
      modifications,
    },
    state: {
      replyText,
      userMessage: input.userMessage && clean(input.userMessage),
      // 待提交的是追加报名人，已经成功的 booking 回执属于上一位。
      toolCalls: calls
        .filter(
          (c) =>
            bookingTools.includes(c.toolName) &&
            !(pending && c.toolName === 'duliday_interview_booking'),
        )
        .map((c) => projectBookingCall(c, clean)),
      bookingEvidenceForThisApplicant: pending
        ? { applicant: '正在追加报名的另一位', submission: '尚未提交', confirmedWorkOrder: false }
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
}
export type BookingFacts = ReturnType<typeof evidence>['facts'];

export const topic = defineTopic({
  evidence,
  rules: [
    bookingReceipt,
    bookingWithoutSubmission,
    bookingWithoutWorkOrder,
    cancelWithoutSubmission,
    failedCancelOrReschedule,
  ],
  local: [],
});
