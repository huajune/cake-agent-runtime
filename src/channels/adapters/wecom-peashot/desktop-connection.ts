import { randomUUID } from 'node:crypto';
import { REPLY_SEGMENT_PRECHECK_PENDING } from '@biz/action-execution/action-execution.types';
import { z } from 'zod';
import type { DesktopReceipt, TextCommand } from '../../gateway/contracts/channel-adapter';
import { ReplySendError } from '../../gateway/delivery/reply-send-error';
import type { DesktopWire, DesktopPeer } from './desktop-wss';
import {
  ArchiveNotCurrentError,
  type CachedCustomer,
  DesktopContactSession,
  type DesktopTarget,
  desktopId,
  desktopText,
} from './desktop-contact';
import type { DesktopBinding, DesktopLedger } from './desktop-ledger';

const scope = z.strictObject({
  version: z.literal(4),
  sessionId: z.uuid(),
  deviceId: desktopId,
  connectionId: desktopId,
  tenantId: desktopId,
  corpId: desktopId,
  employeeUserId: desktopId,
  imBotId: desktopId,
});
const correlation = scope.extend({ externalRequestId: desktopId, dispatchAttemptId: desktopId });
export const desktopDeviceFrame = z.discriminatedUnion('type', [
  scope.extend({ type: z.literal('device.register'), mode: z.literal('execute') }),
  scope.extend({
    type: z.literal('device.heartbeat'),
    paused: z.boolean(),
    loggedIn: z.literal(true),
  }),
  correlation.extend({
    type: z.literal('task.prepared'),
    draftMatches: z.literal(true),
    targetMatches: z.literal(true),
  }),
  correlation.extend({
    type: z.literal('task.result'),
    permitId: z.uuid().optional(),
    draftTouched: z.boolean(),
    outcome: z.enum(['not_sent', 'ui_observed', 'unknown', 'duplicate']),
  }),
]);
type Pending = {
  command: TextCommand;
  resolve: (receipt: DesktopReceipt) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  phase: 'preparing' | 'issuing' | 'committed';
  permit?: string;
  until: string;
};
const refused = (reason: string) => new ReplySendError(false, false, reason);
const ARCHIVE_WAIT_MS = 12000;
const ARCHIVE_POLL_MS = 250;

/** v4 独立校验，拒绝测试帧。只接纳当前许可对应且已入账的回执。 */
export class DesktopConnection implements DesktopPeer {
  private ready = false;
  private hosting = false;
  private closed = false;
  private sending?: Promise<DesktopReceipt>;
  private rotating = false;
  private turnCustomer?: { turnId: string; cache: { value?: CachedCustomer } };
  private readonly completed = new Map<string, string>();
  get available() {
    return this.ready && !this.closed && !this.sending;
  }
  rotate() {
    if (!this.available) return false;
    this.rotating = true;
    this.ready = false;
    this.wire.disconnect(4001);
    return true;
  }
  private contact?: DesktopContactSession;
  private pending?: Pending;
  private timer: NodeJS.Timeout;
  private serial = Promise.resolve();
  private readonly id;
  constructor(
    private readonly wire: DesktopWire,
    readonly binding: DesktopBinding,
    sessionId: string,
    private readonly ledger: DesktopLedger,
    private readonly expires = Date.now() + 300000,
  ) {
    this.id = scope.parse({ version: 4, sessionId, ...binding.grant });
    this.timer = setTimeout(() => this.wire.disconnect(), 8000).unref();
  }
  receive(raw: unknown) {
    if (
      this.sending &&
      raw &&
      typeof raw === 'object' &&
      'type' in raw &&
      raw.type === 'device.heartbeat' &&
      (!('paused' in raw) || raw.paused !== false || !('loggedIn' in raw) || raw.loggedIn !== true)
    ) {
      this.close();
      this.wire.disconnect();
      return;
    }
    this.serial = this.serial
      .then(() => this.process(raw))
      .catch(() => {
        this.close();
        this.wire.disconnect();
      });
  }
  private async process(raw: unknown) {
    const msg = desktopDeviceFrame.parse(raw);
    if (
      this.closed ||
      Date.now() >= this.expires ||
      scope.keyof().options.some((k) => this.id[k] !== msg[k])
    )
      throw new Error('session_mismatch');
    await this.ledger.current(this.binding);
    if (this.closed) return;
    if (Date.now() >= this.expires) throw new Error('desktop_expired');
    if (msg.type === 'device.register' && !this.contact) {
      const { employeeUserId: _, ...bound } = this.binding.grant;
      // 复用只读联系人核验器，写权限只由本连接上的 task.commit 提供。
      this.contact = new DesktopContactSession(
        this.binding.grant,
        {
          ...bound,
          version: 3,
          type: 'device.register',
          sessionId: this.id.sessionId,
          mode: 'observe',
        },
        this.ledger.reader(this.binding),
      );
      this.wire.send({ ...this.id, type: 'device.ready' });
      return;
    }
    if (!this.contact || msg.type === 'device.register')
      throw new Error('duplicate_or_missing_registration');
    if (msg.type === 'device.heartbeat') {
      if (!msg.paused || this.hosting) {
        await this.ledger.heartbeat(this.binding, !msg.paused);
        this.hosting = !msg.paused;
      }
      if (this.closed) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.wire.disconnect(), 40000).unref();
      this.ready = !msg.paused;
      if (msg.paused && this.sending) throw new Error('desktop_paused');
      return;
    }
    const key = JSON.stringify([msg.externalRequestId, msg.dispatchAttemptId]);
    if (
      msg.type === 'task.result' &&
      this.completed.has(key) &&
      (msg.permitId === this.completed.get(key) || (msg.outcome === 'duplicate' && !msg.permitId))
    )
      return;
    const p = this.pending;
    if (
      !p ||
      p.command.externalRequestId !== msg.externalRequestId ||
      p.command.attempt.dispatchAttemptId !== msg.dispatchAttemptId ||
      Date.parse(p.until) <= Date.now()
    )
      throw new Error('unmatched_attempt');
    if (msg.type === 'task.prepared') {
      if (p.phase !== 'preparing') throw new Error('permit_consumed');
      p.phase = 'issuing';
      const permit = randomUUID();
      // 落库签发 wecom_permit 前先等待存档追平并复核，避免无关同事消息把已落库许可踢断锁死账号。
      await this.ensurePreparedPreflight(p);
      await this.ledger.permit(this.binding, p.command, this.id.sessionId, permit, p.until);
      await this.ledger.current(this.binding);
      if (this.closed || p !== this.pending || !this.ready || Date.parse(p.until) <= Date.now())
        throw new Error('stale_permit');
      p.permit = permit;
      p.phase = 'committed';
      this.wire.send({
        ...this.id,
        type: 'task.commit',
        permitId: permit,
        externalRequestId: msg.externalRequestId,
        dispatchAttemptId: msg.dispatchAttemptId,
        dispatchUntil: p.until,
      });
      return;
    }
    if (
      msg.permitId !== p.permit ||
      (msg.outcome === 'ui_observed' && (p.phase !== 'committed' || !msg.draftTouched))
    )
      throw new Error('invalid_permit');
    if (msg.outcome === 'duplicate' && p.phase === 'committed') return;
    await this.finish(p, msg.outcome, msg.draftTouched, msg.outcome === 'unknown');
  }
  async send(command: TextCommand): Promise<DesktopReceipt> {
    // 整轮顺序由投递层持有。连接仅保证同一时间只有一个待批准请求。
    while (this.sending) await this.sending.catch(() => undefined);
    this.sending = this.dispatch(command);
    try {
      return await this.sending;
    } finally {
      this.sending = undefined;
    }
  }
  private async waitForArchive(until: number): Promise<boolean> {
    const remaining = until - Date.now();
    if (!(remaining > ARCHIVE_POLL_MS)) return false;
    // 慢 Redis 复查也受同一截止时间约束，迟到的结果不能恢复派单。
    let timer: NodeJS.Timeout;
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), remaining);
    });
    try {
      while (Date.now() + ARCHIVE_POLL_MS < until) {
        await new Promise<void>((resolve) => setTimeout(resolve, ARCHIVE_POLL_MS));
        if (this.closed || !this.ready) throw refused('desktop_revoked');
        if (Date.now() >= until) return false;
        if (await Promise.race([this.ledger.archiveCurrent(this.binding), expired]))
          return Date.now() < until;
      }
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  private async ensurePreparedPreflight(p: Pending): Promise<void> {
    let retryUntil: number | undefined;
    for (;;) {
      try {
        await this.ledger.preflight(this.binding);
        return;
      } catch (error) {
        if (!(error instanceof ArchiveNotCurrentError)) throw error;
        retryUntil ??= Math.min(
          Date.now() + ARCHIVE_WAIT_MS,
          Date.parse(p.until) - 1000,
          this.expires,
        );
        if (!(await this.waitForArchive(retryUntil))) throw error;
        if (this.closed || p !== this.pending || !this.ready || Date.parse(p.until) <= Date.now())
          throw new Error('stale_permit');
      }
    }
  }
  private async resolveTarget(command: TextCommand): Promise<DesktopTarget> {
    const { turn, index, dispatchUntil } = command.attempt;
    let retryUntil: number | undefined;
    if (this.turnCustomer?.turnId !== turn.logicalTurnId)
      this.turnCustomer = { turnId: turn.logicalTurnId, cache: {} };
    const customerCache = this.turnCustomer.cache;
    for (;;) {
      try {
        const message = await this.ledger.input(this.binding, turn.chatId);
        if (
          message.imContactId !== command.imContactId ||
          command.imRoomId ||
          turn.recovery.replySegments?.[index] !== command.text
        )
          throw refused('target_mismatch');
        const target = await this.contact.resolve(
          turn,
          message,
          turn.recovery.replySegments.slice(0, index),
          customerCache,
        );
        await this.ledger.preflight(this.binding);
        return target;
      } catch (error) {
        if (!(error instanceof ArchiveNotCurrentError)) throw error;
        // 所有派单前检查共享首次落后起的窗口。追平后复读绑定、来信和会话末尾，同段内复用已核验头像避免重复下载。
        retryUntil ??= Math.min(
          Date.now() + ARCHIVE_WAIT_MS,
          Date.parse(dispatchUntil),
          this.expires,
        );
        if (!(await this.waitForArchive(retryUntil))) throw error;
        if (this.closed || !this.ready) throw refused('desktop_revoked');
      }
    }
  }
  private async dispatch(command: TextCommand): Promise<DesktopReceipt> {
    if (
      this.closed ||
      !this.ready ||
      !this.contact ||
      !command.attempt ||
      !desktopText.safeParse(command.text).success ||
      !desktopId.safeParse(command.externalRequestId).success
    )
      throw refused('desktop_unavailable');
    const { turn, index, dispatchAttemptId, dispatchUntil } = command.attempt;
    try {
      const target = await this.resolveTarget(command);
      const remaining = Math.min(
        Date.parse(dispatchUntil) - Date.now(),
        60000,
        this.expires - Date.now(),
      );
      if (!(remaining > 0) || !this.ready || this.closed || !(await command.attempt.recheck()))
        throw refused('desktop_revoked');
      const until = new Date(
        Math.min(Date.parse(dispatchUntil), Date.now() + remaining, this.expires),
      ).toISOString();
      if (this.closed || !this.ready || Date.parse(until) <= Date.now())
        throw refused('desktop_expired');
      return await new Promise<DesktopReceipt>((resolve, reject) => {
        this.pending = {
          command,
          resolve,
          reject,
          until,
          phase: 'preparing',
          timer: setTimeout(() => this.wire.disconnect(), Date.parse(until) - Date.now()).unref(),
        };
        try {
          this.wire.send({
            ...this.id,
            type: 'task.dispatch',
            externalRequestId: command.externalRequestId,
            dispatchAttemptId,
            dispatchUntil: until,
            task: {
              ...target,
              type: 'wecom.send_text',
              logicalTurnId: turn.logicalTurnId,
              index,
              text: command.text,
            },
          });
        } catch {
          this.close();
          this.wire.disconnect();
        }
      });
    } catch (error) {
      if (error instanceof ReplySendError) throw error;
      // 仅在 task.dispatch 前确认没有发送时延后。许可发出后的未知结果仍由回执结算。
      if (error instanceof ArchiveNotCurrentError)
        throw new ReplySendError(false, true, REPLY_SEGMENT_PRECHECK_PENDING);
      throw refused('desktop_precheck_failed');
    }
  }
  private async finish(p: Pending, outcome: string, draft: boolean | null, unknown: boolean) {
    if (this.pending !== p) return;
    this.pending = undefined;
    clearTimeout(p.timer);
    try {
      if (outcome === 'ui_observed')
        await this.ledger.note(
          this.binding,
          p.command,
          this.id.sessionId,
          outcome,
          draft,
          p.permit,
        );
      else await this.ledger.note(this.binding, p.command, this.id.sessionId, outcome, draft);
      const externalRequestId = p.command.externalRequestId;
      const dispatchAttemptId = p.command.attempt.dispatchAttemptId;
      this.completed.set(JSON.stringify([externalRequestId, dispatchAttemptId]), p.permit);
      if (outcome === 'ui_observed') {
        p.resolve({
          outcome,
          externalRequestId,
          dispatchAttemptId,
          sessionId: this.id.sessionId,
          imBotId: this.id.imBotId,
          permitId: p.permit,
        });
        return;
      }
    } catch {
      unknown = true;
    }
    if (unknown) {
      this.ready = false;
      this.wire.disconnect(4003);
    }
    p.reject(new ReplySendError(unknown, false, 'desktop_' + (unknown ? 'unknown' : outcome)));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    // close 可能与第一包心跳交错，等版本返回后再撤销。过期版本不能关闭新连接。
    void this.serial
      .then(async () => {
        if (this.hosting && !this.rotating) await this.ledger.heartbeat(this.binding, false);
      })
      .catch(() => {
        /* 换绑已使旧版本失效，异常断电由数据库租期限制。 */
      });
    this.ready = false;
    this.turnCustomer = undefined;
    clearTimeout(this.timer);
    this.contact?.close();
    const p = this.pending;
    if (p) void this.finish(p, 'disconnected', null, p.phase === 'committed');
  }
}
