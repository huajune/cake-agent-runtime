import { ActionPermitService } from '@biz/action-permit/services/action-permit.service';
import { ActionExecutorService } from '@biz/action-execution/action-executor.service';
import { ActionRecoveryRegistry } from '@biz/action-execution/action-recovery.registry';
import type {
  ActionExecution,
  ActionIntent,
  ActionSyncContext,
} from '@biz/action-execution/action-execution.types';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GroupInvitationChannel } from '@biz/group-task/providers/group-channel.provider';
import { MemoryService } from '@memory/memory.service';
import { OpsEventsRecorderService } from '@biz/ops-events/services/ops-events-recorder.service';
import { OpsNotifierService } from '@notification/services/ops-notifier.service';
import { normalizeCityName as normalizeCity } from '@resolution/geo';
import { sleep } from '@infra/utils/async.util';
import { BusinessTenantResolver, runForTenant } from '@infra/supabase/business-tenant';
import { recordToolDecision } from '@observability/context/tool-observation';
import { toErrorMessage } from '@infra/utils/error.util';
import { refreshMemberCountsFromEnterpriseList } from '@tools/invite/enterprise-room-count.util';
import { GroupContext } from '../group-task.types';
import {
  hasGroupCapacity,
  summarizeCityGroupInventory,
  type CityGroupInventory,
} from '../group-inventory.util';
import { GroupMembershipService } from './group-membership.service';
import { GroupResolverService } from './group-resolver.service';
import {
  ACTION_EVIDENCE_KIND,
  ACTION_KIND,
  ACTION_STATE,
} from '@shared-types/action-execution.contract';
import { PERMITTED_ACTION } from '@shared-types/action-permit.types';
import type {
  GroupInviteDelivery,
  GroupInviteFailureReason,
  GroupInviteSelection,
} from '@shared-types/group-invite.types';
import {
  GROUP_INVITE_DELIVERY,
  GROUP_INVITE_FAILURE_REASON,
  GROUP_INVITE_SELECTION,
} from '@shared-types/group-invite.types';

const COMPAT_RETRY_DELAYS_MS = [3000, 5000, 8000];

export interface GroupInviteInput {
  /** Independent proactive tasks use their own touch slot, never the inbound action runtime. */
  action?: typeof PERMITTED_ACTION.PROACTIVE | typeof PERMITTED_ACTION.TOOL;
  corpId: string;
  userId: string;
  sessionId: string;
  botImId: string;
  botUserId: string;
  contactWxid: string;
  city: string;
  industry?: string;
  turnKey: string;
  logicalTurnId?: string;
  inputOccurredAt?: string;
  /** Live dispatch guard only; never stored in the action record. */
  authorize?: () => Promise<boolean>;
  messageId?: string;
  contactName?: string;
  chatId?: string;
}

export interface GroupInviteCitySnapshot {
  totalGroups: number;
  memberLimit: number;
  byIndustry: CityGroupInventory['industries'];
}

export type { GroupInviteFailureReason } from '@shared-types/group-invite.types';
export interface GroupInviteResult {
  success: boolean;
  actionStatus?: ActionExecution<unknown>['status'];
  actionId?: string;
  requestId?: string;
  actionDispatched?: boolean;
  actionReason?: string;
  localSync?: ActionExecution<unknown>['localSync'];
  groupName?: string;
  alreadyInGroup?: boolean;
  reason?: GroupInviteFailureReason;
  inviteDelivery?: GroupInviteDelivery;
  inviteCardPendingConsent?: boolean;
  matchedIndustry?: string;
  fallbackUsed?: boolean;
  selectionReason?: GroupInviteSelection;
  citySnapshot?: GroupInviteCitySnapshot;
  rejectionReason?: string;
  totalRejected?: number;
}

interface InviteApiResult {
  accepted: boolean;
  code: number | null;
  error?: string;
  action?: ActionExecution<InviteApiResult>;
  unresolved?: boolean;
}

interface CompatibilityRetryOutcome {
  inviteResult: InviteApiResult;
  addBotResult: InviteApiResult;
  retryAttempts?: number;
}

@Injectable()
export class GroupInviteService implements OnModuleInit {
  private readonly logger = new Logger(GroupInviteService.name);

  private readonly memberLimit: number;
  private readonly enterpriseToken: string | null;

  constructor(
    private readonly groupResolver: GroupResolverService,
    private readonly groupMembership: GroupMembershipService,
    private readonly roomService: GroupInvitationChannel,
    private readonly memoryService: MemoryService,
    private readonly opsEventsRecorder: OpsEventsRecorderService,
    private readonly opsNotifier: OpsNotifierService,
    configService: ConfigService,
    private readonly actions: ActionExecutorService,
    private readonly recoveryRegistry: ActionRecoveryRegistry,
    private readonly permits: ActionPermitService,
    private readonly tenants: BusinessTenantResolver,
  ) {
    this.memberLimit = Number.parseInt(configService.get('GROUP_MEMBER_LIMIT', '200'), 10);
    this.enterpriseToken = configService.get<string>('STRIDE_ENTERPRISE_TOKEN')?.trim() || null;
  }

  onModuleInit(): void {
    this.recoveryRegistry.register(ACTION_KIND.WECOM_GROUP_ADD_MEMBER, {
      reconcile: async () => ({
        status: ACTION_STATE.UNKNOWN,
        evidence: {
          kind: ACTION_EVIDENCE_KIND.INDETERMINATE,
          requestTerminated: false,
          detail: 'membership_is_not_request_completion_evidence',
        },
      }),
      sync: async ({ intent, result }, context) => {
        // Helper-bot invitations have no candidate session to repair.
        if (!intent.recovery?.candidate) return;
        const [tenantId] = await this.tenants.resolve([
          { botId: intent.accountId, at: Date.parse(intent.occurredAt) },
        ]);
        if (!tenantId) throw new Error('邀请发生时的组织待核实');
        await runForTenant(tenantId, () =>
          this.syncInviteAction(intent, result as InviteApiResult, context),
        );
      },
    });
  }

  async preflightExistingMembership(input: GroupInviteInput): Promise<GroupInviteResult | null> {
    try {
      const cachedGroups = await this.groupResolver.resolveGroups('兼职群');
      const normalizedRequestedCity = normalizeCity(input.city);
      const requestedCityRooms = cachedGroups.filter(
        (group) => normalizeCity(group.city) === normalizedRequestedCity && Boolean(group.imRoomId),
      );
      if (requestedCityRooms.length === 0) return null;

      const roomsUserIn = await this.groupMembership.listUserRooms(
        input.contactWxid,
        requestedCityRooms.map((group) => group.imRoomId),
      );
      const existingGroup =
        roomsUserIn.length > 0
          ? requestedCityRooms.find((group) => group.imRoomId === roomsUserIn[0])
          : undefined;
      return existingGroup
        ? await this.respondAlreadyInGroup(input, existingGroup.groupName, '前置已在群闸门')
        : null;
    } catch (error: unknown) {
      this.logger.warn(`前置已在群闸门核验失败（降级回原流程）: ${toErrorMessage(error)}`);
      return null;
    }
  }

  async invite(input: GroupInviteInput): Promise<GroupInviteResult> {
    try {
      if (!this.enterpriseToken) {
        this.logger.error(`STRIDE_ENTERPRISE_TOKEN 未配置，无法拉人进群 (user=${input.userId})`);
        return { success: false, reason: GROUP_INVITE_FAILURE_REASON.ENTERPRISE_TOKEN_MISSING };
      }
      if (!input.botImId || !input.botUserId) {
        this.logger.warn(`缺少 bot 身份信息，无法拉群 (user=${input.userId})`);
        return { success: false, reason: GROUP_INVITE_FAILURE_REASON.MISSING_BOT_IDENTITY };
      }

      const { groups: allGroups, error: directoryError } =
        await this.groupResolver.readGroupDirectory('兼职群', { forceRefresh: true });
      const normalizedTargetCity = normalizeCity(input.city);
      const cityGroups = allGroups.filter(
        (group) => normalizeCity(group.city) === normalizedTargetCity,
      );
      if (!cityGroups.length && directoryError) throw directoryError;
      if (allGroups.length === 0) {
        this.logger.warn(`无兼职群数据 (user=${input.userId})`);
        return { success: false, reason: GROUP_INVITE_FAILURE_REASON.NO_GROUP_AVAILABLE };
      }

      if (cityGroups.length === 0) {
        this.logger.log(`城市无匹配，静默跳过: ${input.city} (user=${input.userId})`);
        return { success: false, reason: GROUP_INVITE_FAILURE_REASON.NO_GROUP_IN_CITY };
      }

      const existingGroup = await this.findExistingGroup(input.contactWxid, cityGroups);
      if (existingGroup) {
        return this.respondAlreadyInGroup(input, existingGroup.groupName, '实时预检命中');
      }

      const groupsWithFreshCounts = await refreshMemberCountsFromEnterpriseList({
        groups: cityGroups,
        roomService: this.roomService,
        enterpriseToken: this.enterpriseToken,
      });
      const citySnapshot = directoryError
        ? undefined
        : this.buildCitySnapshot(input.city, groupsWithFreshCounts);
      const { candidates: matchedGroups, fallbackUsed } = this.resolveCandidates(
        groupsWithFreshCounts,
        input.industry,
      );
      const candidates = matchedGroups.filter((group) => Boolean(group.imRoomId));
      const availableCandidates = this.pickAvailableGroups(candidates);
      if (!availableCandidates.length && directoryError) throw directoryError;
      if (candidates.length === 0) {
        return {
          success: false,
          reason: GROUP_INVITE_FAILURE_REASON.NO_GROUP_AVAILABLE,
          citySnapshot,
        };
      }

      if (availableCandidates.length === 0) {
        this.logger.warn(
          `群已满: ${input.city}/${input.industry ?? '全行业'} (user=${input.userId})`,
        );
        this.sendGroupFullAlert(input, candidates);
        return { success: false, reason: GROUP_INVITE_FAILURE_REASON.GROUP_FULL, citySnapshot };
      }

      const selectionReason =
        candidates.length === 1
          ? GROUP_INVITE_SELECTION.ONLY_OPTION
          : GROUP_INVITE_SELECTION.LOWEST_MEMBER_COUNT;
      const fullGroupsDuringInvite = new Map<string, GroupContext>();
      const rejectedGroupsDuringInvite: Array<{
        group: GroupContext;
        error?: string;
        code: number | null;
      }> = [];

      for (const [index, targetGroup] of availableCandidates.entries()) {
        const nextGroup =
          index + 1 < availableCandidates.length ? '改试下一候选群' : '候选群已试完';
        let inviteApiResult = await this.invokeAddMember({
          input,
          targetGroup,
          token: this.enterpriseToken,
          imBotId: input.botImId,
          botUserId: input.botUserId,
          contactWxid: input.contactWxid,
          roomWxid: targetGroup.imRoomId,
        });
        if (inviteApiResult.unresolved) {
          recordToolDecision(targetGroup.groupName, '企微结果待核实，停止尝试其他群');
          return {
            success: false,
            reason: GROUP_INVITE_FAILURE_REASON.RESULT_UNKNOWN,
            groupName: targetGroup.groupName,
            ...this.actionReceipt(inviteApiResult.action),
          };
        }
        const initialInviteApiResult = inviteApiResult;
        const compatibilityRetryOutcome = await this.maybeAddChatBotToGroupAndRetryInvite({
          input,
          token: this.enterpriseToken,
          initialResult: inviteApiResult,
          targetGroup,
          chatBotImId: input.botImId,
          chatBotUserId: input.botUserId,
          contactWxid: input.contactWxid,
        });
        if (compatibilityRetryOutcome) {
          inviteApiResult = compatibilityRetryOutcome.inviteResult;
        }

        if (inviteApiResult.unresolved) {
          recordToolDecision(targetGroup.groupName, '补偿操作的结果待核实，停止尝试其他群');
          return {
            success: false,
            reason: GROUP_INVITE_FAILURE_REASON.RESULT_UNKNOWN,
            groupName: targetGroup.groupName,
            ...this.actionReceipt(inviteApiResult.action),
          };
        }
        const inviteCardSentPendingConsent =
          !inviteApiResult.accepted && this.isInviteCardSentPendingConsent(inviteApiResult);
        if (!inviteApiResult.accepted && !inviteCardSentPendingConsent) {
          if (inviteApiResult.code === -9) {
            return this.respondAlreadyInGroup(
              input,
              targetGroup.groupName,
              '接口返回已在群',
              inviteApiResult.action,
            );
          }
          if (inviteApiResult.code === -10) {
            recordToolDecision(targetGroup.groupName, `企微返回群已满（-10），${nextGroup}`);
            this.logger.warn(
              `接口返回群已满，尝试下一个候选群: ${targetGroup.groupName} (user=${input.userId})`,
            );
            fullGroupsDuringInvite.set(targetGroup.imRoomId, {
              ...targetGroup,
              memberCount: Math.max(targetGroup.memberCount ?? 0, this.memberLimit),
            });
            continue;
          }

          this.logger.warn(
            `企业级拉群接口拒绝，尝试下一个候选群: ${targetGroup.groupName} (user=${input.userId}, error=${inviteApiResult.error})`,
          );
          const reason = this.isRoomNotFoundError(inviteApiResult)
            ? '企微未找到群'
            : '本次操作未获受理';
          const code = inviteApiResult.code == null ? '' : `（${inviteApiResult.code}）`;
          recordToolDecision(targetGroup.groupName, `${reason}${code}，${nextGroup}`);
          rejectedGroupsDuringInvite.push({
            group: targetGroup,
            error: this.formatInviteRejectionError(
              inviteApiResult,
              compatibilityRetryOutcome,
              initialInviteApiResult,
            ),
            code: inviteApiResult.code,
          });
          continue;
        }

        const isDirectAdd = !inviteCardSentPendingConsent && (targetGroup.memberCount ?? 0) < 40;
        this.logger.log(
          `拉群成功: ${targetGroup.groupName} (user=${input.userId}, city=${input.city}, industry=${input.industry ?? '-'}, matched=${targetGroup.industry ?? '-'}, fallback=${fallbackUsed}, pendingConsent=${inviteCardSentPendingConsent})`,
        );
        if (!inviteApiResult.action) {
          await this.memoryService
            .saveInvitedGroup(input.corpId, input.userId, input.sessionId, {
              groupName: targetGroup.groupName,
              city: input.city,
              industry: input.industry,
              invitedAt: new Date().toISOString(),
            })
            .catch((error: unknown) => {
              this.logger.warn(`写入 invitedGroups 失败（不重发邀请）: ${toErrorMessage(error)}`);
            });
        }
        this.recordGroupInvited(input, targetGroup.groupName);
        return {
          success: true,
          ...this.actionReceipt(inviteApiResult.action),
          groupName: targetGroup.groupName,
          inviteDelivery: isDirectAdd
            ? GROUP_INVITE_DELIVERY.DIRECT_ADD
            : GROUP_INVITE_DELIVERY.INVITE_CARD,
          inviteCardPendingConsent: inviteCardSentPendingConsent,
          matchedIndustry: targetGroup.industry,
          fallbackUsed,
          selectionReason,
          citySnapshot,
        };
      }

      const allRejectionsNotFriend =
        rejectedGroupsDuringInvite.length > 0 &&
        fullGroupsDuringInvite.size === 0 &&
        rejectedGroupsDuringInvite.every((entry) => entry.code === -8);
      if (allRejectionsNotFriend) {
        this.logger.log(
          `候选人非接客 bot 外部联系人(拉黑/删好友)，静默收口不告警: ${input.city}/${input.industry ?? '全行业'} (user=${input.userId}, groups=${rejectedGroupsDuringInvite.length})`,
        );
        return { success: false, reason: GROUP_INVITE_FAILURE_REASON.CANDIDATE_NOT_FRIEND };
      }

      if (rejectedGroupsDuringInvite.length > 0) {
        this.logger.warn(
          `所有候选群均被拒绝: ${input.city}/${input.industry ?? '全行业'} (user=${input.userId}, rejected=${rejectedGroupsDuringInvite.length}, full=${fullGroupsDuringInvite.size})`,
        );
        this.sendInviteRejectedAlert(input, rejectedGroupsDuringInvite);
        return {
          success: false,
          reason: GROUP_INVITE_FAILURE_REASON.API_REJECTED,
          groupName: rejectedGroupsDuringInvite[0].group.groupName,
          citySnapshot,
          rejectionReason: rejectedGroupsDuringInvite[0].error,
          totalRejected: rejectedGroupsDuringInvite.length,
        };
      }

      if (directoryError) throw directoryError;
      this.logger.warn(
        `所有候选群均已满: ${input.city}/${input.industry ?? '全行业'} (user=${input.userId})`,
      );
      const withReportedCount = (group: GroupContext) =>
        fullGroupsDuringInvite.get(group.imRoomId) ?? group;
      const alertGroups = candidates.map(withReportedCount);
      this.sendGroupFullAlert(input, alertGroups);
      return {
        success: false,
        reason: GROUP_INVITE_FAILURE_REASON.GROUP_FULL,
        groupName: alertGroups.length === 1 ? alertGroups[0]?.groupName : undefined,
        citySnapshot: this.buildCitySnapshot(
          input.city,
          groupsWithFreshCounts.map(withReportedCount),
        ),
      };
    } catch (error: unknown) {
      const message = toErrorMessage(error);
      this.logger.error(`拉群失败: ${message} (user=${input.userId})`);
      return {
        success: false,
        reason: GROUP_INVITE_FAILURE_REASON.API_FAILED,
        rejectionReason: message,
      };
    }
  }

  private async findExistingGroup(
    contactWxid: string,
    cityGroups: GroupContext[],
  ): Promise<GroupContext | undefined> {
    const cityRoomIds = cityGroups.map((group) => group.imRoomId).filter(Boolean);
    const roomsUserIn = await this.groupMembership.listUserRooms(contactWxid, cityRoomIds);
    return roomsUserIn.length > 0
      ? cityGroups.find((group) => group.imRoomId === roomsUserIn[0])
      : undefined;
  }

  private async respondAlreadyInGroup(
    input: GroupInviteInput,
    groupName: string,
    via: string,
    action?: ActionExecution<InviteApiResult>,
  ): Promise<GroupInviteResult> {
    if (!action)
      await this.memoryService
        .saveInvitedGroup(input.corpId, input.userId, input.sessionId, {
          groupName,
          city: input.city,
          industry: input.industry,
          invitedAt: new Date().toISOString(),
        })
        .catch((error: unknown) => {
          this.logger.warn(`写入 invitedGroups 失败（忽略）: ${toErrorMessage(error)}`);
        });
    this.logger.log(`${via}：候选人已在群 ${groupName}，跳过拉群 (user=${input.userId})`);
    // Existing membership is an observed goal, not a newly completed invitation.
    return {
      success: true,
      alreadyInGroup: true,
      groupName,
      ...this.actionReceipt(action),
    };
  }

  private actionReceipt(action?: ActionExecution<InviteApiResult>) {
    return action
      ? {
          actionStatus: action.status,
          actionId: action.actionId,
          requestId: action.requestId,
          localSync: action.localSync,
          actionDispatched: action.dispatched,
          actionReason: action.reason,
        }
      : {};
  }

  private recordGroupInvited(input: GroupInviteInput, groupName: string): void {
    void this.opsEventsRecorder.recordEvent({
      corpId: input.corpId,
      eventName: 'group.invited',
      idempotencyKey: `${input.sessionId}:group:${groupName}:${input.turnKey}`,
      botImId: input.botImId,
      managerName: input.botUserId,
      sourceChannel: ACTION_STATE.UNKNOWN,
      userId: input.userId,
      chatId: input.sessionId,
      payload: { group_name: groupName, city: input.city },
    });
  }

  private resolveCandidates(
    cityGroups: GroupContext[],
    industry?: string,
  ): { candidates: GroupContext[]; fallbackUsed: boolean } {
    if (!industry) return { candidates: cityGroups, fallbackUsed: false };
    const industryGroups = cityGroups.filter((group) => group.industry === industry);
    return industryGroups.length > 0
      ? { candidates: industryGroups, fallbackUsed: false }
      : { candidates: cityGroups, fallbackUsed: true };
  }

  private pickAvailableGroups(candidates: GroupContext[]): GroupContext[] {
    return [...candidates]
      .sort((left, right) => {
        const leftCount = left.memberCount ?? Number.POSITIVE_INFINITY;
        const rightCount = right.memberCount ?? Number.POSITIVE_INFINITY;
        return leftCount - rightCount;
      })
      .filter((group) => hasGroupCapacity(group, this.memberLimit));
  }

  private buildCitySnapshot(city: string, cityGroups: GroupContext[]): GroupInviteCitySnapshot {
    return {
      totalGroups: cityGroups.length,
      memberLimit: this.memberLimit,
      byIndustry: summarizeCityGroupInventory(city, cityGroups, this.memberLimit).industries,
    };
  }

  private sendGroupFullAlert(input: GroupInviteInput, groups: GroupContext[]): void {
    void this.opsNotifier
      .sendGroupFullAlert({
        city: input.city,
        industry: input.industry,
        memberLimit: this.memberLimit,
        groups: groups.map((group) => ({
          name: group.groupName,
          memberCount: group.memberCount,
        })),
      })
      .catch((error: unknown) => {
        this.logger.error(`飞书告警发送失败: ${toErrorMessage(error)}`);
      });
  }

  private sendInviteRejectedAlert(
    input: GroupInviteInput,
    rejectedGroups: Array<{ group: GroupContext; error?: string }>,
  ): void {
    void this.opsNotifier
      .sendInviteRejectedAlert({
        city: input.city,
        industry: input.industry,
        chatBotImId: input.botImId,
        chatBotUserId: input.botUserId,
        scope: {
          corpId: input.corpId,
          userId: input.userId,
          contactName: input.contactName,
          chatId: input.chatId ?? input.sessionId,
          sessionId: input.sessionId,
          messageId: input.messageId,
        },
        rejectedGroups: rejectedGroups.map((entry) => ({
          name: entry.group.groupName,
          imRoomId: entry.group.imRoomId,
          ownerBotImId: entry.group.imBotId,
          ownerBotUserId: entry.group.botUserId,
          error: entry.error,
        })),
      })
      .catch((error: unknown) => {
        this.logger.error(`飞书告警发送失败: ${toErrorMessage(error)}`);
      });
  }

  private async invokeAddMember(params: {
    token: string;
    imBotId: string;
    botUserId: string;
    contactWxid: string;
    roomWxid: string;
    input: GroupInviteInput;
    targetGroup: GroupContext;
    intentStep?: string;
  }): Promise<InviteApiResult> {
    const { input, targetGroup, intentStep, ...external } = params;
    if (input.action === PERMITTED_ACTION.PROACTIVE) {
      if (
        !(
          await this.permits.evaluate({
            chatId: input.chatId ?? input.sessionId,
            action: PERMITTED_ACTION.PROACTIVE,
            botImId: external.imBotId,
            candidateIds: [input.userId, input.contactWxid],
          })
        ).allowed
      )
        return {
          accepted: false,
          code: null,
          unresolved: true,
          error: 'proactive_permission_denied',
        };
      try {
        const result = this.parseInviteApiResult(
          await this.roomService.addMemberEnterprise(external),
        );
        const known =
          result.code === 0 ||
          result.code === -9 ||
          this.isInviteCardSentPendingConsent(result) ||
          (result.code != null && [-8, -10, 400400].includes(result.code));
        return { ...result, ...(!known ? { unresolved: true } : {}) };
      } catch (error) {
        // An ambiguous invitation must not fall through to another group or retry.
        return { accepted: false, code: null, unresolved: true, error: toErrorMessage(error) };
      }
    }
    const logicalTurnId = input.logicalTurnId ?? input.turnKey;
    const intent: ActionIntent = {
      corpId: input.corpId,
      accountId: external.imBotId,
      chatId: input.chatId ?? input.sessionId,
      logicalTurnId,
      intentId: `${logicalTurnId}:${intentStep ?? 'initial'}`,
      kind: ACTION_KIND.WECOM_GROUP_ADD_MEMBER,
      target: `group:${external.roomWxid}:member:${external.contactWxid}`,
      parameters: {
        imBotId: external.imBotId,
        botUserId: external.botUserId,
        contactWxid: external.contactWxid,
        roomWxid: external.roomWxid,
      },
      occurredAt: input.inputOccurredAt ?? new Date().toISOString(),
      identityReliable: Boolean(input.logicalTurnId && input.inputOccurredAt),
      recovery: {
        userId: input.userId,
        sessionId: input.sessionId,
        groupName: targetGroup.groupName,
        city: input.city,
        industry: input.industry ?? null,
        candidate: external.contactWxid === input.contactWxid,
      },
    };
    const action = await this.actions.execute<InviteApiResult>(intent, {
      authorize: async () => {
        if (input.authorize && !(await input.authorize())) return false;
        return (
          await this.permits.evaluate({
            chatId: input.chatId ?? input.sessionId,
            action: PERMITTED_ACTION.TOOL,
            botImId: external.imBotId,
            candidateIds: [input.userId, input.contactWxid],
          })
        ).allowed;
      },
      dispatch: async () => {
        const result = this.parseInviteApiResult(
          await this.roomService.addMemberEnterprise(external),
        );
        if (result.code === 0 || this.isInviteCardSentPendingConsent(result) || result.code === -9)
          return {
            status: ACTION_STATE.SUCCEEDED,
            result,
            evidence: {
              kind:
                result.code === -9
                  ? ACTION_EVIDENCE_KIND.ALREADY_SATISFIED
                  : ACTION_EVIDENCE_KIND.ACCEPTED,
              requestTerminated: true,
              goalSatisfied: result.code === -9,
              detail:
                result.code === -9
                  ? 'already_in_group'
                  : 'invitation_accepted_membership_not_verified',
            },
          };
        if (result.code != null && [-8, -10, 400400].includes(result.code))
          return {
            status: ACTION_STATE.FAILED,
            result,
            retryable: false,
            evidence: { kind: ACTION_EVIDENCE_KIND.DEFINITIVE_NO_EFFECT, requestTerminated: true },
          };
        return {
          status: ACTION_STATE.UNKNOWN,
          result,
          evidence: { kind: ACTION_EVIDENCE_KIND.INDETERMINATE, requestTerminated: false },
        };
      },
      sync: (result) => this.syncInviteAction(intent, result),
    });
    if (
      (action.status !== ACTION_STATE.SUCCEEDED && action.status !== ACTION_STATE.FAILED) ||
      !action.result
    )
      return { accepted: false, code: null, unresolved: true, action };
    return { ...action.result, action };
  }

  private async syncInviteAction(
    intent: ActionIntent,
    result: InviteApiResult,
    context?: ActionSyncContext,
  ): Promise<void> {
    const data = intent.recovery;
    if (
      !data?.candidate ||
      !(result.code === 0 || result.code === -9 || this.isInviteCardSentPendingConsent(result))
    )
      return;
    if (
      typeof data.userId !== 'string' ||
      typeof data.sessionId !== 'string' ||
      typeof data.groupName !== 'string' ||
      typeof data.city !== 'string'
    )
      throw new Error('Invite repair data unavailable');
    await context?.assertOwned();
    await this.memoryService.saveInvitedGroup(
      intent.corpId,
      data.userId,
      data.sessionId,
      {
        groupName: data.groupName,
        city: data.city,
        ...(typeof data.industry === 'string' ? { industry: data.industry } : {}),
        invitedAt: intent.occurredAt,
      },
      ...(context ? ([{ requireExisting: true }] as const) : ([] as const)),
    );
  }

  private async maybeAddChatBotToGroupAndRetryInvite(params: {
    input: GroupInviteInput;
    token: string;
    initialResult: InviteApiResult;
    targetGroup: GroupContext;
    chatBotImId: string;
    chatBotUserId: string;
    contactWxid: string;
  }): Promise<CompatibilityRetryOutcome | null> {
    if (
      !this.shouldAddChatBotToGroup(params.initialResult, params.targetGroup, params.chatBotImId)
    ) {
      return null;
    }
    const ownerBotUserId = params.targetGroup.botUserId?.trim();
    if (!ownerBotUserId) return null;

    recordToolDecision(params.targetGroup.groupName, '接客机器人未找到该群，尝试先将机器人加入群');
    try {
      const addBotResult = await this.invokeAddMember({
        input: params.input,
        targetGroup: params.targetGroup,
        intentStep: 'add_chat_bot',
        token: params.token,
        imBotId: params.targetGroup.imBotId,
        botUserId: ownerBotUserId,
        contactWxid: params.chatBotImId,
        roomWxid: params.targetGroup.imRoomId,
      });
      if (addBotResult.unresolved) return { inviteResult: addBotResult, addBotResult };
      if (!addBotResult.accepted && addBotResult.code !== -9) {
        this.logger.warn(
          `接客 bot 入群补偿失败: ${params.targetGroup.groupName} ` +
            `(chatBot=${params.chatBotImId}, ownerBot=${params.targetGroup.imBotId}, error=${addBotResult.error})`,
        );
        return { inviteResult: addBotResult, addBotResult };
      }

      this.logger.log(
        `接客 bot ${addBotResult.code === -9 ? '已在目标群' : '入群补偿成功'}，继续重试拉候选人: ${params.targetGroup.groupName} ` +
          `(chatBot=${params.chatBotImId}, ownerBot=${params.targetGroup.imBotId})`,
      );

      const syncChatBotRooms = async (): Promise<void> => {
        try {
          await this.roomService.syncRoom(params.token, params.chatBotImId);
        } catch (error: unknown) {
          this.logger.warn(`syncRoom 失败（忽略，继续重试拉人）: ${toErrorMessage(error)}`);
        }
      };
      let compatibilityAttempt = 0;
      const retryInviteCandidate = (): Promise<InviteApiResult> =>
        this.invokeAddMember({
          input: params.input,
          targetGroup: params.targetGroup,
          intentStep: `after_bot_join:${compatibilityAttempt++}`,
          token: params.token,
          imBotId: params.chatBotImId,
          botUserId: params.chatBotUserId,
          contactWxid: params.contactWxid,
          roomWxid: params.targetGroup.imRoomId,
        });

      await syncChatBotRooms();
      recordToolDecision(
        params.targetGroup.groupName,
        addBotResult.code === -9
          ? '企微返回机器人已在群，重新发起候选人邀请'
          : '企微已受理机器人入群，重新发起候选人邀请',
      );
      let retryInviteResult = await retryInviteCandidate();
      let retryAttempts = 1;
      for (const delayMs of COMPAT_RETRY_DELAYS_MS) {
        if (
          retryInviteResult.unresolved ||
          retryInviteResult.accepted ||
          !this.isRoomNotFoundError(retryInviteResult)
        )
          break;
        this.logger.log(
          `接客 bot 入群可能尚未生效，${delayMs}ms 后重试拉候选人: ${params.targetGroup.groupName} ` +
            `(chatBot=${params.chatBotImId}, attempt=${retryAttempts})`,
        );
        await sleep(delayMs);
        await syncChatBotRooms();
        recordToolDecision(
          params.targetGroup.groupName,
          `企微仍未找到群，等待 ${delayMs / 1000} 秒后再次邀请`,
        );
        retryInviteResult = await retryInviteCandidate();
        retryAttempts++;
      }
      if (!retryInviteResult.accepted) {
        this.logger.warn(
          `接客 bot 入群后重试拉候选人仍被拒绝: ${params.targetGroup.groupName} ` +
            `(chatBot=${params.chatBotImId}, attempts=${retryAttempts}, error=${retryInviteResult.error})`,
        );
      }
      return { inviteResult: retryInviteResult, addBotResult, retryAttempts };
    } catch (error: unknown) {
      const message = toErrorMessage(error);
      this.logger.warn(
        `接客 bot 入群补偿异常: ${params.targetGroup.groupName} ` +
          `(chatBot=${params.chatBotImId}, ownerBot=${params.targetGroup.imBotId}, error=${message})`,
      );
      const rejected = {
        accepted: false,
        code: null,
        error: `add chat bot to group exception: ${message}`,
      };
      return { inviteResult: rejected, addBotResult: rejected };
    }
  }

  private parseInviteApiResult(result: unknown): InviteApiResult {
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return { accepted: true, code: null };
    }
    const record = result as Record<string, unknown>;
    const errcode = typeof record.errcode === 'number' ? record.errcode : null;
    if (errcode != null) {
      if (errcode === 0) return { accepted: true, code: 0 };
      const message =
        typeof record.errmsg === 'string' && record.errmsg.trim()
          ? record.errmsg.trim()
          : 'unknown error';
      return { accepted: false, code: errcode, error: `errcode=${errcode}, errmsg=${message}` };
    }
    const code = typeof record.code === 'number' ? record.code : null;
    if (code != null) {
      if (code === 0) return { accepted: true, code: 0 };
      const message =
        typeof record.message === 'string' && record.message.trim()
          ? record.message.trim()
          : 'unknown error';
      return { accepted: false, code, error: `code=${code}, message=${message}` };
    }
    if (record.success === false) {
      const message =
        typeof record.message === 'string' && record.message.trim()
          ? record.message.trim()
          : 'unknown error';
      return { accepted: false, code: null, error: `success=false, message=${message}` };
    }
    return { accepted: true, code: null };
  }

  private isRoomNotFoundError(result: InviteApiResult): boolean {
    return result.code === 400400 || /room not found/i.test(result.error ?? '');
  }

  private isInviteCardSentPendingConsent(result: InviteApiResult): boolean {
    return result.code === -12 || /已发送入群邀请/.test(result.error ?? '');
  }

  private shouldAddChatBotToGroup(
    result: InviteApiResult,
    targetGroup: GroupContext,
    chatBotImId: string,
  ): boolean {
    if (result.accepted) return false;
    const ownerBotImId = targetGroup.imBotId?.trim();
    return Boolean(
      ownerBotImId && ownerBotImId !== chatBotImId && this.isRoomNotFoundError(result),
    );
  }

  private formatInviteRejectionError(
    result: InviteApiResult,
    compatibilityRetryOutcome: CompatibilityRetryOutcome | null,
    initialResult: InviteApiResult,
  ): string | undefined {
    if (!compatibilityRetryOutcome) return result.error;
    const addBotError = compatibilityRetryOutcome.addBotResult.error;
    const retryInviteError = compatibilityRetryOutcome.inviteResult.error;
    if (
      compatibilityRetryOutcome.addBotResult.accepted ||
      compatibilityRetryOutcome.addBotResult.code === -9
    ) {
      const attempts = compatibilityRetryOutcome.retryAttempts ?? 1;
      return `candidate retry after adding chat bot rejected (${attempts} attempts with backoff): ${
        retryInviteError ?? 'unknown error'
      }; initial chat bot error: ${initialResult.error ?? 'unknown error'}`;
    }
    return `add chat bot to group rejected: ${
      addBotError ?? 'unknown error'
    }; initial chat bot error: ${initialResult.error ?? 'unknown error'}`;
  }
}
