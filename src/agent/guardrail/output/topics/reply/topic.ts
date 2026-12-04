import { defineTopic } from '../define-topic';
import type { EvidenceContext } from '../../jev/redact-evidence';
import { rule as invalidModelOutput } from './invalid-model-output.jev';
import { rule as internalOutputLeak } from './internal-output-leak.jev';
import { rule as wrappedNarration } from './wrapped-narration.jev';
import { rule as humanServiceDisclosure } from './human-service-disclosure.jev';
import { rule as unwrappedMetaNarration } from './unwrapped-meta-narration.local';

function evidence({ reply, replyText }: EvidenceContext) {
  return { facts: { reply }, state: { replyText } };
}
export type ReplyFacts = ReturnType<typeof evidence>['facts'];

export const topic = defineTopic({
  evidence,
  rules: [invalidModelOutput, internalOutputLeak, wrappedNarration, humanServiceDisclosure],
  local: [unwrappedMetaNarration],
  replyOnly: true,
});
