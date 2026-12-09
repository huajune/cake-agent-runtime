import { defineTopic } from '../define-topic';
import type { EvidenceContext } from '../../jev/redact-evidence';
import { rule as onlineInterviewLocation } from './online-interview-location.jev';
import { rule as unconfirmedTimeChange } from './unconfirmed-time-change.jev';
import { rule as interviewSlotAvailability } from './interview-slot-availability.local';
import { asRecord } from '@infra/utils/object.util';
import { fields } from '../../jev/redact-evidence';
import { projectDuplicateBooking, verifiedPrecheck } from '../booking/booking-evidence';

function evidence({ calls, replyText, input, clean }: EvidenceContext) {
  const modified = calls.some(
    (c) =>
      c.toolName === 'duliday_modify_interview_time' &&
      c.status !== 'error' &&
      asRecord(c.result)?.success === true,
  );
  const lastBooking = calls.map(verifiedPrecheck).filter(Boolean).at(-1);
  const hasExistingTime = !modified && Boolean(lastBooking);
  const window = lastBooking?.interviewWindow ?? lastBooking?.interviewTimeRange;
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
        ...(duplicate && { duplicateBookingGuard: projectDuplicateBooking(duplicate, clean) }),
      };
    });
  return {
    facts: {
      hasLocationCall: calls.some((c) => c.toolName === 'send_store_location'),
      hasExistingTime,
      hasArrivalWindow: typeof window === 'string' && Boolean(window.trim()),
    },
    state: {
      replyText,
      userMessage: input.userMessage && clean(input.userMessage),
      toolCalls,
      ...(hasExistingTime && { priorAssistantTexts: input.priorAssistantTexts?.map(clean) }),
    },
  };
}
export type InterviewFacts = ReturnType<typeof evidence>['facts'];

export const topic = defineTopic({
  evidence,
  rules: [onlineInterviewLocation, unconfirmedTimeChange],
  local: [interviewSlotAvailability],
});
