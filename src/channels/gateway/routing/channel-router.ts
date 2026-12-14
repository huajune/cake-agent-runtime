import { ReplyDeferredError } from '@biz/reply-execution/reply-execution.types';
import { ReplySendError } from '../delivery/reply-send-error';
import type { ChannelAdapter, ReplyRoute, TextCommand } from '../contracts/channel-adapter';

/** 连接由服务端指定。没有已注册的连接时，禁止尝试其他通道。 */
export class ChannelRouter {
  private readonly adapters = new Map<string, ChannelAdapter>();

  constructor(
    adapters: readonly ChannelAdapter[],
    private readonly legacyConnectionId: string,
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
    const adapter = this.lookup(route.primary.connectionId);
    if (
      !adapter ||
      (route.message && this.lookup(route.message.connectionId) !== adapter) ||
      !adapter.matchesRoute(route)
    ) {
      throw new ReplyDeferredError('recovery_route_identity_mismatch');
    }
    return adapter;
  }

  async sendText(connectionId: string | undefined, command: TextCommand): Promise<void> {
    const adapter = this.lookup(connectionId);
    if (!adapter) throw new ReplySendError(false, false, 'unknown_channel_connection');
    await adapter.sendText(command);
  }
}
