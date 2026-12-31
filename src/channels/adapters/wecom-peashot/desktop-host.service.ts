import { setTimeout as sleep } from 'node:timers/promises';
import {
  Optional,
  Logger,
  ForbiddenException,
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { HostingRevocations } from '@infra/server/dashboard-access/hosting-revocations';
import type { Subscription } from 'rxjs';
import { ConfigService } from '@nestjs/config';
import { createServer, Server } from 'node:https';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { DashboardAccount } from '@/types/dashboard-account';
import {
  observationFor,
  WECOM_CHANNEL,
  type ChannelDecision,
  wecomId,
} from '@/types/wecom-channel';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { runForTenant } from '@infra/supabase/business-tenant';
import { actionDigest } from '@biz/action-execution/action-identity';
import type { TextCommand } from '../../gateway/contracts/channel-adapter';
import { ReplySendError } from '../../gateway/delivery/reply-send-error';
import { DesktopConnection } from './desktop-connection';
import { DesktopLedger, type DesktopBinding } from './desktop-ledger';
import { DesktopProbeSession } from './desktop-probe-session';
import { attachDesktopWss, type DesktopWire } from './desktop-wss';

const ticketBody = z.strictObject({
  imBotId: wecomId,
  deviceId: wecomId,
  version: z.union([z.literal(3), z.literal(4)]),
});
type Ticket = { binding: DesktopBinding; version: 3 | 4; sessionId: string; expires: number };
type Online = Ticket & { wire: DesktopWire; peer: DesktopConnection | DesktopProbeSession };
@Injectable()
export class DesktopHost implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DesktopHost.name);
  private readonly tickets = new Map<string, Ticket>();
  // 取票期间会等待两次数据库核验。撤销也必须作废尚未返回的请求。
  private readonly issuing = new Map<string, { imBotId: string; corpId?: string }>();
  private readonly online = new Map<string, Online>();
  private readonly rotations = new Map<string, { until: number; grant: string }>();
  private rotate(entry: Online) {
    if (
      entry.peer instanceof DesktopConnection &&
      entry.expires > Date.now() &&
      entry.expires - Date.now() <= 65000 &&
      entry.peer.available
    ) {
      this.rotations.set(entry.binding.grant.imBotId, {
        until: Date.now() + 30000,
        grant: actionDigest(entry.binding.grant),
      });
      entry.peer.rotate();
    }
  }
  private server?: Server;
  private detach?: () => void;
  private timer?: NodeJS.Timeout;
  constructor(
    private readonly config: ConfigService,
    private readonly directory: WecomDirectoryService,
    private readonly ledger: DesktopLedger,
    @Optional() revocations?: HostingRevocations,
  ) {
    this.subscription = revocations?.subscribe((id) => this.disconnectMember(id));
  }
  private readonly subscription?: Subscription;
  async me(actor: DashboardAccount) {
    if (!actor.memberId || actor.disabled || !actor.userId || actor.loginName)
      throw new ForbiddenException();
    const d = await this.directory.read();
    const a = d.accounts.find(
      (x) =>
        x.channel === WECOM_CHANNEL.PEASHOT &&
        x.tenantId === actor.organization &&
        x.memberId === actor.memberId &&
        x.memberActive,
    );
    if (!a) return { account: null };
    return {
      account: {
        imBotId: a.imBotId,
        corpId: a.corpId,
        employeeUserId: a.employeeUserId,
        tenantId: a.tenantId,
        connectionId: d.corps.find((c) => c.corpId === a.corpId)?.archiveConnectionId,
        channel: a.channel,
        revision: a.revision,
        hostingEnabled: a.channel === WECOM_CHANNEL.PEASHOT && a.hostingEnabled,
      },
    };
  }
  async hosting(actor: DashboardAccount, body: unknown) {
    const parsed = z
      .strictObject({ imBotId: wecomId, revision: z.int().positive(), enabled: z.boolean() })
      .safeParse(body);
    if (!parsed.success || !actor.memberId || !actor.userId || actor.disabled || actor.loginName)
      throw new ForbiddenException();
    const { imBotId, revision, enabled } = parsed.data;
    // 旧客户端的启用请求只校验身份，必须等执行连接首次心跳才能开托管。
    const route = observationFor(await this.directory.read(), imBotId, actor.organization);
    if (!route || route.memberId !== actor.memberId || route.revision !== revision)
      throw new ForbiddenException();
    if (!enabled) {
      await this.directory.executionHeartbeat(actor.userId, imBotId, revision, false);
      this.invalidate('account', imBotId);
    }
    return this.me(actor);
  }
  async onApplicationBootstrap() {
    if (this.config.get('WECOM_DESKTOP_ENABLED') !== 'true') return;
    const port = z.coerce
      .number()
      .int()
      .min(1)
      .max(65535)
      .parse(this.config.get('WECOM_DESKTOP_PORT'));
    const cert = await readFile(this.config.getOrThrow<string>('WECOM_DESKTOP_CERT'));
    const key = await readFile(this.config.getOrThrow<string>('WECOM_DESKTOP_KEY'));
    const server = createServer({ cert, key, minVersion: 'TLSv1.2' }, (_req, res) => {
      res.writeHead(404);
      res.end();
    });
    this.detach = attachDesktopWss(server, (t) => this.consume(t));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, this.config.get<string>('WECOM_DESKTOP_HOST') || '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.timer = setInterval(() => void this.prune(), 5000).unref();
  }
  async onModuleDestroy() {
    this.subscription?.unsubscribe();
    clearInterval(this.timer);
    this.rotations.clear();
    this.tickets.clear();
    this.issuing.clear();
    for (const item of this.online.values()) item.wire.disconnect();
    this.detach?.();
    const server = this.server;
    this.server = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  private async prune() {
    await this.directory
      .expireConnections()
      .catch(() => this.logger.warn('执行连接过期状态同步失败'));
    for (const [key, rotation] of this.rotations)
      if (rotation.until <= Date.now()) this.rotations.delete(key);
    for (const [key, t] of this.tickets) if (t.expires <= Date.now()) this.tickets.delete(key);
    await Promise.all(
      [...this.online.values()].map(async (t) => {
        try {
          if (t.expires <= Date.now()) throw new Error();
          await this.ledger.current(t.binding);
          this.rotate(t);
        } catch {
          t.wire.disconnect();
        }
      }),
    );
  }
  async issue(actor: DashboardAccount, body: unknown) {
    const parsed = ticketBody.safeParse(body);
    if (
      !this.server?.listening ||
      !actor.memberId ||
      !actor.userId ||
      actor.disabled ||
      !parsed.success ||
      this.tickets.size + this.issuing.size >= 256
    )
      throw new ForbiddenException();
    const { imBotId, deviceId, version } = parsed.data;
    if (version === 4 && this.config.get('WECOM_DESKTOP_EXECUTE') !== 'true')
      throw new ForbiddenException();
    const pending: { imBotId: string; corpId?: string } = { imBotId };
    this.issuing.set(actor.memberId, pending);
    try {
      const d = await this.directory.read();
      let route: ChannelDecision;
      try {
        route = observationFor(d, imBotId, actor.organization);
      } catch {
        throw new ForbiddenException();
      }
      if (route?.channel !== WECOM_CHANNEL.PEASHOT || route.memberId !== actor.memberId)
        throw new ForbiddenException();
      const { corpId, employeeUserId, tenantId, connectionId } = route;
      pending.corpId = corpId;
      const binding = {
        observeOnly: version === 3,
        userId: actor.userId,
        route,
        corp: d.corps.find((c) => c.corpId === corpId),
        grant: { deviceId, imBotId, corpId, employeeUserId, tenantId, connectionId },
      };
      await this.ledger.current(binding);
      if (!this.server?.listening || this.issuing.get(actor.memberId) !== pending)
        throw new ForbiddenException();
      const sessionId = randomUUID(),
        token = randomBytes(32).toString('base64url'),
        expires = Date.now() + 30000;
      for (const [key, t] of this.tickets)
        if (t.binding.route.memberId === actor.memberId) this.tickets.delete(key);
      this.tickets.set(token, { binding, version, sessionId, expires });
      return { token, expires, sessionId, version, ...binding.grant };
    } finally {
      if (this.issuing.get(actor.memberId) === pending) this.issuing.delete(actor.memberId);
    }
  }
  invalidate(kind: 'account' | 'corp', id: string) {
    const matches = (t: Pick<Ticket, 'binding'>) =>
      (kind === 'corp' ? t.binding.route.corpId : t.binding.route.imBotId) === id;
    for (const [key, req] of this.issuing)
      if ((kind === 'corp' ? req.corpId : req.imBotId) === id) this.issuing.delete(key);
    for (const [key, t] of this.tickets) if (matches(t)) this.tickets.delete(key);
    for (const t of this.online.values()) if (matches(t)) t.wire.disconnect(4003);
  }
  revoke(actor: DashboardAccount) {
    if (!actor.memberId) throw new ForbiddenException();
    this.disconnectMember(actor.memberId);
    return { revoked: true };
  }
  private disconnectMember(memberId: string) {
    this.issuing.delete(memberId);
    for (const [key, t] of this.tickets)
      if (t.binding.route.memberId === memberId) this.tickets.delete(key);
    for (const t of this.online.values())
      if (t.binding.route.memberId === memberId) t.wire.disconnect(4003);
  }
  private consume(token: string) {
    const ticket = this.tickets.get(token);
    this.tickets.delete(token);
    if (!ticket || ticket.expires <= Date.now()) return;
    const { binding, version, sessionId } = ticket,
      bot = binding.route.imBotId;
    if (this.online.has(bot)) return;
    return (wire: DesktopWire) => {
      if (this.online.has(bot)) throw new Error('duplicate_session');
      const expires = Date.now() + 300000;
      const peer =
        version === 3
          ? new DesktopProbeSession(wire, binding.grant, this.ledger.reader(binding))
          : new DesktopConnection(wire, binding, sessionId, this.ledger, expires);
      const entry = { ...ticket, wire, peer, expires };
      const rotation = this.rotations.get(bot);
      if (
        rotation &&
        rotation.until > Date.now() &&
        (version !== 4 || actionDigest(binding.grant) !== rotation.grant)
      )
        throw new Error('rotation_mismatch');
      this.online.set(bot, entry);
      const lifetime = setTimeout(() => wire.disconnect(), 300000).unref();
      let active = true;
      let stream = Promise.resolve();
      return {
        receive: (raw: unknown) => {
          if (!active || entry.expires <= Date.now()) return wire.disconnect();
          if (version === 4) return peer.receive(raw);
          stream = stream
            .then(async () => {
              await this.ledger.current(binding);
              if (
                !active ||
                !raw ||
                typeof raw !== 'object' ||
                !('sessionId' in raw) ||
                raw.sessionId !== sessionId
              )
                throw new Error();
              peer.receive(raw);
            })
            .catch(() => wire.disconnect());
        },
        close: () => {
          active = false;
          clearTimeout(lifetime);
          peer.close();
          if (this.online.get(bot) === entry) this.online.delete(bot);
        },
      };
    };
  }
  async probe(actor: DashboardAccount, body: unknown) {
    const values = z.strictObject({ imBotId: wecomId, chatId: wecomId }).safeParse(body);
    if (!values.success || !actor.memberId) throw new ForbiddenException();
    const current = this.online.get(values.data.imBotId);
    if (
      actor.disabled ||
      current?.binding.route.memberId !== actor.memberId ||
      current.binding.userId !== actor.userId ||
      !(current.peer instanceof DesktopProbeSession)
    )
      throw new ForbiddenException();
    const { binding, peer } = current;
    return runForTenant(binding.route.tenantId, async () => {
      const message = await this.ledger.input(binding, values.data.chatId);
      const result = await peer.probe(
        {
          corpId: binding.route.corpId,
          accountId: binding.route.imBotId,
          chatId: message.chatId,
          inputIds: [message.messageId],
          logicalTurnId: randomUUID(),
        },
        message,
        {
          index: 0,
          text: '只读核验',
          externalRequestId: randomUUID(),
          dispatchAttemptId: randomUUID(),
          dispatchUntil: new Date(Date.now() + 30000).toISOString(),
        },
      );
      await this.ledger.preflight(binding);
      if (this.online.get(binding.route.imBotId) !== current || current.expires <= Date.now())
        throw new ForbiddenException();
      return result;
    });
  }
  async send(route: ChannelDecision, command: TextCommand) {
    const bot = route.imBotId;
    let c = this.online.get(bot);
    if (c) this.rotate(c);
    const rotation = this.rotations.get(bot);
    if (rotation) {
      const until = Math.min(rotation.until, Date.parse(command.attempt.dispatchUntil));
      while (Date.now() < until && this.rotations.get(bot) === rotation) {
        c = this.online.get(bot);
        if (
          c &&
          c.expires - Date.now() > 65000 &&
          c.peer instanceof DesktopConnection &&
          c.peer.available
        )
          break;
        await sleep(50);
      }
      this.rotations.delete(bot);
    }
    c = this.online.get(bot);
    if (
      !c ||
      c.expires - Date.now() <= 65000 ||
      !(c.peer instanceof DesktopConnection) ||
      actionDigest(c.binding.route) !== actionDigest(route)
    )
      throw new ReplySendError(false, false, 'desktop_offline');
    return c.peer.send(command);
  }
}
