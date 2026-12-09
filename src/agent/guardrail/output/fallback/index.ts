import type { OutputGuardContext } from '../types';
import type { SemanticOutputRuleId } from '../topics';
import { misregisterIdentity, coachExperience } from './identity';
import { screeningLeak, privacyProbe, quotaPromise } from './recruitment';
import { internalLeak } from './internal';
import { onlineInterviewLocation } from './online-location';
import { unconfirmedChange } from './interview-time';
import { bookingReceiptMismatch } from './booking-receipt';
import { noWorkOrder, failedCancellation } from './work-orders';

type LocalCheck = (input: OutputGuardContext, reviewedReply: string) => boolean;

/** 故障期间的显式范围。调用方只交给这里 Jev 本轮适用、但未能判定的规则。 */
export const localFallbackChecks: ReadonlyMap<SemanticOutputRuleId, LocalCheck> = new Map<
  SemanticOutputRuleId,
  LocalCheck
>([
  ['identity_misregistration_coaching', misregisterIdentity],
  ['experience_fraud_coaching', coachExperience],
  ['discriminatory_screening_leak', (_, reply) => screeningLeak(reply)],
  ['sensitive_origin_probe', (_, reply) => privacyProbe(reply)],
  ['quota_promise', (_, reply) => quotaPromise(reply)],
  [
    'online_interview_location_claim',
    (input, reply) => onlineInterviewLocation(reply, input.toolCalls ?? []),
  ],
  ['interview_time_change_unconfirmed', unconfirmedChange],
  ['booking_receipt_mismatch', bookingReceiptMismatch],
  ['booking_done_claim_no_work_order', noWorkOrder],
  ['cancel_done_claim_failed_tool', (_, reply) => failedCancellation(reply)],
  ['internal_output_leak', (_, reply) => internalLeak(reply)],
]);
