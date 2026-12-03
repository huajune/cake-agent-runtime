import { resolveEffectiveOwnedBookings } from '@tools/shared/turn-job-context';
import { getAttestedCandidateCity, isConcreteCityScope } from '@resolution/geo';
import { toErrorMessage } from '@infra/utils/error.util';
import type { Logger } from '@nestjs/common';
import type { GroupInviteService } from '@biz/group-task/services/group-invite.service';
import type { SessionStateService } from '@memory/short-term/session-state.service';
import type { ToolBookingWorkOrderRef, ToolBuildContext } from '@shared-types/tool.types';
import { readSessionCityForInvite, runGroupInvitePipeline } from './group-invite-pipeline';
import type {
  ActionExecutionStatus,
  LocalSyncState,
} from '@shared-types/action-execution.contract';
import type { GroupInviteDelivery } from '@shared-types/group-invite.types';
import {
  GROUP_INVITE_DELIVERY,
  GROUP_INVITE_FAILURE_REASON,
} from '@shared-types/group-invite.types';

/**
 * 报名成功后的运行时拉群（PRD R3）。
 *
 * 首次报名成功是确定信息，拉群不再靠模型在同一轮想起来调 `invite_to_group`：
 * booking 工具在外部工单落地后直接走与 `invite_to_group` 相同的确定性流水线，
 * 把结果放进报名回执，模型只按结果说话。任何失败都不影响报名成功回执。
 */

export type PostBookingGroupInviteSkipReason =
  | 'service_unavailable'
  | 'group_chat'
  | 'additional_candidate'
  | 'not_first_booking'
  | 'city_unknown'
  | 'already_invited';

export interface PostBookingGroupInviteOutcome {
  /** 是否真的走到了拉群执行（闸门放行后）；false 时看 skippedReason。 */
  attempted: boolean;
  success: boolean;
  actionStatus?: ActionExecutionStatus;
  actionId?: string;
  requestId?: string;
  localSync?: LocalSyncState;
  actionDispatched?: boolean;
  actionReason?: string;
  city?: string;
  groupName?: string;
  delivery?: GroupInviteDelivery;
  alreadyInGroup?: boolean;
  simulated?: boolean;
  skippedReason?: PostBookingGroupInviteSkipReason;
  /** GroupInviteFailureReason | 城市 gate 拒绝原因 | 'exception'。 */
  failureReason?: string;
}

export interface PostBookingGroupInviteParams {
  context: ToolBuildContext;
  booking: Pick<ToolBookingWorkOrderRef, 'jobId'> &
    Partial<Pick<ToolBookingWorkOrderRef, 'workOrderId'>>;
  groupInviteService?: GroupInviteService;
  sessionService?: SessionStateService;
  logger: Logger;
  /** 代报同行人的报名：群邀请对象是当前联系人，不为他人的报名拉群。 */
  isAdditionalCandidate: boolean;
  /** 报名前候选人名下已有其他在途工单：不是本会话首次报名。 */
  hasOtherActiveBookings: boolean;
}

function skipped(
  reason: PostBookingGroupInviteSkipReason,
  extra: Partial<PostBookingGroupInviteOutcome> = {},
): PostBookingGroupInviteOutcome {
  return { attempted: false, success: false, skippedReason: reason, ...extra };
}

export async function runPostBookingGroupInvite(
  params: PostBookingGroupInviteParams,
): Promise<PostBookingGroupInviteOutcome> {
  const { context, groupInviteService, sessionService, logger } = params;
  const outcome = await evaluate(params);
  context.ledger.recordPostBookingGroupInvite(outcome);
  logger.log(
    `[booking] 报名后拉群结果: attempted=${outcome.attempted} success=${outcome.success}` +
      ` city=${outcome.city ?? '-'} group=${outcome.groupName ?? '-'}` +
      ` skipped=${outcome.skippedReason ?? '-'} failure=${outcome.failureReason ?? '-'}` +
      ` (user=${context.session.userId})`,
  );
  return outcome;

  async function evaluate(
    input: PostBookingGroupInviteParams,
  ): Promise<PostBookingGroupInviteOutcome> {
    if (!groupInviteService) return skipped('service_unavailable');
    if (context.session.imRoomId) return skipped('group_chat');
    if (input.isAdditionalCandidate) return skipped('additional_candidate');
    if (input.hasOtherActiveBookings) return skipped('not_first_booking');

    let city: string | null;
    let sessionCity: string | null;
    try {
      sessionCity = await readSessionCityForInvite(context, sessionService, logger);
      const { jobId, workOrderId } = input.booking;
      const confirmed = resolveEffectiveOwnedBookings(context).find((entry) =>
        workOrderId != null
          ? entry.workOrderId === workOrderId
          : entry.workOrderId == null && jobId != null && entry.jobId === jobId,
      );
      const storeCity = confirmed?.storeCity;
      city =
        (storeCity && isConcreteCityScope(storeCity) ? storeCity.trim() : null) ||
        getAttestedCandidateCity(context.ledger.geo.cityAttestation) ||
        sessionCity;
    } catch (error: unknown) {
      logger.warn(`[booking] 报名后拉群读取城市异常，按城市未知跳过: ${toErrorMessage(error)}`);
      return skipped('city_unknown');
    }
    if (!city) return skipped('city_unknown');

    try {
      const pipeline = await runGroupInvitePipeline({
        context,
        city,
        groupInviteService,
        sessionService,
        resolvedSessionCity: sessionCity,
        logger,
      });
      switch (pipeline.kind) {
        case 'already_invited':
          return skipped('already_invited', {
            city,
            groupName: pipeline.verdict.invitedGroupName,
          });
        case 'already_in_group':
          return {
            attempted: true,
            success: true,
            city,
            groupName: pipeline.result.groupName,
            alreadyInGroup: true,
          };
        case 'city_rejected':
          return { attempted: true, success: false, city, failureReason: pipeline.verdict.reason };
        case 'simulated':
          return {
            attempted: true,
            success: true,
            city,
            groupName: pipeline.groupName,
            delivery: GROUP_INVITE_DELIVERY.INVITE_CARD,
            simulated: true,
          };
        case 'invited': {
          const { result } = pipeline;
          if (!result.success) {
            return {
              attempted: true,
              success: false,
              city,
              groupName: result.groupName,
              failureReason: result.reason ?? GROUP_INVITE_FAILURE_REASON.API_FAILED,
              actionStatus: result.actionStatus,
              actionId: result.actionId,
              requestId: result.requestId,
              localSync: result.localSync,
              actionDispatched: result.actionDispatched,
              actionReason: result.actionReason,
            };
          }
          return {
            attempted: true,
            success: true,
            city,
            groupName: result.groupName,
            actionStatus: result.actionStatus,
            actionId: result.actionId,
            requestId: result.requestId,
            localSync: result.localSync,
            actionDispatched: result.actionDispatched,
            actionReason: result.actionReason,
            ...(result.alreadyInGroup
              ? { alreadyInGroup: true }
              : { delivery: result.inviteDelivery }),
          };
        }
      }
    } catch (error: unknown) {
      logger.error(
        `[booking] 报名后拉群异常（不影响报名回执）: ${toErrorMessage(error)} (user=${context.session.userId})`,
      );
      return { attempted: true, success: false, city, failureReason: 'exception' };
    }
  }
}

const GROUP_BOUNDARY_REMINDER =
  '这是兼职岗位信息群，不是面试群，不得把腾讯会议链接或面试通知关联到这个群；禁止输出、编造或粘贴任何群链接 / URL。';

const NO_TOOL_REMINDER = '拉群已由系统在本轮处理完毕，不要再调用 invite_to_group。';

/** 给模型的群动作说明：只按结果说话。 */
export function buildPostBookingGroupInviteGuide(outcome: PostBookingGroupInviteOutcome): string {
  if (outcome.failureReason === GROUP_INVITE_FAILURE_REASON.RESULT_UNKNOWN)
    return '报名已成功；群邀请结果尚待核实，已携带人工核实意图，不要另调 request_handoff，不得声称邀请失败或重新邀请。';
  if (outcome.success) {
    const groupName = outcome.groupName ?? '';
    if (outcome.alreadyInGroup) {
      return (
        `候选人已经在兼职岗位信息群「${groupName}」里（系统实时核验），本轮不要承诺拉群、不要说"已拉你进群"；` +
        `候选人主动问群时，告知已在该群并带实际群名。${GROUP_BOUNDARY_REMINDER}${NO_TOOL_REMINDER}`
      );
    }
    if (outcome.delivery === GROUP_INVITE_DELIVERY.DIRECT_ADD) {
      return (
        `系统已在报名成功后把候选人直接加入兼职岗位信息群「${groupName}」。告知报名成功后，顺带说明已加入该群并带实际群名，` +
        `说明群用于查看兼职岗位信息。${GROUP_BOUNDARY_REMINDER}${NO_TOOL_REMINDER}`
      );
    }
    return (
      `系统已在报名成功后向候选人发送兼职岗位信息群「${groupName}」的入群邀请卡片。告知报名成功后，顺带说明邀请已发送、点击卡片即可入群并带实际群名，` +
      `说明群用于查看兼职岗位信息。${GROUP_BOUNDARY_REMINDER}${NO_TOOL_REMINDER}`
    );
  }
  const reason = outcome.skippedReason ?? outcome.failureReason ?? 'unknown';
  return (
    `系统本轮未完成拉群（原因: ${reason}）。不要向候选人提及群相关内容，不要承诺拉群或说"已发邀请"，` +
    `报名成功回执照常告知。${NO_TOOL_REMINDER}`
  );
}

/** 写进 booking.succeeded 运营事件 payload 的结构化结果（周报「首次报名后同轮拉群率」口径来源）。 */
export function describePostBookingGroupInviteForEvent(
  outcome: PostBookingGroupInviteOutcome,
): Record<string, unknown> {
  const status =
    outcome.failureReason === GROUP_INVITE_FAILURE_REASON.RESULT_UNKNOWN
      ? 'unknown'
      : outcome.success
        ? outcome.alreadyInGroup
          ? 'already_in_group'
          : 'invited'
        : outcome.attempted
          ? `failed:${outcome.failureReason ?? 'unknown'}`
          : `skipped:${outcome.skippedReason ?? 'unknown'}`;
  return {
    outcome: status,
    attempted: outcome.attempted,
    success: outcome.success,
    city: outcome.city ?? null,
    group_name: outcome.groupName ?? null,
    delivery: outcome.delivery ?? null,
    simulated: outcome.simulated ?? false,
  };
}

/** 邀请未知独立于报名成功，先核实原请求；不要把岗位面试群的“补发”指令套在此状态上。 */
export function buildPostBookingUnknownInviteHandoff(
  context: ToolBuildContext,
  outcome: PostBookingGroupInviteOutcome,
  booking: PostBookingGroupInviteParams['booking'],
): Record<string, unknown> | undefined {
  if (outcome.failureReason !== GROUP_INVITE_FAILURE_REASON.RESULT_UNKNOWN) return undefined;
  return {
    kind: 'general_handoff',
    source: 'agent_tool',
    origin: 'agent_tool',
    reasonCode: 'group_invite_failed',
    alertLabel: '报名成功、群邀请结果待核实',
    reason: '报名已确认成功，群邀请请求结果未知，禁止未经核实再次邀请。',
    actionAdvice: '核实原邀请请求是否完成；保持报名成功，不重做报名或直接补发邀请。',
    workOrderId: booking.workOrderId ?? null,
    jobId: booking.jobId,
    botImId: context.session.botImId,
    recordHandoff: true,
  };
}
