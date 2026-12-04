import { asRecord } from '@infra/utils/object.util';
import type { GeneratorRunResult } from '../generator/generator.types';
import { OutboundReplySanitizer } from '../guardrail/output/sanitizer/outbound-reply-sanitizer';

/** 采用守卫审过的正文时，回合结果、最后一条助手消息与记忆收尾使用同一文本。 */
export function withReviewedReplyText(
  result: GeneratorRunResult,
  text: string,
): GeneratorRunResult {
  const runTurnEnd = result.runTurnEnd;
  return {
    ...result,
    text,
    responseMessages: replaceFinalResponseText(result.responseMessages, text),
    runTurnEnd: runTurnEnd
      ? (options) =>
          runTurnEnd({ assistantTextOverride: OutboundReplySanitizer.sanitize(text), ...options })
      : undefined,
  };
}

function replaceFinalResponseText(
  messages: GeneratorRunResult['responseMessages'],
  text: string,
): GeneratorRunResult['responseMessages'] {
  if (!messages) return undefined;
  const last = messages.at(-1);
  const textPart = { type: 'text', text };
  if (last?.role !== 'assistant') {
    return text ? [...messages, { role: 'assistant', content: [textPart] }] : messages;
  }
  const updated = { ...last };
  for (const key of ['parts', 'content'] as const) {
    const parts = last[key];
    if (typeof parts === 'string') {
      updated[key] = text;
    } else if (Array.isArray(parts)) {
      let replaced = false;
      const next: unknown[] = [];
      for (const part of parts) {
        const record = asRecord(part);
        if (record?.type !== 'text') next.push(part);
        else if (!replaced) {
          next.push({ ...record, text });
          replaced = true;
        }
      }
      if (!replaced && text) next.push(textPart);
      updated[key] = next;
    }
  }
  return [...messages.slice(0, -1), updated];
}
