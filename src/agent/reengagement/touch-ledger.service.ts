import { Injectable, Logger } from '@nestjs/common';
import { toErrorMessage } from '@infra/utils/error.util';
import { RedisService } from '@infra/redis/redis.service';
import { TOUCH_RESERVE_RESULT, TOUCH_SLOT_STATE } from '@agent/reengagement/touch-ledger.types';
import type { ReserveResult, TouchSlotState } from './touch-ledger.types';

/**
 * 触达底账（频控 + outbox 幂等状态机）。
 *
 * 状态机：reserved → delivery_attempted → sent | failed | unknown；
 * 确认零发送的掉线任务 → waiting_hosting → 同轮次恢复原子占位 reserved。
 * - `reserve()` 用 Redis SET NX 原子占位；命中 `sent` → duplicate_sent（真已发，跳过）；
 *   命中其它（reserved/attempted）→ duplicate_inflight（上次未确认，可恢复）。
 * - 频控 24h ≤ 2 **只数 sent**（reserved/failed/unknown 不计——否则投递失败重投会被误算成多次触达）。
 * - 一旦进入 delivery_attempted，就处于"外部平台可能已发出"区间，不得盲目重投，
 *   必须靠 ReengagementDeliveryPort 的渠道侧幂等或补偿（见 docs/architecture/reengagement-pipeline.md §5.2）。
 */
@Injectable()
export class TouchLedgerService {
  private readonly logger = new Logger(TouchLedgerService.name);

  /** 触达槽 TTL：覆盖单次复聊生命周期，长于 24h 掉线恢复预算。 */
  private readonly SLOT_TTL_S = 3 * 24 * 60 * 60;
  /** 频控窗口。 */
  private readonly FREQ_WINDOW_MS = 24 * 60 * 60 * 1000;
  /** 同会话触达冷却窗口：避免不同场景在候选人感知上重复追问。 */
  readonly SESSION_TOUCH_COOLDOWN_MS = 2 * 60 * 60 * 1000;
  /** 频控上限。 */
  readonly MAX_TOUCHES_PER_24H = 2;

  constructor(private readonly redis: RedisService) {}

  private slotKey(key: string): string {
    return `reengagement:touch:${key}`;
  }

  private sentListKey(sessionId: string): string {
    return `reengagement:sent:${sessionId}`;
  }

  private lastTouchKey(sessionId: string): string {
    return `reengagement:lastTouch:${sessionId}`;
  }

  /**
   * 一次性副作用幂等占位（运营提醒卡片等非候选人投递动作）：SET NX，默认 7 天。
   * Redis 异常 fail-closed（按「已占过」返回 false，不发）——与 OobReconcileService.claimAnchor
   * 同一口径：占位写不进去就无法保证只发一次，宁可漏一张卡片也不重复骚扰运营；
   * Redis 恢复后下一次触发会重新占位。
   */
  async acquireOnce(key: string, ttlSeconds = 7 * 24 * 60 * 60): Promise<boolean> {
    try {
      return await this.redis.setNx(`reengagement:once:${key}`, '1', ttlSeconds);
    } catch (error) {
      this.logger.warn(
        `[reengagement] 一次性幂等占位失败，本次不发 key=${key}: ${toErrorMessage(error)}`,
      );
      return false;
    }
  }

  /** 原子占位。已存在则按当前状态区分 duplicate_sent / duplicate_inflight。 */
  async reserve(key: string, hostingRecoveryAttempt?: number): Promise<ReserveResult> {
    if (hostingRecoveryAttempt != null) {
      const resumed = await this.redis.eval(
        `
if redis.call('GET', KEYS[1]) == '${TOUCH_SLOT_STATE.WAITING_HOSTING}'
  and tonumber(redis.call('GET', KEYS[2]) or '0') == tonumber(ARGV[1]) then
  redis.call('SETEX', KEYS[1], ARGV[2], '${TOUCH_SLOT_STATE.RESERVED}')
  return 1
end
return 0
`,
        [this.slotKey(key), `${this.slotKey(key)}:hosting-attempt`],
        [hostingRecoveryAttempt, this.SLOT_TTL_S],
      );
      if (resumed === 1) return TOUCH_RESERVE_RESULT.RESERVED;
      // 恢复任务不能在槽丢失后重新占位，也不能接管较新的恢复轮次。
      return (await this.getState(key)) === TOUCH_SLOT_STATE.SENT
        ? TOUCH_RESERVE_RESULT.DUPLICATE_SENT
        : TOUCH_RESERVE_RESULT.DUPLICATE_INFLIGHT;
    }
    const ok = await this.redis.setNx(
      this.slotKey(key),
      TOUCH_SLOT_STATE.RESERVED,
      this.SLOT_TTL_S,
    );
    if (ok) return TOUCH_SLOT_STATE.RESERVED;
    const state = await this.getState(key);
    return state === TOUCH_SLOT_STATE.SENT
      ? TOUCH_RESERVE_RESULT.DUPLICATE_SENT
      : TOUCH_RESERVE_RESULT.DUPLICATE_INFLIGHT;
  }

  async getState(key: string): Promise<TouchSlotState | null> {
    return (await this.redis.get<TouchSlotState>(this.slotKey(key))) ?? null;
  }

  async markDeliveryAttempted(key: string): Promise<void> {
    await this.redis.setex(this.slotKey(key), this.SLOT_TTL_S, TOUCH_SLOT_STATE.DELIVERY_ATTEMPTED);
  }

  /** 只有确定未发送的任务可进入等待态；轮次水位防止旧 job 补账覆盖新轮次的发送。 */
  async markWaitingForHosting(
    key: string,
    attempt: number,
    deliveryRejected = false,
  ): Promise<boolean> {
    return (
      (await this.redis.eval(
        `
local state = redis.call('GET', KEYS[1])
if state and state ~= '${TOUCH_SLOT_STATE.RESERVED}'
  and state ~= '${TOUCH_SLOT_STATE.DELIVERY_ATTEMPTED}'
  and state ~= '${TOUCH_SLOT_STATE.WAITING_HOSTING}' then return 0 end
local previous = tonumber(redis.call('GET', KEYS[2]) or '0')
if previous >= tonumber(ARGV[1]) then
  if previous == tonumber(ARGV[1]) and state == '${TOUCH_SLOT_STATE.WAITING_HOSTING}' then return 1 end
  return 0
end
if state and state ~= '${TOUCH_SLOT_STATE.WAITING_HOSTING}' and ARGV[3] ~= '1' then return 0 end
redis.call('SETEX', KEYS[1], ARGV[2], '${TOUCH_SLOT_STATE.WAITING_HOSTING}')
redis.call('SETEX', KEYS[2], ARGV[2], ARGV[1])
return 1
`,
        [this.slotKey(key), `${this.slotKey(key)}:hosting-attempt`],
        [attempt, this.SLOT_TTL_S, deliveryRejected ? 1 : 0],
      )) === 1
    );
  }

  /** 取消仍在等待的同轮次任务，防止原 job 的补入队重试让已取消任务复活。 */
  async cancelWaitingForHosting(key: string, attempt: number): Promise<void> {
    await this.redis.eval(
      `
if redis.call('GET', KEYS[1]) == '${TOUCH_SLOT_STATE.WAITING_HOSTING}'
  and tonumber(redis.call('GET', KEYS[2]) or '0') == tonumber(ARGV[1]) then
  redis.call('SETEX', KEYS[1], ARGV[2], '${TOUCH_SLOT_STATE.FAILED}')
  return 1
end
return 0
`,
      [this.slotKey(key), `${this.slotKey(key)}:hosting-attempt`],
      [attempt, this.SLOT_TTL_S],
    );
  }

  /** 只释放确定未投递的预占。保留终态防止同一锚点再投，不修改已尝试或未知状态。 */
  async releaseUnsent(key: string): Promise<void> {
    await this.redis.eval(
      `if redis.call('GET', KEYS[1]) == '${TOUCH_SLOT_STATE.RESERVED}' then
         redis.call('SETEX', KEYS[1], ARGV[1], '${TOUCH_SLOT_STATE.FAILED}')
         return 1
       end
       return 0`,
      [this.slotKey(key)],
      [this.SLOT_TTL_S],
    );
  }

  async markSent(key: string, sessionId: string, now: number): Promise<void> {
    // 频控与 session 冷却只数 confirmed sent，避免 shadow/失败投递压制后续真发。
    await this.redis.eval(
      `
redis.call('SETEX', KEYS[1], ARGV[1], '${TOUCH_SLOT_STATE.SENT}')
if redis.call('SET', KEYS[4], '1', 'NX', 'EX', ARGV[1]) then
  redis.call('RPUSH', KEYS[2], ARGV[2])
end
redis.call('EXPIRE', KEYS[2], ARGV[3])
local previous = tonumber(redis.call('GET', KEYS[3]) or '0')
if tonumber(ARGV[2]) > previous then redis.call('SETEX', KEYS[3], ARGV[4], ARGV[2]) end
return 1
`,
      [
        this.slotKey(key),
        this.sentListKey(sessionId),
        this.lastTouchKey(sessionId),
        `${this.slotKey(key)}:counted`,
      ],
      [
        this.SLOT_TTL_S,
        now,
        Math.ceil(this.FREQ_WINDOW_MS / 1000) * 2,
        Math.ceil(this.SESSION_TOUCH_COOLDOWN_MS / 1000) * 2,
      ],
    );
  }

  /** markSent 落库失败等"状态不明" → unknown（不可盲重投，交补偿/告警）。 */
  async markFailedOrUnknown(
    key: string,
    state: typeof TOUCH_SLOT_STATE.FAILED | typeof TOUCH_SLOT_STATE.UNKNOWN,
  ): Promise<void> {
    await this.redis.setex(this.slotKey(key), this.SLOT_TTL_S, state);
    if (state === TOUCH_SLOT_STATE.UNKNOWN) {
      this.logger.error(`[TouchLedger] 触达状态不明，置 unknown 待补偿: key=${key}`);
    }
  }

  /** 近 24h 已 **sent** 的触达次数（频控用）。 */
  async countSentIn24h(sessionId: string, now: number): Promise<number> {
    const raw = await this.redis.lrange<number | string>(this.sentListKey(sessionId), 0, -1);
    const cutoff = now - this.FREQ_WINDOW_MS;
    return raw.map((v) => Number(v)).filter((ts) => Number.isFinite(ts) && ts >= cutoff).length;
  }

  /** 频控是否已达上限。 */
  async isOverFrequencyLimit(sessionId: string, now: number): Promise<boolean> {
    const count = await this.countSentIn24h(sessionId, now);
    return count >= this.MAX_TOUCHES_PER_24H;
  }

  /** 最近一次同会话确认送达触达的时间戳。 */
  async getLastTouchAt(sessionId: string): Promise<number | null> {
    const raw = await this.redis.get<number | string>(this.lastTouchKey(sessionId));
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }

  /** 兼容入口；在线链路应通过 markSent 同一事务提交。 */
  async markLastTouch(sessionId: string, now: number): Promise<void> {
    await this.redis.setex(
      this.lastTouchKey(sessionId),
      Math.ceil(this.SESSION_TOUCH_COOLDOWN_MS / 1000) * 2,
      now,
    );
  }

  /**
   * 同会话触达冷却。语义是"连续两次**无回应**主动触达的最小间隔"——防的是候选人
   * 短时间内被连环追问；候选人在上次触达之后已经回过话时，上次触达已经"落地"
   * （对话恢复过），本次锚点是新一段沉默，冷却不适用。
   *
   * 不这样算时，开场唤醒消耗的冷却窗会压住其后的深漏斗跟进（stopped=session_touch_cooldown），
   * 即便候选人中途已经回来聊过。
   *
   * @param candidateRepliedAt 候选人最近一条消息时间戳；晚于上次触达即视为冷却已被
   *   对话恢复打断。不传/为空时保持旧行为（纯时间窗冷却），fail conservative。
   */
  async isInSessionTouchCooldown(
    sessionId: string,
    now: number,
    options?: { candidateRepliedAt?: number | null },
  ): Promise<boolean> {
    const lastTouchAt = await this.getLastTouchAt(sessionId);
    if (lastTouchAt == null || now - lastTouchAt >= this.SESSION_TOUCH_COOLDOWN_MS) return false;
    const candidateRepliedAt = options?.candidateRepliedAt;
    if (candidateRepliedAt != null && candidateRepliedAt > lastTouchAt) return false;
    return true;
  }
}
