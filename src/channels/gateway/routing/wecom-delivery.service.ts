import { Injectable } from '@nestjs/common';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { actionDigest } from '@biz/action-execution/action-identity';
import { SupabaseService } from '@infra/supabase/supabase.service';
import { businessTenant } from '@infra/supabase/business-tenant';
import { STRIDE_PRIMARY_CONNECTION } from '@/types/hosting-route';
import { deliveryFor, WECOM_CHANNEL } from '@/types/wecom-channel';
import type { TextCommand } from '../contracts/channel-adapter';
import { StrideOwnership } from '../contracts/channel-capabilities';
import { ReplySendError } from '../delivery/reply-send-error';

@Injectable()
export class WecomDelivery {
  constructor(
    private readonly directory: WecomDirectoryService,
    private readonly db: SupabaseService,
    private readonly stride: StrideOwnership,
  ) {}
  async choose(source: string, command: TextCommand) {
    try {
      const d = await this.directory.read();
      const { imBotId, attempt } = command;
      const tenant = businessTenant();
      const proactive =
        !attempt && !command.acceptedScope && command.strideTarget?.revision !== undefined;
      const decision = deliveryFor(d, imBotId, tenant, proactive);
      if (!decision) throw new Error();
      if (
        command.acceptedScope &&
        (command.acceptedScope.tenantId !== tenant ||
          command.acceptedScope.revision !== (decision?.revision ?? 0) ||
          command.acceptedScope.corpRevision !== (decision?.corpRevision ?? 0))
      )
        throw new Error();
      if (
        command.strideTarget?.revision !== undefined &&
        command.strideTarget.revision !== (decision?.revision ?? 0)
      )
        throw new Error();
      if (source !== decision.connectionId) throw new Error();
      if (!tenant || (attempt && attempt.turn.recovery.tenantId !== tenant)) throw new Error();
      // 已迁入账号不能依赖缓存名册的任意别名匹配。目录返回期间管理员可能已停托，
      // 所以核实真实员工后还要复读当前绑定，再比对冻结动作。
      if (decision?.channel === WECOM_CHANNEL.STRIDE) {
        const account = d.accounts.find((a) => a.imBotId === imBotId);
        if (
          source !== STRIDE_PRIMARY_CONNECTION ||
          !account ||
          (command.strideTarget &&
            command.strideTarget.imBotId !== (account.strideBotId ?? imBotId)) ||
          !(await this.stride.verifyOwnership(
            account.strideBotId ?? imBotId,
            decision.corpId,
            account.groupId,
            decision.employeeUserId,
          ))
        )
          throw new Error();
        const latest = await this.directory.read();
        const active = latest.accounts.find((a) => a.imBotId === imBotId);
        if (!active || (active.strideBotId ?? imBotId) !== (account.strideBotId ?? imBotId))
          throw new Error();
        const current = deliveryFor(latest, imBotId, tenant, proactive);
        if (!current || actionDigest(current) !== actionDigest(decision)) throw new Error();
      }
      if (!attempt) {
        if (decision?.channel === WECOM_CHANNEL.PEASHOT || source !== STRIDE_PRIMARY_CONNECTION)
          throw new Error();
        return decision;
      }
      const { turn, actionId, dispatchAttemptId, dispatchUntil } = attempt;
      const { data, error } = await this.db
        .getSupabaseClient()
        .from('agent_action_records')
        .select('wecom_route,wecom_permit,wecom_receipt_id,wecom_desktop_evidence')
        .eq('corp_id', turn.corpId)
        .eq('account_id', imBotId)
        .eq('chat_id', command.chatId)
        .eq('logical_turn_id', turn.logicalTurnId)
        .eq('action_id', actionId)
        .eq('request_id', command.externalRequestId)
        .eq('dispatch_attempt_id', dispatchAttemptId)
        .eq('status', 'executing')
        .eq('mode', 'execute')
        .abortSignal(AbortSignal.timeout(3000))
        .single();
      if (error || !data || !(Date.parse(dispatchUntil) > Date.now())) throw new Error();
      if (data.wecom_permit || data.wecom_receipt_id || data.wecom_desktop_evidence) {
        throw new ReplySendError(true, false, 'desktop_already_attempted');
      }
      const locked = data.wecom_route;
      if (
        !locked ||
        actionDigest(locked) !== actionDigest(decision) ||
        turn.corpId !== decision.corpId
      )
        throw new Error();
      if (decision.channel === WECOM_CHANNEL.STRIDE && !(await attempt.recheck()))
        throw new Error();
      if (Date.parse(dispatchUntil) <= Date.now()) throw new Error();
      return decision;
    } catch (error) {
      if (error instanceof ReplySendError) throw error;
      throw new ReplySendError(false, false, 'wecom_route_unverified');
    }
  }
}
