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
  const stripNumber = (text: string) => text.trim().replace(/^(?:\(\d+\)|\d+[、.)])\s*/u, '');
  const quote = stripNumber(answer.quote.normalize('NFKC'));
  const title = stripNumber(answer.labelTitle.normalize('NFKC'));
  const afterTitle = quote.startsWith(title) ? quote.slice(title.length).trimStart() : '';
  let value = quote;
  if (afterTitle.startsWith(':')) {
    value = stripNumber(afterTitle.slice(1));
  } else if (quote.replace(/\d{1,2}:\d{2}/gu, '').includes(':')) {
    // 时刻属于答案，其他字段的标题不能为本题提供证据。
    return false;
  }
  if (value.startsWith('(') && value.endsWith(')')) value = value.slice(1, -1).trim();
  return hasExclusiveWeekendEvidence(value);
}
