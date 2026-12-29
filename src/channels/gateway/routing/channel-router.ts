import { WECOM_API_TYPE } from '@/types/wecom-api.types';
import { WECOM_CHANNEL, type ChannelDecision } from '@/types/wecom-channel';
import type { WecomDelivery } from './wecom-delivery.service';
import { ReplyDeferredError } from '@biz/reply-execution/reply-execution.types';
import { ReplySendError } from '../delivery/reply-send-error';
import type { ChannelAdapter, ReplyRoute, TextCommand } from '../contracts/channel-adapter';

/** 连接由服务端指定。没有已注册的连接时，禁止尝试其他通道。 */
export class ChannelRouter {
  private readonly adapters = new Map<string, ChannelAdapter>();

  constructor(
    adapters: readonly ChannelAdapter[],
    private readonly legacyConnectionId: string,
    private readonly routing?: WecomDelivery,
    private readonly desktop?: (id: string, decision?: ChannelDecision) => ChannelAdapter,
  ) {
    for (const adapter of adapters) {
      if (!adapter.connectionId.trim() || this.adapters.has(adapter.connectionId))
        throw new Error('invalid_or_duplicate_channel_connection');
      this.adapters.set(adapter.connectionId, adapter);
    }
    if (!this.adapters.has(legacyConnectionId))
      throw new Error('missing_legacy_channel_connection');
  }

  // 旧队列、旧回合和未迁移的复聊入口没有连接字段。清空存量且所有写入方升级后删除默认值。
  private lookup(connectionId: string = this.legacyConnectionId) {
    return this.adapters.get(connectionId);
  }

  forRecovery(route: ReplyRoute): ChannelAdapter {
    const id = route.primary.connectionId;
    const adapter = this.lookup(id) ?? (id ? this.desktop?.(id) : undefined);
    if (
      !adapter ||
      (route.message &&
        (route.message.connectionId ?? this.legacyConnectionId) !== adapter.connectionId) ||
      !adapter.matchesRoute(route)
    ) {
      throw new ReplyDeferredError('recovery_route_identity_mismatch');
    }
    return adapter;
  }

  async sendText(connectionId: string | undefined, command: TextCommand): Promise<void> {
    const decision = await this.routing?.choose(connectionId ?? this.legacyConnectionId, command);
    const adapter =
      decision?.channel === WECOM_CHANNEL.PEASHOT
        ? this.desktop?.(decision.connectionId, decision)
        : this.lookup(decision?.connectionId ?? connectionId);
    if (!adapter) throw new ReplySendError(false, false, 'unknown_channel_connection');
    if (decision?.channel === WECOM_CHANNEL.PEASHOT) {
      const r = await adapter.sendText(command);
      if (
        !r ||
        r.outcome !== 'ui_observed' ||
        !r.permitId ||
        !r.sessionId ||
        r.imBotId !== decision.imBotId ||
        r.externalRequestId !== command.externalRequestId ||
        r.dispatchAttemptId !== command.attempt?.dispatchAttemptId
      )
        throw new ReplySendError(true, false, 'desktop_missing_authoritative_receipt');
      return;
    }
    const { attempt: _, strideTarget, acceptedScope, ...outbound } = command;
    if (strideTarget) {
      if (
        !strideTarget.imBotId ||
        (command._apiType === WECOM_API_TYPE.GROUP
          ? !strideTarget.chatId
          : !strideTarget.imContactId)
      )
        throw new ReplySendError(false, false, 'stride_address_unverified');
      outbound.imBotId = strideTarget.imBotId;
      outbound.imContactId = strideTarget.imContactId ?? '';
      outbound.chatId = strideTarget.chatId ?? '';
    } else if (decision || acceptedScope?.revision)
      throw new ReplySendError(false, false, 'missing_stride_address');

    await adapter.sendText(outbound);
  }
}
