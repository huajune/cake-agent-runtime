import { Logger } from '@nestjs/common';
import { ModelMessage } from 'ai';
import { CallerKind } from '@/enums/agent.enum';
import { MessageType } from '@enums/message-callback.enum';
import { isHumanAgentTextMessage } from '@biz/message/utils/message-provenance.util';
import { type GeneratorInputMessage } from '../generator.types';
import { formatImageCountPlaceholder } from '@resolution/signal/markers';
import { buildConversationCorpus, selectTrailingUserMessages } from '@resolution/signal/corpus';
import { type CorpusBlock, HUMAN_AGENT_MESSAGE_MARKER } from '@shared-types/corpus.types';
import { StorageMessageType } from '@enums/storage-message.enum';
import { decideLaborFormIntent, type LaborFormIntentDecision } from '@resolution/labor-form';
import type { GeneratorInvokeParams } from '../generator.types';

/**
 * 对话消息归一化（PreparationService 的纯函数辅助层）：
 * 输入消息 → AI SDK ModelMessage[]，含字符预算裁剪、本轮 user 文本提取、
 * 多模态图片/表情注入。无 IO、无状态。
 */
const logger = new Logger('ConversationNormalizer');

/** 无 IO 的本轮输入视图；Loader、Resolver 与工具运行时共享同一份结果。 */
export interface NormalizedTurnInput {
  truncatedMessages: GeneratorInputMessage[];
  currentUserMessage: string | undefined;
  currentTurnTexts: string[];
  laborFormIntent: LaborFormIntentDecision;
}

/**
 * 统一完成字符预算和“当前轮”识别。
 *
 * 当前轮不是最后一条消息，而是上一条 assistant 之后连续出现的全部 user 消息；企微
 * debounce/replay 与测试套件多条连发都依赖这个定义。
 */
export function normalizeTurnInput(
  params: Pick<GeneratorInvokeParams, 'messages'>,
  sessionWindowMaxChars: number,
): NormalizedTurnInput {
  const truncatedMessages = truncateToCharBudget(params.messages, sessionWindowMaxChars);
  const currentTurnTexts = trailingUserMessages(truncatedMessages);
  const currentUserMessage = currentTurnTexts.join('\n') || undefined;
  return {
    truncatedMessages,
    currentUserMessage,
    currentTurnTexts,
    laborFormIntent: decideLaborFormIntent(currentUserMessage),
  };
}

/**
 * 取本轮用户输入的**逐条**文本：末尾连续的 user 块（到上一条 assistant 为止）。
 *
 * 为什么不只取最后一条：合并请求（WeCom replay、test-suite 多条连发）下，
 * 末尾可能连续多条 user 且尚未有 assistant 打断。只取最后一条会让下游的
 * 高置信事实提取、阶段推断、guard 告警文本漏掉前面几条的内容。
 *
 * 逐消息设计的判据（身份 fallback 的疑问号门、`[图片消息]` 占位的提取授权域、
 * `$` 锚定类正则）必须拿到分条消息才成立——规则轨等消费方用本函数，不要用
 * 拼接后的展示文本（PR #1000 评审 P0-1）。
 */
function trailingUserMessages(messages: GeneratorInputMessage[]): string[] {
  const dialogue = messages.filter(({ role }) => role === 'user' || role === 'assistant');
  return selectTrailingUserMessages(dialogue)
    .map(({ content }) => content?.trim() ?? '')
    .filter(Boolean);
}

/**
 * 按字符预算裁剪消息窗口：总字符数超限时，从最早的消息开始丢弃，保留最新的若干条，
 * 直到剩余消息总字符数 ≤ maxChars。
 */
export function truncateToCharBudget(
  messages: GeneratorInputMessage[],
  maxChars: number,
): GeneratorInputMessage[] {
  const totalChars = messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
  if (totalChars <= maxChars) return messages;

  logger.warn(`输入消息总长度 ${totalChars} 超过上限 ${maxChars}，将丢弃最早的消息`);

  const kept: GeneratorInputMessage[] = [];
  let charCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msgLen = messages[i].content?.length ?? 0;
    if (charCount + msgLen > maxChars && kept.length > 0) break;
    kept.unshift(messages[i]);
    charCount += msgLen;
  }

  logger.warn(`保留最近 ${kept.length}/${messages.length} 条消息，共 ${charCount} 字符`);
  return kept;
}

/**
 * 把本轮对话归一化为 AI SDK 的 ModelMessage[]：
 *   1. 按 callerKind 选定消息源（WECOM 用 memory 历史，其他用调用方直传的）
 *   2. 转成 ModelMessage
 *   3. 按需注入顶层图片 parts（多模态 vision）
 */
interface NormalizeConversationInput {
  callerKind: CallerKind;
  memoryWindow: GeneratorInputMessage[];
  passedMessages: GeneratorInputMessage[];
  enableVision: boolean;
  imageUrls?: string[];
  imageMessageIds?: string[];
  visualMessageTypes?: Record<string, MessageType.IMAGE | MessageType.EMOTION>;
}

export function normalizeConversation(input: NormalizeConversationInput): ModelMessage[] {
  return normalizeConversationWithCorpus(input).messages;
}

export { HUMAN_AGENT_MESSAGE_MARKER } from '@shared-types/corpus.types';

/**
 * 本轮是否处于「真人正在沟通」态：候选人当前消息块之前，最近一条经理侧消息是真人
 * 手动发送的文本。Agent 已经回复过之后，候选人的下一条就是发给 Agent 的，历史里更早
 * 的真人消息不构成让位理由。skip_reply(scene=human_takeover) 以此为准入条件。
 */
export function resolveHumanTakeoverActive(messages: readonly GeneratorInputMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === 'user') continue;
    if (message.role === 'assistant') return isHumanAgentTextMessage(message);
    return false;
  }
  return false;
}

/**
 * 归一化消息的同时保留语义来源域。AI SDK v7 的 transport messages 不接受 system
 * role，因此 transport 兜底与语料域必须分开：未知/system role 永远标 teaching，
 * 不能因为落成 user transport 就进入候选人证据池。
 */
export function normalizeConversationWithCorpus(input: NormalizeConversationInput): {
  messages: ModelMessage[];
  corpusBlocks: CorpusBlock[];
  /** 见 resolveHumanTakeoverActive；与 messages 同源同批计算，工具运行时只读。 */
  humanTakeoverActive: boolean;
} {
  const source =
    input.callerKind === CallerKind.WECOM && input.memoryWindow.length
      ? input.memoryWindow
      : input.passedMessages;
  const normalized = toModelMessages(source, input.enableVision);
  if (input.imageUrls?.length && input.enableVision) {
    injectImageParts(normalized, input.imageUrls, input.imageMessageIds, input.visualMessageTypes);
  }
  const semanticMessages = normalized.map((message, index) => ({
    role: source[index]?.role ?? message.role,
    messageId: source[index]?.messageId,
    content: message.content,
  }));
  return {
    messages: normalized,
    corpusBlocks: buildConversationCorpus(semanticMessages),
    humanTakeoverActive: resolveHumanTakeoverActive(source),
  };
}

/** 只向生成模型还原实际收发次序，入站语料、工具引文和记忆仍以当前 user 块结尾。 */
export function projectDeliveryOrder(
  messages: ModelMessage[],
  deliveredReplyCount = 0,
): { messages: ModelMessage[]; allowSystemInMessages?: true } {
  if (!deliveredReplyCount || messages.some((m) => m.role !== 'user' && m.role !== 'assistant'))
    return { messages };
  let userStart = messages.length;
  while (userStart > 0 && messages[userStart - 1].role === 'user') userStart--;
  const replyStart = userStart - deliveredReplyCount;
  if (
    userStart === messages.length ||
    replyStart < 0 ||
    messages.slice(replyStart, userStart).some((m) => m.role !== 'assistant')
  )
    return { messages };
  // 只允许这一条由服务生成的固定系统消息，不接收外部系统角色，也不插入候选人原文。
  return {
    allowSystemInMessages: true,
    messages: [
      ...messages.slice(0, replyStart),
      ...messages.slice(userStart),
      ...messages.slice(replyStart, userStart),
      {
        role: 'system',
        content:
          '内部投递记录：以上是实际消息顺序。最后一条招聘经理回复刚刚已经发送，对方尚未回应。仅检查它是否漏答了在它发送前收到的用户消息。已覆盖就只调用 skip_reply(scene=already_answered)，不用再查岗。若有未处理的新地点、班次、资料、问题或情绪，照常处理新增部分。不要把早于回复的消息当成对它的确认。',
      },
    ],
  };
}

/** 把消息内容扁平化成纯文本。 */
export function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => part.text)
      .join(' ');
  }
  return '';
}

/** 转成 AI SDK 的 ModelMessage，并兼容图片回退文本。 */
function toModelMessages(
  messages: readonly GeneratorInputMessage[],
  enableVision: boolean,
): ModelMessage[] {
  return messages.map((message) => {
    const rawTextContent = extractTextFromContent(message.content);
    const textContent =
      message.messageType === StorageMessageType.REVOKE
        ? `${rawTextContent}${rawTextContent.trim() ? '\n' : ''}（该消息已撤回）`
        : rawTextContent;
    if (message.role === 'user' && message.imageUrls?.length) {
      if (enableVision) {
        const imageParts = buildImageParts(message.imageUrls, message.imageMessageIds);
        const textPart = textContent ? [{ type: 'text' as const, text: String(textContent) }] : [];
        return {
          role: 'user',
          content: [...imageParts, ...textPart],
        };
      }

      const fallbackText = formatImageCountPlaceholder(message.imageUrls.length);
      return {
        role: 'user',
        content: textContent ? `${fallbackText} ${textContent}` : fallbackText,
      };
    }

    if (message.role === 'assistant') {
      return {
        role: 'assistant',
        content: isHumanAgentTextMessage(message)
          ? `${HUMAN_AGENT_MESSAGE_MARKER}\n${textContent}`
          : textContent,
      };
    }

    // system 等其余角色一律走下面的 user 兜底：AI SDK v7 禁止 messages 内出现
    // system 角色（系统级指令唯一入口是 instructions），内部链路也从不生成它。
    return {
      role: 'user',
      content: textContent,
    };
  });
}

/**
 * 把顶层图片/表情参数挂回本轮视觉消息所在的位置。
 *
 * WECOM 路径的短期记忆来自 chat_messages，图片刚入库时只有 `[图片消息]`
 * 占位；本轮 imageUrls/imageMessageIds 则来自原始回调 DTO。优先把 image
 * part 注入到末尾连续 user 块里的视觉占位消息，保留「文字 -> 图片 -> 文字」
 * 的真实顺序；如果找不到占位，再兜底挂到最后一条 user message。
 */
function injectImageParts(
  messages: ModelMessage[],
  imageUrls: string[],
  imageMessageIds?: string[],
  visualMessageTypes?: Record<string, MessageType.IMAGE | MessageType.EMOTION>,
): void {
  const imagePartGroups = buildImagePartGroups(imageUrls, imageMessageIds, visualMessageTypes);
  if (imagePartGroups.length === 0) return;

  const trailingUserIndexes = collectTrailingUserIndexes(messages);
  const visualPlaceholderIndexes = trailingUserIndexes.filter((index) =>
    isVisualPlaceholderText(extractTextFromContent(messages[index].content)),
  );

  let nextGroupIndex = 0;
  for (const messageIndex of visualPlaceholderIndexes) {
    const group = imagePartGroups[nextGroupIndex];
    if (!group) break;
    messages[messageIndex] = withImageParts(messages[messageIndex], group);
    nextGroupIndex += 1;
  }

  const remainingGroups = imagePartGroups.slice(nextGroupIndex);
  if (remainingGroups.length > 0) {
    const fallbackIndex = trailingUserIndexes.at(-1) ?? findLastUserIndex(messages);
    if (fallbackIndex == null) return;
    messages[fallbackIndex] = withImageParts(messages[fallbackIndex], remainingGroups.flat());
  }

  logger.log(`注入 ${imagePartGroups.length} 张图片/表情到 user message（多模态 vision）`);
}

function collectTrailingUserIndexes(messages: ModelMessage[]): number[] {
  const trailing = selectTrailingUserMessages(messages);
  return trailing.map((_, index) => messages.length - trailing.length + index);
}

function findLastUserIndex(messages: ModelMessage[]): number | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return i;
  }
  return null;
}

function isVisualPlaceholderText(text: string): boolean {
  return /^\s*\[(?:图片|表情)消息\]/.test(text);
}

function withImageParts(message: ModelMessage, imageParts: ReturnType<typeof buildImageParts>) {
  const textContent = extractTextFromContent(message.content);
  const textPart = textContent ? [{ type: 'text' as const, text: String(textContent) }] : [];
  return {
    role: 'user' as const,
    content: [...imageParts, ...textPart],
  };
}

/** 构建 image parts，并附带可选的图片/表情 messageId 标签。 */
function buildImageParts(
  imageUrls: string[],
  imageMessageIds?: string[],
  visualMessageTypes?: Record<string, MessageType.IMAGE | MessageType.EMOTION>,
) {
  const validUrls = imageUrls
    .map((url) => {
      try {
        return new URL(url);
      } catch {
        logger.warn(`跳过无效的图片/表情 URL: ${url}`);
        return null;
      }
    })
    .filter((url): url is URL => url !== null);

  if (validUrls.length === 0) return [];
  if (imageMessageIds?.length && imageMessageIds.length !== validUrls.length) {
    logger.warn(
      `图片/表情 URL 数量(${validUrls.length})与 messageId 数量(${imageMessageIds.length})不一致，将按现有顺序尽力注入`,
    );
  }

  return validUrls.flatMap((url, index) => {
    const messageId = imageMessageIds?.[index];
    const kindName =
      messageId && visualMessageTypes?.[messageId] === MessageType.EMOTION ? '表情' : '图片';
    const label = messageId
      ? { type: 'text' as const, text: `[${kindName} messageId=${messageId}]` }
      : null;
    const image = { type: 'image' as const, image: url };
    return label ? [label, image] : [image];
  });
}

function buildImagePartGroups(
  imageUrls: string[],
  imageMessageIds?: string[],
  visualMessageTypes?: Record<string, MessageType.IMAGE | MessageType.EMOTION>,
) {
  const flat = buildImageParts(imageUrls, imageMessageIds, visualMessageTypes);
  const groups: Array<typeof flat> = [];
  let current: typeof flat = [];
  for (const part of flat) {
    if (part.type === 'text' && /^\[(?:图片|表情) messageId=/.test(part.text) && current.length) {
      groups.push(current);
      current = [];
    }
    current.push(part);
  }
  if (current.length) groups.push(current);
  return groups;
}
