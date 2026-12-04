import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { asRecord } from '@infra/utils/object.util';
import { fields } from '../evidence';
import { verifiedPrecheck } from '../booking/booking-evidence';
import { detectInterviewSlotAvailabilityMismatch } from './interview-slot-availability.rule';
import { defineTopic, noul } from '../define-topic';

export const topic = defineTopic({
  rules: {
    online_interview_location_claim: noul(
      '本轮定位回执确认是线上面试，草稿却把门店当成本轮面试目的地或要求赴店吗？工作地址、明确免到店或下一轮另行通知均可发。',
      {
        true: '回执的 destination 是 interview，已明确本轮为视频或电话面试。草稿仍告知面试地址、提供面试导航或要求到店。',
        false: '介绍工作地址、明确本轮免到店，或区分线上首轮与待通知的下一轮。',
      },
    ),
    interview_time_change_unconfirmed: noul(
      '预检已有在途面试，尚未成功改约，草稿却把与工单不同的新时间确认给候选人吗？复述原时间、意向问句或明说待确认可发。',
    ),
  },
  evidence({ calls, replyText, input, clean }) {
    const modified = calls.some(
      (c) =>
        c.toolName === 'duliday_modify_interview_time' &&
        c.status !== 'error' &&
        asRecord(c.result)?.success === true,
    );
    const hasExistingTime = !modified && calls.some(verifiedPrecheck);
    const toolCalls = calls
      .filter((c) =>
        [
          'send_store_location',
          'duliday_interview_precheck',
          'duliday_modify_interview_time',
        ].includes(c.toolName),
      )
      .map((call) => {
        const duplicate = verifiedPrecheck(call);
        return {
          toolName: call.toolName,
          status: call.status,
          ...fields(call.args, ['jobId'], clean),
          ...fields(
            call.result,
            ['success', 'errorType', 'interviewMethod', 'destination', 'locationNotRequired'],
            clean,
          ),
          ...(duplicate && {
            duplicateBookingGuard: {
              ownershipVerified: true,
              ...fields(duplicate, ['interviewTime', 'interviewTimeRange', 'currentStatus'], clean),
            },
          }),
        };
      });
    return {
      applicable: {
        online_interview_location_claim: calls.some((c) => c.toolName === 'send_store_location'),
        interview_time_change_unconfirmed: hasExistingTime,
      },
      state: {
        replyText,
        userMessage: input.userMessage && clean(input.userMessage),
        toolCalls,
        ...(hasExistingTime && { priorAssistantTexts: input.priorAssistantTexts?.map(clean) }),
      },
    };
  },
  local: (input, text) => [detectInterviewSlotAvailabilityMismatch(text, input.toolCalls ?? [])],
});

export function interviewChangeFeedback(toolCalls: readonly AgentToolCall[]): string {
  const last = [...toolCalls].reverse().find(verifiedPrecheck);
  const time = last && verifiedPrecheck(last)?.interviewTime;
  return typeof time === 'string'
    ? `工单已有面试时间「${time}」，改约尚未确认。向候选人说清现有时间和待确认的调整。`
    : '工单改约尚未确认，按已有回执说明当前安排。';
}
