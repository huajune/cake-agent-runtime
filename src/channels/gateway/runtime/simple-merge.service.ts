import { createHash } from 'node:crypto';
import { MESSAGE_MERGE_JOB_OPTIONS } from '@infra/queue/queue-policy';
import { RedisLeaseService } from '@infra/queue/redis-lease.service';
import { toErrorMessage } from '@infra/utils/error.util';
import { sleep } from '@infra/utils/async.util';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { RedisService } from '@infra/redis/redis.service';
import { InboundMessage } from '../contracts/inbound-message';
import { RedisKeyBuilder } from './redis-key.util';
import { MessageRuntimeConfigService } from './message-runtime-config.service';
import { WecomMessageObservabilityService } from '../telemetry/wecom-message-observability.service';

/**
 * 简化版消息聚合服务
 *
 * 设计原则：
 * - 基于“最后一条消息后的静默窗口”做 debounce 聚合
 * - 不维护复杂会话状态机，也不使用“队列满立即处理”这类额外分支
 * - 消息存储在 Redis List 中，Worker 处理时按静默窗口决定是否真正触发 Agent
 *
 * 流程：
 * 1. 消息到达 → 存入 Redis List (wecom:message:pending:{chatId})
 * 2. 记录本会话“最后一条消息时间”
 * 3. 每条消息都创建一个延迟检查任务（delay=静默窗口）
 * 4. Worker 执行时，只有当“距离最后一条消息已静默足够久”才真正取出并处理本轮消息
 */
@Injectable()
export class SimpleMergeService implements OnModuleInit {
  private readonly logger = new Logger(SimpleMergeService.name);

  // Redis 配置
  private readonly PENDING_TTL_SECONDS = 300; // 5分钟过期兜底
  /**
   * 处理锁租约模型（三个时长的约束关系）：
   * - PROCESSING_LOCK_TTL_SECONDS（90s）：锁的单次租约。持锁 worker 处理期间由心跳续期，
   *   进程崩溃后孤悬锁最长存活一个租约，远小于 PENDING_TTL_SECONDS，消息不会等锁等到过期。
   * - LOCK_HEARTBEAT_INTERVAL_MS（30s）：续期心跳间隔，必须 < TTL/2，正常处理中每个租约
   *   至少有 2 次续期机会（Agent 调用 + replay 可达数分钟，靠心跳维持租约）。
   * - LOCK_RETRY_DELAY_MS（30s）：锁冲突时补建重检任务的延迟。孤悬锁最长在
   *   TTL + 1 个重检周期（120s）内被新 worker 接手，期间 pending 由重检续期兜底。
   */
  private readonly PROCESSING_LOCK_TTL_SECONDS = 90;
  private readonly LOCK_HEARTBEAT_INTERVAL_MS = 30000;
  private readonly LOCK_RETRY_DELAY_MS = 30000;
  private readonly QUIET_WINDOW_FOLLOWUP_DELAY_MS = 200;
  // 静默窗口检查任务创建失败时的本地重试（兜 Redis/队列瞬时抖动），耗尽后上抛交由上游记录失败。
  private readonly QUEUE_ADD_MAX_ATTEMPTS = 3;
  private readonly QUEUE_ADD_RETRY_DELAY_MS = 200;
  // 按原消息身份重试确认；即使首次执行成功但响应丢失，也不能确认后来入队的消息。
  private readonly ACK_MAX_ATTEMPTS = 3;

  constructor(
    private readonly redisService: RedisService,
    private readonly runtimeConfig: MessageRuntimeConfigService,
    private readonly wecomObservability: WecomMessageObservabilityService,
    @InjectQueue('message-merge') private readonly messageQueue: Queue,
    private readonly leases: RedisLeaseService,
  ) {}

  async onModuleInit() {
    this.logger.log(
      `SimpleMergeService 已初始化: 静默窗口=${this.runtimeConfig.getMergeDelayMs()}ms`,
    );
  }

  /**
   * 添加消息到聚合队列
   * 这是外部调用的主入口
   */
  async addMessage(messageData: InboundMessage): Promise<void> {
    await this.runtimeConfig.syncSnapshot();

    const chatId = messageData.acceptedScope?.queueKey ?? messageData.chatId;
    const pendingKey = RedisKeyBuilder.pending(chatId);
    const single = messageData.archive && !this.runtimeConfig.isMessageMergeEnabled();
    const lastMessageAt = single ? 0 : Date.now();
    const mergeDelayMs = single ? 0 : this.runtimeConfig.getMergeDelayMs();

    // 写入 pending 和静默窗口后可能还没创建 Bull job 就中断。重领时只补调度，
    // 不能重复追加、改变输入顺序或把静默窗口推迟到重放时间。
    if (messageData.acceptedScope) {
      const stored = await this.redisService.eval(
        `
        for _, raw in ipairs(redis.call('LRANGE', KEYS[1], 0, -1)) do
          local ok, row = pcall(cjson.decode, raw)
          if ok and type(row) == 'table' and row.messageId == ARGV[1] then
            redis.call('EXPIRE', KEYS[1], ARGV[3])
            redis.call('EXPIRE', KEYS[2], ARGV[3])
            return 1
          end
        end
        redis.call('RPUSH', KEYS[1], ARGV[2])
        redis.call('EXPIRE', KEYS[1], ARGV[3])
        redis.call('SETEX', KEYS[2], ARGV[3], ARGV[4])
        return 1
        `,
        [pendingKey, RedisKeyBuilder.lastMessageAt(chatId)],
        [
          messageData.messageId,
          JSON.stringify(
            single
              ? { ...messageData, acceptedScope: { ...messageData.acceptedScope, single: true } }
              : messageData,
          ),
          this.PENDING_TTL_SECONDS,
          String(lastMessageAt),
        ],
      );
      if (Number(stored) !== 1) throw new Error('pending_write_unconfirmed');
    } else {
      await this.redisService.rpush(pendingKey, JSON.stringify(messageData));
      await this.redisService.expire(pendingKey, this.PENDING_TTL_SECONDS);
      await this.redisService.setex(
        RedisKeyBuilder.lastMessageAt(chatId),
        this.PENDING_TTL_SECONDS,
        String(lastMessageAt),
      );
    }

    // 2. 仅用于观测当前待处理队列长度
    const queueLength = await this.redisService.llen(pendingKey);

    this.logger.debug(`[${chatId}] 消息已加入聚合队列，当前队列长度: ${queueLength}`);

    // 3. 为本条消息创建一次“静默窗口检查”任务
    //
    // 不能吞掉 queue.add 失败：消息虽已在 Redis pending，但若这是本会话最后一条消息，
    // 「下一条消息会再次创建任务」不成立，pending 只会等 TTL 过期后被静默丢弃。先重试若干次，
    // 仍失败则上抛——由上游 dispatchMessage 的 catch 记录 failure 流水/告警，转为「可见的失败」
    // 而非静默丢消息。
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.QUEUE_ADD_MAX_ATTEMPTS; attempt++) {
      try {
        await this.messageQueue.add(
          'process',
          { chatId },
          {
            jobId: `${chatId}:${messageData.messageId}`,
            delay: mergeDelayMs,
            ...MESSAGE_MERGE_JOB_OPTIONS,
          },
        );
        this.logger.debug(
          `[${chatId}] 静默窗口检查任务已创建，jobId=${chatId}:${messageData.messageId}, delay=${mergeDelayMs}ms`,
        );
        await this.wecomObservability.markQueueAdd(messageData.messageId);
        return;
      } catch (error) {
        lastError = error;
        const errorMessage = toErrorMessage(error);
        this.logger.warn(
          `[${chatId}] 创建延迟任务失败（第 ${attempt}/${this.QUEUE_ADD_MAX_ATTEMPTS} 次）: ${errorMessage}`,
        );
        if (attempt < this.QUEUE_ADD_MAX_ATTEMPTS) {
          await this.delay(this.QUEUE_ADD_RETRY_DELAY_MS * attempt);
        }
      }
    }

    const finalMessage = toErrorMessage(lastError);
    this.logger.error(
      `[${chatId}] 创建延迟任务最终失败（已重试 ${this.QUEUE_ADD_MAX_ATTEMPTS} 次），上抛交由上游记录失败: ${finalMessage}`,
    );
    if (lastError instanceof Error) {
      throw lastError;
    }
    throw new Error(String(lastError));
  }

  private delay(ms: number): Promise<void> {
    return sleep(ms);
  }

  /**
   * 抓取 pending 列表当前快照（不从队列中移除）。
   *
   * 每次从队首读取：列表可能在长回合期间过期、被确认或重建，旧下标没有身份含义。
   * 调用方按 messageId 排除本轮已读消息，终态后只确认实际处理的身份。
   * 无法解析或缺少身份的项保留原样并报错，不将它们算作已处理输入。
   */
  async claimPendingSnapshot(
    chatId: string,
  ): Promise<{ messages: InboundMessage[]; batchId: string }> {
    const pendingKey = RedisKeyBuilder.pending(chatId);

    const rawMessages = await this.redisService.lrange<unknown>(pendingKey, 0, -1);

    if (!rawMessages || rawMessages.length === 0) {
      this.logger.debug(`[${chatId}] 待处理队列为空（可能已被其他 Worker 处理）`);
      return { messages: [], batchId: '' };
    }

    const messages: InboundMessage[] = [];
    const seenIds = new Set<string>();
    for (const raw of rawMessages) {
      try {
        const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          throw new Error('invalid_pending_message');
        const messageId = (parsed as Record<string, unknown>).messageId;
        if (typeof messageId !== 'string' || !messageId.trim())
          throw new Error('missing_pending_message_identity');
        if (seenIds.has(messageId)) continue;
        const message = parsed as InboundMessage;
        if (message.acceptedScope?.single && messages.length) break;
        seenIds.add(messageId);
        messages.push(message);
        if (message.acceptedScope?.single) break;
      } catch {
        this.logger.error(`[${chatId}] pending 消息无法解析或缺少身份，保留原项待核查`);
      }
    }

    const membership = JSON.stringify([...seenIds].sort());
    const batchId = messages.length
      ? `batch_${chatId}_${createHash('sha256').update(membership).digest('hex').slice(0, 32)}`
      : '';
    this.logger.debug(`[${chatId}] 读取 ${messages.length} 条待处理消息, batchId=${batchId}`);

    return { messages, batchId };
  }

  /** 按原消息身份原子确认；重复确认、部分确认和队列重建均不会裁掉新输入。 */
  async ackPendingMessageIds(chatId: string, messageIds: readonly string[]): Promise<void> {
    if (!messageIds.length) return;
    if (messageIds.some((id) => typeof id !== 'string' || !id.trim()))
      throw new Error('reply_pending_identity_missing');
    const ids = [...new Set(messageIds)];
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.ACK_MAX_ATTEMPTS; attempt++) {
      try {
        const acknowledged = await this.redisService.eval(
          `
          local wanted = {}
          for _, id in ipairs(cjson.decode(ARGV[1])) do wanted[id] = true end
          local rows = redis.call('LRANGE', KEYS[1], 0, -1)
          for _, row in ipairs(rows) do
            local ok, item = pcall(cjson.decode, row)
            if ok and type(item) == 'table' and type(item.messageId) == 'string'
              and wanted[item.messageId] then redis.call('LREM', KEYS[1], 0, row) end
          end
          return 1
        `,
          [RedisKeyBuilder.pending(chatId)],
          [JSON.stringify(ids)],
        );
        if (acknowledged !== 1) throw new Error('reply_pending_ack_unconfirmed');
        this.logger.debug(`[${chatId}] ack 已处理 ${ids.length} 个 pending 消息身份`);
        return;
      } catch (error) {
        lastError = error;
        const errorMessage = toErrorMessage(error);
        this.logger.warn(
          `[${chatId}] ack pending 失败（第 ${attempt}/${this.ACK_MAX_ATTEMPTS} 次，ids=${ids.length}）: ${errorMessage}`,
        );
        if (attempt < this.ACK_MAX_ATTEMPTS) {
          await this.delay(this.QUEUE_ADD_RETRY_DELAY_MS * attempt);
        }
      }
    }
    if (lastError instanceof Error) {
      throw lastError;
    }
    throw new Error(String(lastError));
  }

  async acquireProcessingLock(chatId: string, ownerToken: string): Promise<boolean> {
    return Boolean(
      await this.leases.acquire(RedisKeyBuilder.lock(chatId), this.PROCESSING_LOCK_TTL_SECONDS, {
        owner: ownerToken,
      }),
    );
  }

  /**
   * delayed job 在静默窗口结束前被唤醒时，按剩余窗口显式补建下一次检查。
   * 创建失败必须抛出：当前 job 会由 Bull 标失败并按 attempts 重试，不能留下只有 TTL 的 pending。
   */
  async scheduleQuietWindowRetryCheck(
    chatId: string,
    minimumDelayMs = this.QUIET_WINDOW_FOLLOWUP_DELAY_MS,
  ): Promise<boolean> {
    const pendingKey = RedisKeyBuilder.pending(chatId);
    const queueLength = await this.redisService.llen(pendingKey);
    if (queueLength === 0) return false;

    const remainingDelayMs = await this.getRemainingQuietWindowMs(chatId);
    const scheduledDelayMs = Math.max(remainingDelayMs, minimumDelayMs);
    await this.refreshPendingLease(chatId);
    await this.addRetryCheckJob({
      chatId,
      jobId: `${chatId}:quietretry:${Date.now()}`,
      delayMs: scheduledDelayMs,
      reason: '静默窗口重检',
    });
    this.logger.debug(
      `[${chatId}] 静默窗口未结束，已补建重检任务（delay=${scheduledDelayMs}ms, pending=${queueLength}）`,
    );
    return true;
  }

  /**
   * 锁冲突时的兜底重检。
   *
   * 正常情况下锁由同 chat 的另一个存活 worker 持有，它处理完会自查新消息，
   * 冲突任务静默跳过是安全的。但持锁进程被发版重启杀死时，锁会孤悬到 TTL 过期
   * （最长 PROCESSING_LOCK_TTL_SECONDS），期间所有检查任务若只是跳过，pending 会跟着
   * 自身 TTL 过期、消息永久丢失。
   *
   * 这里做两件事：
   * 1. 续期 pending / lastMessageAt，保证消息能活到孤悬锁过期之后；
   * 2. 补建一个延迟重检任务（按时间桶去重，同窗口内只建一个），锁过期后接手处理。
   */
  async scheduleLockRetryCheck(chatId: string): Promise<void> {
    const pendingKey = RedisKeyBuilder.pending(chatId);
    const queueLength = await this.redisService.llen(pendingKey);
    if (queueLength === 0) return;

    await this.refreshPendingLease(chatId);
    const bucket = Math.floor(Date.now() / this.LOCK_RETRY_DELAY_MS);
    await this.addRetryCheckJob({
      chatId,
      jobId: `${chatId}:lockretry:${bucket}`,
      delayMs: this.LOCK_RETRY_DELAY_MS,
      reason: '锁冲突重检',
    });
    this.logger.debug(
      `[${chatId}] 锁冲突，已补建重检任务（delay=${this.LOCK_RETRY_DELAY_MS}ms, pending=${queueLength}）`,
    );
  }

  private async refreshPendingLease(chatId: string): Promise<void> {
    await this.redisService.expire(RedisKeyBuilder.pending(chatId), this.PENDING_TTL_SECONDS);
    await this.redisService.expire(RedisKeyBuilder.lastMessageAt(chatId), this.PENDING_TTL_SECONDS);
  }

  private async addRetryCheckJob(params: {
    chatId: string;
    jobId: string;
    delayMs: number;
    reason: string;
  }): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.QUEUE_ADD_MAX_ATTEMPTS; attempt++) {
      try {
        await this.messageQueue.add(
          'process',
          { chatId: params.chatId },
          {
            jobId: params.jobId,
            delay: params.delayMs,
            ...MESSAGE_MERGE_JOB_OPTIONS,
          },
        );
        return;
      } catch (error) {
        lastError = error;
        this.logger.warn(
          `[${params.chatId}] 创建${params.reason}任务失败（第 ${attempt}/${this.QUEUE_ADD_MAX_ATTEMPTS} 次）: ${toErrorMessage(error)}`,
        );
        if (attempt < this.QUEUE_ADD_MAX_ATTEMPTS) {
          await this.delay(this.QUEUE_ADD_RETRY_DELAY_MS * attempt);
        }
      }
    }
    this.logger.error(
      `[${params.chatId}] 创建${params.reason}任务最终失败，上抛交由 Bull 记录 failed/retry: ${toErrorMessage(lastError)}`,
    );
    if (lastError instanceof Error) throw lastError;
    throw new Error(String(lastError));
  }

  /**
   * 持锁处理期间的租约续期心跳。
   *
   * 锁 TTL（90s）短于一次完整的 Agent 调用 + replay 重跑（可达数分钟），持锁 worker
   * 必须周期性续期，否则锁会在处理中途过期、被并发 worker 抢走导致同 chat 双份回复。
   * 反过来，进程崩溃后没有心跳，孤悬锁最长一个租约（90s）即自动让位——这是把
   * 「崩溃恢复速度」与「长任务持锁」解耦的关键。
   *
   * 返回停止函数，调用方必须在处理结束（finally）时调用。timer 已 unref，不阻塞进程退出。
   */
  startLockHeartbeat(chatId: string, ownerToken: string): () => void {
    const timer = setInterval(() => {
      void this.renewProcessingLock(chatId, ownerToken)
        .then((renewed) => {
          if (renewed) return this.refreshPendingLease(chatId);
          this.logger.warn(
            `[${chatId}] 处理锁心跳续期失败：锁已过期或易主（本 worker 可能已被判定死亡）`,
          );
        })
        .catch((error: unknown) => {
          const errorMessage = toErrorMessage(error);
          this.logger.warn(`[${chatId}] 处理锁心跳续期异常: ${errorMessage}`);
        });
    }, this.LOCK_HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** 仅当仍是锁持有者时才续期（Lua 原子判断），避免误续他人的锁。 */
  async renewProcessingLock(chatId: string, ownerToken: string): Promise<boolean> {
    return this.leases.renew({
      key: RedisKeyBuilder.lock(chatId),
      owner: ownerToken,
      ttlSeconds: this.PROCESSING_LOCK_TTL_SECONDS,
    });
  }

  async releaseProcessingLock(chatId: string, ownerToken: string): Promise<void> {
    await this.leases.release({
      key: RedisKeyBuilder.lock(chatId),
      owner: ownerToken,
      ttlSeconds: this.PROCESSING_LOCK_TTL_SECONDS,
    });
  }

  /**
   * 检查是否有新消息（Agent 处理完后调用）
   * 如果有新消息，则按照“最后一条消息后的静默窗口”补建下一轮检查任务
   */
  async checkAndProcessNewMessages(chatId: string): Promise<boolean> {
    const pendingKey = RedisKeyBuilder.pending(chatId);
    const queueLength = await this.redisService.llen(pendingKey);

    if (queueLength === 0) {
      return false;
    }

    const remainingDelayMs = await this.getRemainingQuietWindowMs(chatId);
    const scheduledDelayMs =
      remainingDelayMs > 0 ? remainingDelayMs : this.QUIET_WINDOW_FOLLOWUP_DELAY_MS;

    this.logger.log(
      `[${chatId}] Agent 处理完后发现 ${queueLength} 条新消息，按静默窗口补建 follow-up 任务，delay=${scheduledDelayMs}ms`,
    );

    try {
      const newJobId = `${chatId}:followup:${Date.now()}`;
      await this.messageQueue.add(
        'process',
        { chatId },
        {
          jobId: newJobId,
          delay: scheduledDelayMs,
          ...MESSAGE_MERGE_JOB_OPTIONS,
        },
      );
      return true;
    } catch (error) {
      const errorMessage = toErrorMessage(error);
      this.logger.error(`[${chatId}] 创建重试任务失败: ${errorMessage}`);
      return false;
    }
  }

  async isQuietWindowElapsed(chatId: string): Promise<boolean> {
    const remainingDelayMs = await this.getRemainingQuietWindowMs(chatId);
    return remainingDelayMs <= 0;
  }

  private async getRemainingQuietWindowMs(chatId: string): Promise<number> {
    await this.runtimeConfig.syncSnapshot();

    const rawValue = await this.redisService.get<string>(RedisKeyBuilder.lastMessageAt(chatId));
    const lastMessageAt = Number(rawValue);
    const mergeDelayMs = this.runtimeConfig.getMergeDelayMs();

    if (!Number.isFinite(lastMessageAt) || lastMessageAt <= 0) {
      return 0;
    }

    const idleMs = Date.now() - lastMessageAt;
    return Math.max(mergeDelayMs - idleMs, 0);
  }

  /**
   * 获取统计信息
   */
  getStats() {
    return {
      mergeDelayMs: this.runtimeConfig.getMergeDelayMs(),
    };
  }
}
