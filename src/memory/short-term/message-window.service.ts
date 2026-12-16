import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { RedisService } from '@infra/redis/redis.service';
import { sliceLatestEpisode } from '@resolution/signal/corpus';
import { appendTimeContext } from '@resolution/signal/markers';
import { formatCurrentTime } from '@infra/utils/date.util';
import { MemoryConfig } from '../memory.config';
import type { ShortTermMessage } from './short-term.types';
import {
  buildChatHistoryCacheKey,
  parseCachedChatHistoryMessages,
  rebuildChatHistoryCache,
  serializeCachedChatHistoryMessage,
} from './chat-history-cache.util';
import {
  MEMORY_CHAT_SESSION_PORT,
  type MemoryChatSessionPort,
  type MemoryChatHistoryMessage,
} from '../memory.ports';

interface MessageWindowOptions {
  endTimeInclusive?: number;
  currentUserMessage?: string;
  currentInputIds?: readonly string[];
}

/**
 * 短期记忆服务 — 对话窗口管理
 *
 * 热路径读 Redis 窗口缓存，miss 回退 chat_messages
 * （Supabase 永久存储）最近 N 条并回填缓存。两条路径共用咨询段边界、时长和字符预算。
 */
@Injectable()
export class MessageWindowService {
  private readonly logger = new Logger(MessageWindowService.name);

  constructor(
    @Inject(MEMORY_CHAT_SESSION_PORT)
    private readonly chatSession: MemoryChatSessionPort,
    private readonly config: MemoryConfig,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  /** 供只需要消息数组的调用方使用，历史不可用时返回空窗口。 */
  async getMessages(chatId: string, options?: MessageWindowOptions): Promise<ShortTermMessage[]> {
    try {
      return await this.readMessages(chatId, options);
    } catch (error) {
      this.logger.error(`获取短期记忆失败 [${chatId}]:`, error);
      return [];
    }
  }

  /**
   * 获取裁剪后的消息窗口。缓存与数据库都无法提供证据时向调用方抛出错误。
   *
   * 1. 优先读 Redis 窗口缓存；miss 回退 chat_messages（最近 N 条硬上限）并回填缓存
   * 2. 本批上界裁剪，按闲置间隔取最近咨询段，再从段内末条消息回看历史窗口
   * 3. 注入时间上下文，按字符上限裁剪
   */
  async readMessages(chatId: string, options?: MessageWindowOptions): Promise<ShortTermMessage[]> {
    // 非空 list 即完整历史（list 只由下方 DB 回填创建，写路径只追加不建 key）。
    // 命中与 miss 同一口径：缓存与 DB 都只按条数封顶，语义窗口统一在内存里套。
    const cached = await this.getCachedHistory(chatId);
    const cachedHistory = this.selectWindow(
      cached,
      options?.endTimeInclusive,
      options?.currentUserMessage,
      options?.currentInputIds,
    );
    if (cachedHistory.length > 0) {
      return this.trimByChars(this.injectTimeContext(cachedHistory));
    }

    // DB 只按条数封顶，不带时间谓词：滚动窗口的锚点是最新消息时间，
    // 按 now 过滤会让隔半月回访的候选人拿到空窗口。endTimeInclusive 也不下推 SQL：
    // 边界要区分角色，且缓存回填须保留完整快照——裁剪只是读取时的视图。
    const rawHistory = await this.chatSession.getChatHistory(
      chatId,
      this.config.sessionWindowMaxMessages,
      { requireAvailable: true },
    );
    await this.backfillCache(chatId, rawHistory).catch((error) => {
      this.logger.warn(`回填短期记忆缓存失败 [${chatId}]`, error);
    });

    return this.trimByChars(
      this.injectTimeContext(
        this.selectWindow(
          rawHistory,
          options?.endTimeInclusive,
          options?.currentUserMessage,
          options?.currentInputIds,
        ),
      ),
    );
  }

  private injectTimeContext(messages: MemoryChatHistoryMessage[]): ShortTermMessage[] {
    return messages.map((msg) => ({
      messageId: msg.messageId,
      timestamp: msg.timestamp,
      role: msg.role,
      content: appendTimeContext(msg.content, formatCurrentTime(msg.timestamp)),
      source: msg.source,
      messageType: msg.messageType,
      isSelf: msg.isSelf,
      payloadSource: msg.payloadSource,
    }));
  }

  /** 本批上界只隔离后续入站。已送达的回复仍保留在触发该批的末尾 user 块之前。 */
  private selectWindow(
    messages: MemoryChatHistoryMessage[],
    cutoff?: number,
    currentUserMessage?: string,
    currentInputIds?: readonly string[],
  ): MemoryChatHistoryMessage[] {
    if (cutoff == null || !Number.isFinite(cutoff)) return this.latestWindow(messages);

    const inputIds = new Set(currentInputIds);
    const belongsToBatch = (m: MemoryChatHistoryMessage) =>
      m.role === 'user' && inputIds.has(m.messageId ?? '');
    // 同一毫秒也可能排入下一批，时间边界相等时用本批 ID 区分入站。
    const throughCutoff = messages.filter(
      (m) =>
        m.timestamp < cutoff ||
        (m.timestamp === cutoff && (m.role !== 'user' || !inputIds.size || belongsToBatch(m))),
    );
    // 缓存只含上一批时回查存储；仍缺本批就让生命周期使用真实回调。
    if (inputIds.size && currentUserMessage) {
      const visible = new Set(
        throughCutoff.filter((m) => m.role === 'user').map((m) => m.messageId),
      );
      if (currentInputIds?.some((id) => !visible.has(id))) return [];
    }
    const latest = throughCutoff.at(-1);
    if (!latest) return [];
    // 已知本批有回调，但缓存里只剩上段消息。返回空使读路径回查 DB，
    // 若 DB 也尚未见到本批消息，lifecycle 会保留实际的回调语料。
    if (
      currentUserMessage &&
      cutoff - latest.timestamp >= this.config.consolidationGapSeconds * 1000
    ) {
      return [];
    }
    const lateReplies = messages.filter(
      (message) => message.timestamp > cutoff && message.role === 'assistant',
    );
    const window = this.latestWindow([...throughCutoff, ...lateReplies]);
    const current = window.filter((message) => message.timestamp <= cutoff);
    // 重放旧批次时，之后的新咨询或超出回看预算的回复不能取代触发批次。
    if (current.length === 0) return this.latestWindow(throughCutoff);
    if (inputIds.size) {
      // 已投递的分段可能夹在本批多条入站中间，仅把本批移动到它们之后。
      const batch = window.filter(belongsToBatch);
      if (batch.length !== inputIds.size) return [];
      return [...window.filter((message) => !belongsToBatch(message)), ...batch];
    }
    if (lateReplies.length === 0) return window;
    // 较早调用方没有入站 ID，仍按末尾连续用户消息划分。
    let tail = current.length;
    while (tail > 0 && current[tail - 1].role === 'user') tail--;
    return [
      ...current.slice(0, tail),
      ...window.filter((message) => message.timestamp > cutoff),
      ...current.slice(tail),
    ];
  }

  private latestWindow(messages: MemoryChatHistoryMessage[]): MemoryChatHistoryMessage[] {
    const episode = sliceLatestEpisode(
      messages,
      this.config.consolidationGapSeconds * 1000,
      (message) => message.timestamp,
    );
    const last = episode.at(-1);
    if (!last) return [];
    const start = last.timestamp - this.config.historyWindowSeconds * 1000;
    return episode.filter((message) => message.timestamp >= start);
  }

  private async getCachedHistory(
    chatId: string,
  ): Promise<ReturnType<typeof parseCachedChatHistoryMessages>> {
    if (!this.redisService) return [];

    const rawMessages = await this.redisService
      .lrange<string>(buildChatHistoryCacheKey(chatId), 0, -1)
      .catch((error) => {
        this.logger.warn(`读取短期记忆缓存失败 [${chatId}]`, error);
        return [];
      });

    return parseCachedChatHistoryMessages(rawMessages).sort(
      (left, right) => left.timestamp - right.timestamp,
    );
  }

  private async backfillCache(chatId: string, messages: MemoryChatHistoryMessage[]): Promise<void> {
    if (!this.redisService || messages.length === 0) return;

    const serializedMessages = messages.map((message) =>
      serializeCachedChatHistoryMessage({
        chatId,
        messageId: message.messageId,
        role: message.role,
        content: message.content,
        timestamp: message.timestamp,
        source: message.source,
        messageType: message.messageType,
        isSelf: message.isSelf,
        payloadSource: message.payloadSource,
      }),
    );

    // 这是 list 的唯一创建点（写路径 RPUSHX 只追加不建 key），整段原子重建。
    await rebuildChatHistoryCache(this.redisService, chatId, serializedMessages, {
      maxMessages: this.config.sessionWindowMaxMessages,
      ttlSeconds: this.config.sessionTtl,
    });
  }

  /**
   * 字符上限裁剪 — 从最早的消息开始丢弃，保留最新的
   */
  private trimByChars(messages: ShortTermMessage[]): ShortTermMessage[] {
    const totalChars = messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
    if (totalChars <= this.config.sessionWindowMaxChars) return messages;

    this.logger.warn(
      `会话窗口总长度 ${totalChars} 超过上限 ${this.config.sessionWindowMaxChars}，将丢弃最早的消息`,
    );

    const kept: ShortTermMessage[] = [];
    let charCount = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msgLen = messages[i].content?.length ?? 0;
      if (charCount + msgLen > this.config.sessionWindowMaxChars && kept.length > 0) break;
      kept.unshift(messages[i]);
      charCount += msgLen;
    }

    this.logger.warn(`保留最近 ${kept.length}/${messages.length} 条消息，共 ${charCount} 字符`);
    return kept;
  }
}
