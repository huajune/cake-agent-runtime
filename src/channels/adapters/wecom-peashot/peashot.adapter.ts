import { Injectable } from '@nestjs/common';
import { WECOM_CHANNEL, type ChannelDecision } from '@/types/wecom-channel';
import type {
  ChannelAdapter,
  ReplyRoute,
  TextCommand,
} from '../../gateway/contracts/channel-adapter';
import { ReplySendError } from '../../gateway/delivery/reply-send-error';
import { DesktopHost } from './desktop-host.service';

@Injectable()
export class PeashotAdapter {
  constructor(private readonly host: DesktopHost) {}
  forConnection(connectionId: string, decision?: ChannelDecision): ChannelAdapter {
    return {
      connectionId,
      matchesRoute: ({ primary, message }: ReplyRoute) =>
        !!primary.imContactId &&
        !primary.imRoomId &&
        primary.connectionId === connectionId &&
        (!message || message.connectionId === connectionId),
      resolveCredentials: async ({ primary }) => ({ token: '', groupId: primary.groupId }),
      sendText: async (command) => this.send(decision, command),
    };
  }
  private async send(route: ChannelDecision, cmd: TextCommand) {
    if (
      !route ||
      route.channel !== WECOM_CHANNEL.PEASHOT ||
      !cmd.attempt ||
      cmd.imRoomId ||
      !cmd.imContactId ||
      route.corpId !== cmd.attempt.turn.corpId ||
      route.imBotId !== cmd.imBotId ||
      cmd.chatId !== cmd.attempt.turn.chatId
    )
      throw new ReplySendError(false, false, 'desktop_route_invalid');
    return this.host.send(route, { ...cmd, token: '' });
  }
}
