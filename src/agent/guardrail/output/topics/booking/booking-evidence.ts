import { asRecord } from '@infra/utils/object.util';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { isUnverifiedDuplicate } from '@tools/booking/duplicate-booking-receipt.util';
import { fields } from '../../jev/redact-evidence';

export function verifiedPrecheck(call: AgentToolCall) {
  if (call.toolName !== 'duliday_interview_precheck' || call.status === 'error') return null;
  const duplicate = asRecord(asRecord(call.result)?.duplicateBookingGuard);
  return duplicate && !isUnverifiedDuplicate(duplicate) ? duplicate : null;
}

export function projectBookingCall(call: AgentToolCall, clean: (text: string) => string) {
  const result = asRecord(call.result);
  const duplicate = asRecord(result?.duplicateBookingGuard);
  return {
    toolName: call.toolName,
    status: call.status,
    ...fields(call.args, ['jobId'], clean),
    ...fields(
      result,
      [
        'success',
        'errorType',
        'alreadyBooked',
        'groupPurpose',
        '_confirmedInterviewTimeHuman',
        '_existingInterviewTimeHuman',
      ],
      clean,
    ),
    ...(result?.errorType === 'booking.already_booked' ||
    result?.alreadyBooked === true ||
    isUnverifiedDuplicate(result)
      ? { ownershipVerified: !isUnverifiedDuplicate(result) }
      : {}),
    ...(duplicate
      ? {
          duplicateBookingGuard: {
            ownershipVerified: !isUnverifiedDuplicate(duplicate),
            ...fields(duplicate, ['interviewTime', 'currentStatus', 'interviewTimeRange'], clean),
          },
        }
      : {}),
    ...(call.toolName === 'duliday_interview_booking' &&
    result?.success === true &&
    typeof result._confirmedInterviewTimeHuman === 'string' &&
    asRecord(result.requestInfo)?.interviewTime !== null
      ? { mustCommunicateBookedDate: clean(result._confirmedInterviewTimeHuman) }
      : {}),
    ...(result?.requestInfo
      ? { requestInfo: fields(result.requestInfo, ['interviewTime'], clean) }
      : {}),
    ...(result?.groupInvite
      ? { groupInvite: fields(result.groupInvite, ['success', 'groupPurpose'], clean) }
      : {}),
    ...(result?.interviewGroupHandling
      ? {
          interviewGroupHandling: fields(
            result.interviewGroupHandling,
            ['required', 'delivery'],
            clean,
          ),
        }
      : {}),
  };
}
