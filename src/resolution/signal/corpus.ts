import { extractMessageText, stripFriendVerifyGreeting, stripMessageDecorations } from './markers';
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
        ...(typeof record.messageId === 'string' && record.messageId
          ? { messageId: record.messageId }
          : {}),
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
): Array<Pick<CorpusBlock, 'role' | 'content' | 'messageId'>> {
  const domains = new Set(selection.domains);
  const roles = new Set(selection.roles);
  return blocks
    .filter((block) => domains.has(block.domain) && roles.has(block.role))
    .map(({ role, content, messageId }) => ({
      role,
      content,
      ...(messageId ? { messageId } : {}),
    }));
}

/**
 * 身份闸门与对话识别器的证据域视图：只保留 evidence 域的 user/assistant 消息。
 * teaching（如 revise 指令的 user transport）与 tool_result 永不进入
 * 出处判定、问答确认识别与「字段：值」表单回填。
 */
export function selectEvidenceDialogueMessages(
  blocks: readonly CorpusBlock[],
): Array<Pick<CorpusBlock, 'role' | 'content' | 'messageId'>> {
  return selectCorpusMessages(blocks, {
    domains: ['evidence'],
    roles: ['user', 'assistant'],
  });
}

/** 按原序取尾部连续的候选人消息；证据对话视图只按对话角色分界。 */
export function selectTrailingUserMessages<T>(messages: readonly T[], end = messages.length): T[] {
  let start = end;
  while (start > 0) {
    const message = messages[start - 1];
    if (!message || typeof message !== 'object' || !('role' in message) || message.role !== 'user')
      break;
    start--;
  }
  return messages.slice(start, end);
}

/**
 * 保留最近的连续咨询段。缺时间戳的消息保留原顺序，不打断两条有效时间的比较。
 */
export function sliceLatestEpisode<T>(
  messages: readonly T[],
  gapMs: number,
  getTimestamp: (message: T) => number | null,
): T[] {
  let next: number | null = null;
  for (let index = messages.length - 1; index >= 0; index--) {
    const at = getTimestamp(messages[index]);
    if (at == null || !Number.isFinite(at)) continue;
    if (next !== null && next - at >= gapMs) return messages.slice(index + 1);
    next = at;
  }
  return messages.slice();
}

export function hasPriorCandidateTurn(
  dialogue: readonly { role: string; content: unknown }[],
): boolean {
  // 末尾连发都属本轮；只有经理已回应过本次会话的候选人发言，才展示历史意向。
  const reply = dialogue.map((message) => message.role).lastIndexOf('assistant');
  return (
    reply > 0 &&
    dialogue
      .slice(0, reply)
      .some(
        (message) =>
          message.role === 'user' &&
          stripFriendVerifyGreeting(
            stripMessageDecorations(extractMessageText(message.content)),
          ).trim().length > 0,
      )
  );
}

function classifyMessageRole(role: unknown): { domain: CorpusDomain; role: CorpusRole } {
  if (role === 'user') return { domain: 'evidence', role: 'user' };
  if (role === 'assistant') return { domain: 'evidence', role: 'assistant' };
  if (role === 'tool') return { domain: 'tool_result', role: 'tool' };
  return { domain: 'teaching', role: 'system' };
}
