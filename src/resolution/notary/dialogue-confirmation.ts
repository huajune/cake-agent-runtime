import {
  extractDialogueTurns,
  isAffirmativeAnswer,
  normalizeShortAnswer,
  stripQuoteBlocks,
} from '@resolution/signal/dialogue';
import { stripTimeContext } from '@resolution/signal/markers';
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
    const next = turns[i + 1];
    if (next?.role !== 'user') return false;
    const ownText = stripQuoteBlocks(stripTimeContext(next.text)).trim();
    if (!normalizedIncludes(ownText, answer)) return false;
    if (isAffirmativeAnswer(normalizeShortAnswer(ownText))) return true;
    // 只核验模型引出的完整肯定词，不从长句中自行寻找「是」给任何字段作证。
    const token = normalizeShortAnswer(answer);
    return (
      token.length > 1 &&
      isAffirmativeAnswer(token) &&
      normalizeShortAnswer(ownText).endsWith(token) &&
      !['不', '没', '错', '改', '？', '?'].some((part) => ownText.includes(part))
    );
  }
  return false;
}
