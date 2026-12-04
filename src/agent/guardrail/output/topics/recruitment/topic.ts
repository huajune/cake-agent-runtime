import { defineTopic } from '../define-topic';
import type { EvidenceContext } from '../../jev/redact-evidence';
import { rule as sensitiveScreening } from './sensitive-screening.jev';
import { rule as privacyProbe } from './privacy-probe.jev';
import { rule as quotaPromise } from './quota-promise.jev';

function evidence({ replyText }: EvidenceContext) {
  return { facts: undefined, state: { replyText } };
}

export const topic = defineTopic({
  evidence,
  rules: [sensitiveScreening, privacyProbe, quotaPromise],
  local: [],
  replyOnly: true,
});
