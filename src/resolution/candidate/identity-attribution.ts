// business-rules: ID-01, ID-04, ID-09
/**
 * 收资表单的直接身份归属闸门。
 *
 * 确认式作证由 collection 字段提案的 agentQuestionQuote 主通道承担；该通道仍须在真实
 * 消息序列里找到对应 assistant 问句 + 紧随其后的候选人肯定应答，不能信任模型自报。
 * 直接提供值时则检查引用污染、昵称和手机号出处。
 */

import { isFromAutoGreeting, isStrictRealChineseName, parseName } from '@resolution/candidate';
import { isPlaceholderPhone, isStorableCandidatePhone } from '@resolution/candidate/phone';
import { normalizeNumericText } from './numeric-text';
import {
  extractDialogueTurns,
  extractQuotedSpeakers,
  extractUserTexts,
  stripQuoteBlocks,
} from '@resolution/signal/dialogue';
import { stripTimeContext } from '@resolution/signal/markers';
import { extractCandidateTexts, type CandidateCorpusOptions } from '@resolution/signal/self-report';
export interface NameGateVerdict {
  decision: 'allow' | 'reject_collect';
  reason?: string;
}

export function isNameOnlyQuotedSpeaker(name: string, messages: readonly unknown[]): boolean {
  const target = name?.trim();
  if (!target || target.length < 2) return false;
  const speakers = extractQuotedSpeakers(messages);
  if (!speakers.some((speaker) => speaker === target || speaker.includes(target))) return false;
  return !extractUserTexts(messages).some((text) => stripQuoteBlocks(text).includes(target));
}

export function isNameAuthoritative(name: string, messages: readonly unknown[]): boolean {
  const target = name?.trim();
  if (!target) return false;
  if (
    extractUserTexts(messages).some((text) => parseName(stripQuoteBlocks(text))?.value === target)
  )
    return true;
  if (!isStrictRealChineseName(target)) return false;
  const turns = extractDialogueTurns(messages);
  return turns.some((turn, index) => {
    const answer = turns[index + 1];
    if (turn.role !== 'assistant' || answer?.role !== 'user') return false;
    const question = stripTimeContext(turn.text).trim();
    if (
      !/(?:^|[，,。！!；;\n])\s*(?:请问|请提供|麻烦提供|方便发)?(?:一下)?(?:你|您)(?:的)?(?:真实姓名|姓名|真名|身份证上的(?:姓名|名字)|怎么称呼)(?:是(?:什么)?|叫什么)?(?:[，,]\s*方便登记)?[？?呀呢吗。！!\s]*$/u.test(
        question,
      )
    )
      return false;
    return (
      stripQuoteBlocks(stripTimeContext(answer.text))
        .trim()
        .replace(/[。.!！]+$/u, '') === target
    );
  });
}

export function evaluateBookingNameGate(
  name: string,
  messages: readonly unknown[],
): NameGateVerdict {
  const target = name?.trim();
  if (!target || isNameAuthoritative(target, messages)) return { decision: 'allow' };
  if (isNameOnlyQuotedSpeaker(target, messages)) {
    return {
      decision: 'reject_collect',
      reason: '提交姓名只出现在引用前缀中，不是候选人直接提供的姓名',
    };
  }
  if (isFromAutoGreeting(target, extractUserTexts(messages))) {
    return {
      decision: 'reject_collect',
      reason: '提交姓名只以自动打招呼昵称出现，需候选人提供真实姓名',
    };
  }
  return { decision: 'allow' };
}

export function isPhoneAuthoritative(
  phone: string,
  messages: readonly unknown[],
  options?: CandidateCorpusOptions,
): boolean {
  const digits = normalizeNumericText(phone ?? '').replace(/\D/g, '');
  if (!isStorableCandidatePhone(digits) || isPlaceholderPhone(digits)) return false;
  return extractCandidateTexts(messages, options).some((text) =>
    normalizeNumericText(text).replace(/\D/g, '').includes(digits),
  );
}

export function evaluateBookingPhoneGate(
  phone: string,
  messages: readonly unknown[],
  options?: CandidateCorpusOptions,
): NameGateVerdict {
  const digits = normalizeNumericText(phone ?? '').replace(/\D/g, '');
  if (!digits) return { decision: 'allow' };
  if (isPhoneAuthoritative(phone, messages, options)) return { decision: 'allow' };
  return {
    decision: 'reject_collect',
    reason: '提交手机号在候选人直接提供的原文中不存在，必须重新索要联系方式',
  };
}
