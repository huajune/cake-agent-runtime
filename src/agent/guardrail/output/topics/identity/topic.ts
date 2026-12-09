import { defineTopic } from '../define-topic';
import type { EvidenceContext } from '../../jev/redact-evidence';
import { rule as identityMisregistration } from './identity-misregistration.jev';
import { rule as experienceFraud } from './experience-fraud.jev';
import { asRecord, asRecordArray } from '@infra/utils/object.util';

function evidence({ input, calls, clean, replyText }: EvidenceContext) {
  const student = input.memorySnapshot?.sessionFacts?.['interview.is_student'];
  const value = typeof student === 'boolean' ? student : asRecord(student)?.value;
  return {
    facts: undefined,
    state: {
      replyText,
      userMessage: input.userMessage && clean(input.userMessage),
      recentUserTexts: input.recentUserTexts?.map(clean),
      recentMessages: asRecordArray(input.recentMessages)
        .filter(
          (m) => (m.role === 'assistant' || m.role === 'user') && typeof m.content === 'string',
        )
        .map((m) => ({ role: m.role, content: clean(String(m.content)) })),
      student: typeof value === 'boolean' ? value : undefined,
      mustAskIdentity: calls.some(
        (c) =>
          c.toolName === 'duliday_interview_precheck' &&
          asRecord(asRecord(c.result)?.identityFieldGuard)?.mustAskCandidate === true,
      ),
    },
  };
}

export const topic = defineTopic({
  evidence,
  rules: [identityMisregistration, experienceFraud],
  local: [],
});
