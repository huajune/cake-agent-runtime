import { ConflictException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { CRON_JOB } from '@infra/queue/cron.constants';
import { CronRunnerService } from '@infra/queue/cron-runner.service';
import {
  BOT_ACCOUNT_PROVIDER,
  type BotAccountProvider,
} from '@biz/ops-events/providers/bot-account.provider';
import {
  GROUP_DIRECTORY_PROVIDER,
  type GroupDirectoryProvider,
} from '@biz/ops-events/providers/group-directory.provider';
import type { PersonalEdit } from '@infra/server/dashboard-access/hosting-binding.schema';
import { HostingRevocations } from '@infra/server/dashboard-access/hosting-revocations';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { corpIdSchema, wecomId, WECOM_CHANNEL } from '@/types/wecom-channel';
import { HostingBindingsRepository } from './hosting-bindings.repository';
import { CenterScopeService } from './center-scope.service';

type StrideRoster = Map<string, { groupId: string; tenantId: string; platformId: string }>;

@Injectable()
export class HostingBindingsService {
  private syncing?: Promise<number>;
  constructor(
    private readonly repository: HostingBindingsRepository,
    @Inject(GROUP_DIRECTORY_PROVIDER) private readonly groups: GroupDirectoryProvider,
    @Inject(BOT_ACCOUNT_PROVIDER) private readonly bots: BotAccountProvider,
    private readonly scopes: CenterScopeService,
    private readonly cron: CronRunnerService,
    private readonly config: ConfigService,
    private readonly wecom: WecomDirectoryService,
    private readonly revocations?: HostingRevocations,
  ) {}

  /** 在监听回调、启动队列之前补齐旧版名册。已核验的账号重启时不依赖 Stride 在线。 */
  async prepareStride(): Promise<void> {
    this.assertWritable();
    const [snapshot, directory] = await Promise.all([
      this.repository.directory(),
      this.wecom.read(),
    ]);
    const expected: StrideRoster = new Map();
    const current = new Map(directory.accounts.map((a) => [a.imBotId, a]));
    for (const group of snapshot.groups) {
      if (!group.tenantId) continue;
      for (const bot of group.bots) {
        const account = current.get(bot.id);
        if (account?.channel === WECOM_CHANNEL.PEASHOT) continue;
        expected.set(bot.id, {
          groupId: group.id,
          tenantId: group.tenantId,
          platformId: account?.strideBotId ?? bot.id,
        });
      }
    }
    const ready = (byId: typeof current) => {
      for (const [id, scope] of expected) {
        const a = byId.get(id);
        if (!a?.strideVerified || a.tenantId !== scope.tenantId || a.groupId !== scope.groupId)
          return false;
      }
      return true;
    };
    if (ready(current)) return;
    await this.readAndSync(expected);
    const refreshed = await this.wecom.read();
    if (!ready(new Map(refreshed.accounts.map((a) => [a.imBotId, a]))))
      throw new ServiceUnavailableException('Stride 存量账号归属未核实，停止启动');
  }

  @Cron('23 */5 * * * *', { timeZone: 'Asia/Shanghai' })
  async scheduledSync() {
    if (this.config.get<string>('NODE_ENV') !== 'production') return;
    await this.cron.run(
      CRON_JOB.HOSTING_DIRECTORY_SYNC,
      { timeMs: 90_000, maxRows: 12_000 },
      async (budget) => {
        await budget.checkpoint();
        budget.recordProcessed(await this.sync());
      },
    );
  }

  sync(): Promise<number> {
    this.assertWritable();
    return (this.syncing ??= this.readAndSync().finally(() => {
      this.syncing = undefined;
    }));
  }

  async save(
    memberId: string,
    tenant: string,
    actor: string,
    stride?: {
      groupId?: string | null;
      previousGroupId?: string | null;
      previousOwnerId?: string | null;
    },
    personal?: PersonalEdit,
  ) {
    this.assertWritable();
    if (stride?.groupId) await this.sync();
    await this.repository.call('save_hosting_bindings', {
      p_member_id: memberId,
      p_tenant: tenant,
      p_actor: actor,
      ...(stride && { p_stride: stride }),
      ...(personal && { p_peashot: personal }),
    });
    if (personal) this.revocations?.next(memberId);
    if (stride) this.scopes.invalidate();
  }

  private assertWritable() {
    if (this.config.get<string>('READ_ONLY_PREVIEW') === 'true')
      throw new ConflictException('此预览环境为只读');
  }

  private async readAndSync(expected?: StrideRoster): Promise<number> {
    const startedAt = new Date().toISOString();
    const deadline = AbortSignal.timeout(expected ? 20_000 : 60_000);
    const [groups, bots] = await Promise.all([
      this.groups.getAllGroups(deadline),
      this.bots.getConfiguredBotList(true, deadline),
    ]).catch(() => {
      throw new ServiceUnavailableException('Stride 目录读取失败，请稍后重新同步');
    });
    if (groups.length > 2000 || bots.length > 10000 || Date.now() - Date.parse(startedAt) > 90_000)
      throw new ServiceUnavailableException('本轮 Stride 目录超出同步范围，请重新核对');
    if (
      bots.some(
        (bot) =>
          !corpIdSchema.safeParse(bot.corpId).success ||
          !wecomId.safeParse(bot.wecomUserId).success,
      )
    )
      throw new ServiceUnavailableException('Stride 目录缺少企业或员工标识，保留原快照');
    if (expected) {
      const live = new Map(bots.map((bot) => [bot.wxid?.trim(), bot.groupId]));
      for (const { platformId, groupId } of expected.values()) {
        if (live.get(platformId) !== groupId)
          throw new ServiceUnavailableException('Stride 存量账号或小组不完整，保留原快照');
      }
    }
    await this.repository.call(
      expected ? 'sync_stride_upgrade_directory' : 'sync_hosting_directory',
      {
        p_started_at: startedAt,
        p_groups: groups.map(({ id, name }) => ({ id, name })),
        p_bots: bots.map((bot) => ({
          id: bot.wxid?.trim(),
          group_id: bot.groupId,
          corp_id: bot.corpId,
          employee_user_id: bot.wecomUserId,
          status: bot.status,
          name: bot.name || bot.wxid,
        })),
      },
    );
    this.scopes.invalidate();
    return groups.length + bots.length;
  }
}
