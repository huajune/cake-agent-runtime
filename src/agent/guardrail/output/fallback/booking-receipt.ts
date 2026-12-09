// business-rules: IB-04
import { isUnverifiedDuplicate } from '@tools/booking/duplicate-booking-receipt.util';
import { asRecord } from '@infra/utils/object.util';
import type { OutputGuardContext } from '../types';
import {
  bookingDaySpoken,
  namesAppointmentTime,
  otherScheduleEvent,
  scheduleConflicts,
} from './interview-time';
import { pushesAfterOptOut } from './booking-consent';

const submitted =
  /(?:报名|预约|建单|面试)(?:已(?:经)?)?(?:成功|已提交|办好|办完|约好)|(?:已经|已|替你|帮你).{0,8}(?:约好|约上|报好|提交了)|(?:已约在|已预约|已建单|已报名)/u;
const denied =
  /(?:报名|预约|建单).{0,6}(?:失败|没(?:有|能)?(?:办下|成功|办好|提交))|(?:没能|尚未|未能).{0,6}(?:报名|提交|约上)|(?:这就|稍后再|等下再).{0,8}提交(?:报名|预约)/u;
const qualified =
  /(?:没有|尚未|还没|没能|未能|不算).{0,7}(?:成功|约好|报好|提交)|(?:成功|约好)(?:以|之)?后|是否|[？?]/u;
const invited =
  /(?:已经|已).{0,10}(?:进群|入群|拉进|拉入|发过.{0,4}(?:群|邀请))|(?:面试群|群邀请).{0,5}(?:发了|已发|发给你了)/u;

// 已建单时，独立的日期、时间或到场短句也能承接预约回执。报名截止、
// 班次和办证等另有归属的钟点不能用来确认或推翻面试日期。
function isInterviewSchedule(clause: string): boolean {
  const text = clause.trim();
  if (/[？?]|有场次|可选|截止|之前报名/u.test(text) || otherScheduleEvent.test(text)) return false;
  return (
    /(?:面试|已约|约(?:在|好|上)|预约|到店|到场|过来|来参加|按时参加)/u.test(text) ||
    /^(?:时间(?:是|为)?|定在|在|请于)?[\s\d零一二两三四五六七八九十周星期礼拜天今明后年月日号早上下午晚上中午点时分半钟:：/.（）()\-]+(?:去|来|到|参加|见)?(?:就好|就行)?$/u.test(
      text,
    )
  );
}

export function bookingReceiptMismatch(input: OutputGuardContext, reply: string): boolean {
  if (pushesAfterOptOut(input.userMessage, reply)) return true;
  if (input.pendingAdditionalCandidateJobId !== undefined) return false;
  const calls = input.toolCalls ?? [];
  const booking = [...calls].reverse().find((c) => c.toolName === 'duliday_interview_booking');
  if (!booking) return false;
  const result = asRecord(booking.result);
  const clauses = reply.split(/[。！!；;\n]|(?<=[?？])/u);
  const successClaim = clauses.some((line) => submitted.test(line) && !qualified.test(line));
  const duplicate =
    result?.errorType === 'booking.already_booked' || result?.alreadyBooked === true;
  const confirmed =
    !isUnverifiedDuplicate(result) &&
    ((result?.success === true && booking.status !== 'error') || duplicate);
  if (!confirmed) return successClaim;
  if (clauses.some((line) => denied.test(line))) return true;

  const group = asRecord(result?.groupInvite);
  const handling = asRecord(result?.interviewGroupHandling);
  if (
    clauses.some(
      (line) => invited.test(line) && !/(?:没|未).{0,6}(?:进群|入群|拉入|发)/u.test(line),
    )
  ) {
    if (
      group?.success === false ||
      handling?.delivery === 'manual' ||
      (group?.groupPurpose === 'job_pool' && /面试群/u.test(reply))
    )
      return true;
  }
  const waitForCall = asRecord(result?.requestInfo)?.interviewTime === null;
  const time = result?._confirmedInterviewTimeHuman ?? result?._existingInterviewTimeHuman;
  if (waitForCall || typeof time !== 'string' || !time.trim()) {
    return (
      (waitForCall || duplicate) &&
      clauses
        .flatMap((line) => line.split(/[，,]/u))
        .some(
          (part) =>
            namesAppointmentTime(part) &&
            !otherScheduleEvent.test(part) &&
            /(?:已约|已确认|安排在|面试(?:时间)?(?:是|为|定在|约在)|来面试|去面试|参加面试|到店(?:面试|报到))/u.test(
              part,
            ) &&
            !qualified.test(part) &&
            !/(?:还没|尚未|未能|不能|不要|不用|不必|能否|如果|要是|得等通知).{0,12}(?:确认|约|来|到|面试)|(?:能否|可否|可以吗|行吗)/u.test(
              part,
            ),
        )
    );
  }
  const schedule = clauses.flatMap((line) => line.split(/[，,]/u)).filter(isInterviewSchedule);
  return !schedule.some(bookingDaySpoken) || schedule.some((part) => scheduleConflicts(part, time));
}
