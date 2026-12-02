import {
  extractDialogueTurns,
  isAffirmativeAnswer,
  normalizeShortAnswer,
} from '@resolution/signal/dialogue';
import { normalizedIncludes } from './text-normalization';

const CONFIRMATION_QUESTION_RE = /(?:对吧|对吗|对么|对不对|是吗|是么|是吧|确认|核对|[吗么？?])/u;

/**
 * 验证短答确实绑定真实相邻确认问句：问句存在、具有求证语气，且下一条 user 消息为肯定答复。
 */
export function isAssistantQuestionConfirmedInDialogue(
  assistantQuestionQuote: string,
  candidateAnswerQuote: string,
  messages: readonly unknown[],
): boolean {
  const question = assistantQuestionQuote.trim();
  const answer = candidateAnswerQuote.trim();
  if (!question || !answer || !CONFIRMATION_QUESTION_RE.test(question)) return false;

  const turns = extractDialogueTurns(messages);
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i].role !== 'assistant' || !normalizedIncludes(turns[i].text, question)) continue;
    const reply = turns[i + 1];
    return Boolean(
      reply?.role === 'user' &&
        normalizedIncludes(reply.text, answer) &&
        isAffirmativeAnswer(normalizeShortAnswer(reply.text)),
    );
  }
  return false;
}
