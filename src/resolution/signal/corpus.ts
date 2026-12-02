import {
  extractMessageText,
  parseTimeContextAt,
  stripFriendVerifyGreeting,
  stripMessageDecorations,
} from './markers';
import type { CorpusBlock, CorpusDomain, CorpusRole } from '@shared-types/corpus.types';

/**
 * 给对话消息补结构化语料域。只做封闭 role 字符串映射，不理解自然语言内容。
 * 未知 role 按 teaching 处理，避免 SDK 的 user transport 兜底把内部文本抬成证据。
 */
export function buildConversationCorpus(messages: readonly unknown[]): CorpusBlock[] {
  return messages.flatMap((message, index) => {
    if (!message || typeof message !== 'object') return [];
    const record = message as Record<string, unknown>;
    const semantic = classifyMessageRole(record.role);
    return [
      {
        id: `conversation-${index}`,
        domain: semantic.domain,
        role: semantic.role,
        content: record.content,
      },
    ];
  });
}

export function selectCorpusMessages(
  blocks: readonly CorpusBlock[],
  selection: {
    domains: readonly CorpusDomain[];
    roles: readonly CorpusRole[];
  },
): Array<{ role: CorpusRole; content: unknown }> {
  const domains = new Set(selection.domains);
  const roles = new Set(selection.roles);
  return blocks
    .filter((block) => domains.has(block.domain) && roles.has(block.role))
    .map((block) => ({ role: block.role, content: block.content }));
}

/**
 * 身份闸门与对话识别器的证据域视图：只保留 evidence 域的 user/assistant 消息。
 * teaching（如 revise 指令的 user transport）与 tool_result 永不进入
 * 出处判定、问答确认识别与「字段：值」表单回填。
 */
export function selectEvidenceDialogueMessages(
  blocks: readonly CorpusBlock[],
): Array<{ role: CorpusRole; content: unknown }> {
  return selectCorpusMessages(blocks, {
    domains: ['evidence'],
    roles: ['user', 'assistant'],
  });
}

/** 最近摘要按候选人和账号召回，只有同一聊天的结束时间可用于裁剪。 */
export function getSessionSummaryEnd(
  sessionId: string,
  summary?: { sessionId: string; endTime: string } | null,
): string | undefined {
  return summary && summary.sessionId === sessionId ? summary.endTime : undefined;
}

/** 按上次会话的结束时间裁剪滚动窗口，生成消息、证据与回复修复共用同一边界。 */
export function selectCurrentSessionMessages<T extends { role: string; content: unknown }>(
  messages: readonly T[],
  previousSessionEnd?: string,
): readonly T[] {
  const end = Date.parse(previousSessionEnd ?? '');
  if (!Number.isFinite(end)) return messages;

  let lastStamped = -1;
  let afterEnd = false;
  const current = messages.filter((message, index) => {
    const at = parseTimeContextAt(extractMessageText(message.content));
    if (at !== null) {
      lastStamped = index;
      afterEnd = at > end;
    }
    return afterEnd;
  });
  if (lastStamped < 0) return messages;
  if (current.length > 0) return current;
  // 旧窗口有时间戳、回调末尾暂未打标时，保留仍待回复的本轮输入。
  const tail = messages.slice(lastStamped + 1);
  return tail.slice(tail.map((message) => message.role).lastIndexOf('assistant') + 1);
}

export function resolveCurrentSessionDialogue<T extends { role: string; content: unknown }>(
  messages: readonly T[],
  previousSessionEnd?: string,
): { dialogue: readonly T[]; hasPriorCandidateTurn: boolean } {
  const dialogue = selectCurrentSessionMessages(messages, previousSessionEnd);

  // 末尾连发都属本轮；只有经理已回应过本次会话的候选人发言，才展示历史意向。
  const reply = dialogue.map((message) => message.role).lastIndexOf('assistant');
  const hasPriorCandidateTurn =
    reply > 0 &&
    dialogue
      .slice(0, reply)
      .some(
        (message) =>
          message.role === 'user' &&
          stripFriendVerifyGreeting(
            stripMessageDecorations(extractMessageText(message.content)),
          ).trim().length > 0,
      );
  return { dialogue, hasPriorCandidateTurn };
}

function classifyMessageRole(role: unknown): { domain: CorpusDomain; role: CorpusRole } {
  if (role === 'user') return { domain: 'evidence', role: 'user' };
  if (role === 'assistant') return { domain: 'evidence', role: 'assistant' };
  if (role === 'tool') return { domain: 'tool_result', role: 'tool' };
  return { domain: 'teaching', role: 'system' };
}
