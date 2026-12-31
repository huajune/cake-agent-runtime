import { Injectable, Logger, OnModuleDestroy, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import type { WecomCorp } from '@/types/wecom-channel';
import { ChannelGatewayService } from '../../gateway/ingress/channel-gateway.service';
import { ArchiveCursor } from './archive-cursor';
import { ArchiveSource } from './archive-source';
import { FinanceError, validateOrder } from './finance-sdk.types';
import { apiIntervals, NOT_EXTERNAL_CONTACT, type ApiControl } from './official-api';
import { classify, officialMessage } from './archive-message';

@Injectable()
export class ArchiveSync implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(ArchiveSync.name);
  private readonly active = new Map<string, Promise<void>>();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private ticking = false;
  constructor(
    private readonly config: ConfigService,
    private readonly directory: WecomDirectoryService,
    private readonly cursor: ArchiveCursor,
    private readonly source: ArchiveSource,
    private readonly gateway: ChannelGatewayService,
  ) {}
  enabled() {
    return !this.stopped && this.config.get('WECOM_ARCHIVE_ENABLED') === 'true';
  }
  onApplicationBootstrap() {
    if (!this.enabled()) return;
    this.timer = setInterval(() => void this.tick(), 1000);
    this.timer.unref();
    void this.tick();
  }
  async onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.allSettled(this.active.values());
  }
  async tick() {
    if (!this.enabled() || this.ticking) return;
    this.ticking = true;
    try {
      const d = await this.directory.read();
      await this.source.retain?.(d.corps);
      for (const c of d.corps) if (c.credentialRef) void this.wake(c);
    } catch {
      this.log.error('archive_directory_unavailable');
    } finally {
      this.ticking = false;
    }
  }
  wake(c: WecomCorp) {
    if (!this.enabled() || !c.credentialRef) return Promise.resolve();
    const id = c.corpId;
    if (this.active.has(id)) return this.active.get(id);
    const task = this.drain(c)
      .catch(() => {
        this.log.error({ event: 'archive_sync_stopped', scope: this.label(id) });
      })
      .finally(() => this.active.delete(id));
    this.active.set(id, task);
    return task;
  }
  private label(id: string) {
    return createHash('sha256').update(id).digest('hex').slice(0, 10);
  }
  private async current(c: WecomCorp) {
    const d = await this.directory.read();
    if (
      !this.enabled() ||
      !d.corps.some(
        (x) =>
          x.corpId === c.corpId &&
          x.credentialRef &&
          x.credentialRef === c.credentialRef &&
          c.revision === x.revision &&
          c.archiveConnectionId === x.archiveConnectionId,
      )
    )
      throw new Error('archive_revoked');
    return d.accounts;
  }
  private async drain(c: WecomCorp): Promise<void> {
    const lease = await this.cursor.acquire(c.corpId, c.revision);
    if (!lease) return;
    const scope = this.label(c.corpId);
    let phase = 'coverage',
      requests = 0;
    const totals = {
      raw: 0,
      valid: 0,
      stored: 0,
      inserted: 0,
      duplicates: 0,
      profileMissing: 0,
      blockers: 0,
      group: 0,
      internal: 0,
      outside: 0,
      switch: 0,
      disagree: 0,
      consentEvent: 0,
    };
    const control: ApiControl = {
      before: async (stage) => {
        phase = stage;
        await lease.pace(stage, apiIntervals[stage]);
      },
    };
    try {
      if (lease.expired) throw new Error('archive_window_unverified');
      let anchor = lease.history
        ? await lease.anchor(() => this.directory.archiveAnchor(c.corpId))
        : null;
      if (anchor) this.log.warn({ event: 'archive_replay_required', scope });
      while (requests < 8) {
        phase = 'configuration';
        await this.current(c);
        await lease.renew();
        await lease.pace('sdk', 25);
        phase = 'sdk';
        requests++;
        const { rows, excludedEmployees, revision } = await this.source.page(c, lease.seq);
        const raw = rows.length;
        totals.raw += raw;
        phase = 'sequence';
        if (raw && lease.history) await lease.behind();
        const next = validateOrder(lease.seq, rows);
        phase = 'coverage';
        const covered =
          anchor && rows.some((r) => r.seq === anchor.seq && r.msgid === anchor.msgid);
        if (anchor && (!raw || (BigInt(next) >= BigInt(anchor.seq) && !covered)))
          throw new Error('archive_window_unverified');

        phase = 'identity';
        const accounts = await this.current(c);
        const excluded = new Set(excludedEmployees);
        // 单聊双方可能包含目录尚未登记的员工，按当前凭据版本核实许可名单。
        const employees = rows.some((r) => !r.roomid && !!r.from && r.tolist?.length === 1)
          ? await this.source.employees(c, revision, control)
          : new Set<string>();
        const classified = rows.map((row) => classify(c, accounts, row, excluded, employees));
        const candidates = rows.flatMap((row, index) => {
          const pair = classified[index];
          if (typeof pair === 'string') {
            totals[pair]++;
            return [];
          }
          return [{ row, pair }];
        });
        // 仅当本页存在受管员工外部单聊消息时才清空 fresh，避免公司无关群聊刷屏把派单存档新鲜窗反复踢失效。
        if (candidates.length > 0) await lease.behind();
        const queries = new Map(candidates.map(({ pair }) => [pair.query.chatId, pair.query]));
        const profiles = new Map<string, unknown>();
        let grants: Map<string, number | null>;
        let expires = 0;
        for (const { row, pair } of candidates) {
          const { query } = pair;
          const id = query.chatId;
          phase = 'permission';
          await lease.renew();
          if (!grants || performance.now() >= expires) {
            profiles.clear();
            const api = await this.source.api(c, query, revision, control);
            grants = await api.archiveGrants(
              [...queries.values()],
              !grants && employees.size ? employees : undefined,
            );
            expires = performance.now() + 5000;
          }
          const since = grants.get(id);
          if (since === undefined) throw new Error('archive_consent_missing');
          if (row.msgtype === 'agree' || row.msgtype === 'disagree') {
            totals.consentEvent++;
            continue;
          }
          if (since === null) {
            totals.disagree++;
            continue;
          }
          if (row.msgtime < since) throw new Error('archive_consent_missing');
          phase = 'profile';
          if (!profiles.has(id)) {
            const api = await this.source.api(c, query, revision, control);
            const { detail } = await api.profile();
            profiles.set(id, detail);
          }
          phase = 'identity';
          const latest = classify(c, await this.current(c), row, excluded, employees);
          if (
            typeof latest === 'string' ||
            latest.a.revision !== pair.a.revision ||
            latest.query.chatId !== id
          )
            throw new Error('archive_account_changed');
          await this.source.verifyRevision(c, revision);
          if (performance.now() >= expires) {
            phase = 'permission';
            const api = await this.source.api(c, query, revision, control);
            if ((await api.archiveGrants([query])).get(id) !== since)
              throw new Error('archive_consent_changed');
          }
          const detail = profiles.get(id);
          if (detail === NOT_EXTERNAL_CONTACT) {
            // 只依赖官方许可和已核实的双方同意。托管绑定不能替代存档许可。
            if (!employees.has(query.employeeUserId) || employees.has(query.externalUserId))
              throw new Error('archive_contact_unverified');
            totals.profileMissing++;
          }
          const message = officialMessage(row, pair, detail, lease.history);
          totals.valid++;
          if (message.archive.blocker) totals.blockers++;
          await lease.renew();
          phase = 'gateway';
          await this.gateway.accept(message, (inserted) => {
            if (inserted) totals.inserted++;
            else totals.duplicates++;
          });
          totals.stored++;
        }
        phase = 'checkpoint';
        const finalAccounts = await this.current(c);
        // 过滤项也要复核。处理其他行期间登记或撤销员工时不能沿用旧分类提交整页。
        for (const [index, row] of rows.entries()) {
          const before = classified[index],
            after = classify(c, finalAccounts, row, excluded, employees);
          if (
            typeof before === 'string'
              ? before !== after
              : typeof after === 'string' ||
                before.query.chatId !== after.query.chatId ||
                before.a.revision !== after.a.revision
          )
            throw new Error('archive_account_changed');
        }
        await this.source.verifyRevision(c, revision);
        const preserveFresh = !lease.history && raw > 0 && candidates.length === 0;
        if (preserveFresh) await lease.commit(next, !raw, covered ? anchor : undefined, true);
        else await lease.commit(next, !raw, covered ? anchor : undefined);
        if (covered) anchor = null;
        if (!raw) break;
      }
      if (totals.raw || requests > 1)
        this.log.log({
          event: 'archive_progress',
          scope,
          ...totals,
          requests,
          seq: lease.seq,
          history: lease.history,
          caughtUp: await this.cursor.fresh(c.corpId, c.revision),
        });
    } catch (error) {
      const reason = error instanceof FinanceError ? error.stage : phase;
      this.log.warn({ event: 'archive_page_held', phase, reason, scope, ...totals, requests });
      await lease.failed();
    } finally {
      await lease.release();
    }
  }
}
