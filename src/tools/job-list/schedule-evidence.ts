// business-rules: SH-05
import { z } from 'zod';
import {
  hasExclusiveWeekendEvidence,
  verifyScheduleQuote,
} from '@resolution/turn-hints/producers/rule-track-preferences';
import type { VerifiedCollectionAnswer } from '@shared-types/turn.types';

export const ScheduleCitationSchema = z.union([
  z.object({ quote: z.string().min(1) }),
  z.object({ collectionAnswerIds: z.array(z.string().min(1)).min(1).max(10) }),
]);

/** 周末硬限制额外核对排他证据，其余字段沿用引用公证。 */
export function verifyScheduleCitation(
  citation: z.infer<typeof ScheduleCitationSchema> | undefined,
  currentUserMessage: string,
  answers: readonly VerifiedCollectionAnswer[],
  needsExclusiveWeekend = false,
): boolean {
  if (!citation) return false;
  if ('quote' in citation) {
    return verifyScheduleQuote(citation.quote, [currentUserMessage], needsExclusiveWeekend);
  }
  return (
    citation.collectionAnswerIds.length > 0 &&
    citation.collectionAnswerIds.every((id) => answers.some((answer) => answer.id === id)) &&
    (!needsExclusiveWeekend ||
      answers.some(
        (answer) => citation.collectionAnswerIds.includes(answer.id) && hasExclusiveAnswer(answer),
      ))
  );
}

function hasExclusiveAnswer(answer: VerifiedCollectionAnswer): boolean {
  const quote = answer.quote.trim();
  if (hasExclusiveWeekendEvidence(quote)) return true;
  if (!quote.startsWith(answer.labelTitle)) return false;
  const field = quote.slice(answer.labelTitle.length).trim();
  if (!field.startsWith('：') && !field.startsWith(':')) return false;
  return hasExclusiveWeekendEvidence(
    field
      .slice(1)
      .trim()
      .replace(/^[（(]|[）)]$/gu, ''),
  );
}
