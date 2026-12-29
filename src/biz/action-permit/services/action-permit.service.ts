import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { deliveryFor, WECOM_CHANNEL } from '@/types/wecom-channel';
import { businessTenant } from '@infra/supabase/business-tenant';
import { Inject, Injectable } from '@nestjs/common';
import { UserHostingService } from '@biz/user/services/user-hosting.service';
import { SystemConfigService } from '@biz/hosting-config/services/system-config.service';
import { CandidateBlacklistService } from '@biz/candidate-blacklist/services/candidate-blacklist.service';
import {
  BOT_ACCOUNT_PROVIDER,
  type BotAccountProvider,
  type BotAccountInfo,
} from '@biz/ops-events/providers/bot-account.provider';
import type { ActionDenialReason, PermittedAction } from '@shared-types/action-permit.types';
import { ACTION_DENIAL_REASON, PERMITTED_ACTION } from '@shared-types/action-permit.types';

export type { ActionDenialReason, PermittedAction } from '@shared-types/action-permit.types';
export interface ActionPermitInput {
  chatId: string;
  action: PermittedAction;
  botImId?: string;
  groupId?: string;
  /** 人级黑名单身份；禁止将这些 ID 用来推导聊天暂停。 */
  candidateIds?: readonly (string | undefined | null)[];
}
export type ActionPermit =
  | { allowed: true; reason?: never; pauseExpiresAt?: never }
  | { allowed: false; reason: ActionDenialReason; pauseExpiresAt?: number | null };

@Injectable()
export class ActionPermitService {
  // Bound roster staleness to five seconds; pause/blacklist/switch are always rechecked.
  private roster?: { expiresAt: number; bots: BotAccountInfo[] };
  private rosterRequest?: Promise<BotAccountInfo[]>;

  constructor(
    private readonly hosting: UserHostingService,
    private readonly systemConfig: SystemConfigService,
    private readonly blacklist: CandidateBlacklistService,
    @Inject(BOT_ACCOUNT_PROVIDER) private readonly bots: BotAccountProvider,
    private readonly directory: WecomDirectoryService,
  ) {}

  async evaluate(input: ActionPermitInput): Promise<ActionPermit> {
    try {
      // 接管作用域是聊天，A bot 对话接管不得暂停同一候选人的 B bot 对话。
      const pause = await this.hosting.getChatPause(input.chatId);
      if (pause.paused)
        return {
          allowed: false,
          reason: ACTION_DENIAL_REASON.HOSTING_PAUSED,
          pauseExpiresAt: pause.expiresAt,
        };
      if (await this.blacklist.matchBlacklisted([input.chatId, ...(input.candidateIds ?? [])])) {
        return { allowed: false, reason: ACTION_DENIAL_REASON.CANDIDATE_BLACKLISTED };
      }
      const enabled =
        input.action === PERMITTED_ACTION.PROACTIVE
          ? (await this.systemConfig.getAgentReplyConfig()).reengagementEnabled
          : await this.systemConfig.getAiReplyEnabled();
      if (!enabled) return { allowed: false, reason: ACTION_DENIAL_REASON.GLOBAL_DISABLED };
      if (!input.botImId?.trim())
        return { allowed: false, reason: ACTION_DENIAL_REASON.RECEIVING_BOT_NOT_HOSTED };
      const botId = input.botImId.trim();
      const directory = await this.directory.read();
      const account = directory.accounts.find((a) => a.imBotId === botId);
      const denied = {
        allowed: false,
        reason: ACTION_DENIAL_REASON.RECEIVING_BOT_NOT_HOSTED,
      } as const;
      const proactive = input.action === PERMITTED_ACTION.PROACTIVE;
      if (!account) return denied;
      if (account.channel === WECOM_CHANNEL.STRIDE) {
        if (
          (input.groupId && account.groupId !== input.groupId) ||
          !account.strideVerified ||
          !(await this.getRoster()).some(
            (b) =>
              b.wxid === (account.strideBotId ?? botId) &&
              b.groupId === account.groupId &&
              b.corpId === account.corpId &&
              b.wecomUserId === account.employeeUserId,
          )
        )
          return denied;
      } else if (proactive || !account.memberActive || !account.memberId) return denied;
      if (!proactive && !account.hostingEnabled)
        return account.channel === WECOM_CHANNEL.STRIDE
          ? { allowed: false, reason: ACTION_DENIAL_REASON.GROUP_BLACKLISTED }
          : denied;
      const tenant = businessTenant();
      if (tenant === null || !deliveryFor(directory, botId, tenant ?? account.tenantId, proactive))
        return denied;
      return { allowed: true };
    } catch {
      return { allowed: false, reason: ACTION_DENIAL_REASON.PERMIT_UNAVAILABLE };
    }
  }
  private async getRoster(): Promise<BotAccountInfo[]> {
    if (this.roster && this.roster.expiresAt > Date.now()) return this.roster.bots;
    if (this.rosterRequest) return this.rosterRequest;
    this.rosterRequest = this.bots.getConfiguredBotList().then((bots) => {
      this.roster = { bots, expiresAt: Date.now() + 5_000 };
      return bots;
    });
    try {
      return await this.rosterRequest;
    } finally {
      this.rosterRequest = undefined;
    }
  }
}
