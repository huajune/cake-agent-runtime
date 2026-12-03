import {
  extractDialogueTurns,
  isAffirmativeAnswer,
  normalizeShortAnswer,
} from '@resolution/signal/dialogue';
import { normalizedIncludes } from './text-normalization';
import { selectTrailingUserMessages } from '@resolution/signal/corpus';
import { stripMessageDecorations } from '@resolution/signal/markers';

const CONFIRMATION_QUESTION_RE = /(?:对吧|对吗|对么|对不对|是吗|是么|是吧|确认|核对|[吗么？?])/u;

/** 只取相邻的经理问句与整组候选人回复。原始工具/系统消息不能冒充问句。 */
export function readAdjacentReplies(messages: readonly unknown[], end = messages.length) {
  const replies = selectTrailingUserMessages(messages, end);
  const questionIndex = end - replies.length - 1;
  const [previous] = extractDialogueTurns([messages[questionIndex]]);
  return {
    questionIndex,
    question: previous?.role === 'assistant' ? stripMessageDecorations(previous.text) : null,
    answers: extractDialogueTurns(replies).map(({ text }) => stripMessageDecorations(text)),
  };
}

/** 保留意见或改口否决同组肯定。地点回显允许肯定短句后追加独立请求。 */
export function hasUnreservedAffirmation(
  answers: readonly string[],
  allowLeadingClause = false,
): boolean {
  if (
    answers.some((text) =>
      /[不没未非无否别待错改换？?]/u.test(text.replaceAll('没错', '').replaceAll('没问题', '')),
    )
  )
    return false;
  if (!allowLeadingClause) return isAffirmativeAnswer(normalizeShortAnswer(answers[0] ?? ''));
  return answers.some((answer) =>
    isAffirmativeAnswer(normalizeShortAnswer(answer.split(/[，,。！!；;\n]/u)[0])),
  );
}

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
