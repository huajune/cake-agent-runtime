import { z } from 'zod';
import { ReplyDeferredError, type ReplyTurn } from '@biz/reply-execution/reply-execution.types';
import type { InboundMessage } from '@channels/gateway/contracts/inbound-message';
import {
  DesktopContactSession,
  desktopId,
  desktopText,
  type ContactEvidenceReader,
  type DesktopGrant,
} from './desktop-contact';
import type { DesktopPeer, DesktopWire } from './desktop-wss';

const correlation = z.strictObject({ externalRequestId: desktopId, dispatchAttemptId: desktopId });
const segmentSchema = correlation.extend({
  index: z.int().nonnegative(),
  text: desktopText,
  dispatchUntil: z.iso.datetime({ offset: true }),
});
const heartbeat = z.strictObject({
  type: z.literal('device.heartbeat'),
  sessionId: z.uuid(),
  paused: z.boolean(),
  pending: z.int().min(0).max(8),
  testSendConsumed: z.literal(false),
});
const response = correlation.extend({
  type: z.literal('task.result'),
  sessionId: z.uuid(),
  outcome: z.enum(['not_sent', 'duplicate']),
  draftTouched: z.literal(false),
  reason: z.string().regex(/^[a-z_]{1,48}$/),
});
const frameSchema = z.discriminatedUnion('type', [heartbeat, response]);
type ProbeTurn = Pick<ReplyTurn, 'corpId' | 'accountId' | 'chatId' | 'inputIds' | 'logicalTurnId'>;
type ProbeSegment = z.infer<typeof segmentSchema>;
type ProbeResult = { outcome: 'not_sent'; reason: 'dry_run'; draftTouched: false };
type Pending = {
  segment: ProbeSegment;
  dispatched: boolean;
  resolve: (result: ProbeResult) => void;
  reject: (error: ReplyDeferredError) => void;
  deadline: NodeJS.Timeout;
};

// 此接口仅供只读核验，不能注册成 ChannelAdapter.sendText 或把通过结果写入受理账本。
export class DesktopProbeSession implements DesktopPeer {
  private contact?: DesktopContactSession;
  private available = false;
  private closed = false;
  private readonly dispatched = new Set<string>();
  private pending?: Pending;
  private watchdog: NodeJS.Timeout;

  constructor(
    private readonly wire: DesktopWire,
    private readonly grant: DesktopGrant,
    private readonly reader: ContactEvidenceReader,
  ) {
    this.watchdog = setTimeout(() => this.disconnect(), 8000).unref();
  }

  get ready(): boolean {
    return !this.closed && this.available && !this.pending;
  }

  receive(raw: unknown): void {
    if (this.closed) return;
    try {
      if (!this.contact) {
        this.contact = new DesktopContactSession(this.grant, raw, this.reader);
        this.wire.send(this.contact.ready());
        return;
      }
      const frame = frameSchema.parse(raw);
      if (frame.sessionId !== this.contact.ready().sessionId) return this.disconnect();
      if (frame.type === 'device.heartbeat') {
        clearTimeout(this.watchdog);
        this.watchdog = setTimeout(() => this.disconnect(), 40000).unref();
        this.available = !frame.paused && frame.pending === 0;
        if (frame.paused && this.pending) this.disconnect();
        return;
      }
      const pending = this.pending;
      if (
        !pending?.dispatched ||
        frame.externalRequestId !== pending.segment.externalRequestId ||
        frame.dispatchAttemptId !== pending.segment.dispatchAttemptId ||
        Date.parse(pending.segment.dispatchUntil) <= Date.now()
      )
        return this.disconnect();
      // 不向上游传递设备提供的任意错误字符串。只有 dry_run 是有效的观察结论。
      if (frame.outcome !== 'not_sent' || frame.reason !== 'dry_run') {
        this.fail('desktop_identity_unverified');
        return;
      }
      clearTimeout(pending.deadline);
      this.pending = undefined;
      this.available = true;
      pending.resolve({ outcome: 'not_sent', reason: 'dry_run', draftTouched: false });
    } catch {
      this.disconnect();
    }
  }

  async probe(turn: ProbeTurn, message: InboundMessage, input: ProbeSegment): Promise<ProbeResult> {
    if (!this.ready || !this.contact) throw new ReplyDeferredError('desktop_not_ready');
    const segment = segmentSchema.safeParse(input);
    if (!segment.success || !desktopId.safeParse(turn.logicalTurnId).success)
      throw new ReplyDeferredError('invalid_desktop_probe');
    const timeout = Date.parse(segment.data.dispatchUntil) - Date.now();
    if (timeout <= 0 || timeout > 60000) throw new ReplyDeferredError('invalid_desktop_deadline');
    const logicalTurnId = turn.logicalTurnId;
    // 与 PeaShot 队列的三组去重键一致。已发出的旧回执不能被再次使用。
    const keys = [
      'request:' + segment.data.externalRequestId,
      'attempt:' + segment.data.dispatchAttemptId,
      JSON.stringify([turn.corpId, turn.accountId, turn.chatId, logicalTurnId, segment.data.index]),
    ];
    if (keys.some((key) => this.dispatched.has(key)))
      throw new ReplyDeferredError('desktop_duplicate');
    if (this.dispatched.size >= 3 * 1024) throw new ReplyDeferredError('desktop_probe_limit');
    const session = this.contact;
    return new Promise<ProbeResult>((resolve, reject) => {
      const pending: Pending = {
        segment: segment.data,
        dispatched: false,
        resolve,
        reject,
        deadline: setTimeout(() => this.disconnect(), timeout).unref(),
      };
      this.pending = pending;
      void session
        .resolve(turn, message)
        .then((target) => {
          if (this.closed || pending !== this.pending) return;
          if (
            !this.available ||
            logicalTurnId !== turn.logicalTurnId ||
            Date.parse(pending.segment.dispatchUntil) <= Date.now()
          )
            return this.disconnect();
          pending.dispatched = true;
          for (const key of keys) this.dispatched.add(key);
          this.wire.send({
            type: 'task.dispatch',
            sessionId: session.ready().sessionId,
            task: { type: 'wecom.send_text', ...target, logicalTurnId, ...pending.segment },
          });
        })
        .catch(() => {
          if (pending !== this.pending) return;
          if (pending.dispatched) this.disconnect();
          else this.fail('desktop_identity_unverified');
        });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.watchdog);
    this.contact?.close();
    this.fail('desktop_disconnected');
  }

  private disconnect(): void {
    this.close();
    this.wire.disconnect();
  }
  private fail(reason: string): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    clearTimeout(pending.deadline);
    pending.reject(new ReplyDeferredError(reason));
  }
}
