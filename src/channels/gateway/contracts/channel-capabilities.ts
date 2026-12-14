import type { InboundMessage } from './inbound-message';

export abstract class ChannelBotDirectory {
  abstract resolveBotUserIdByImBotId(imBotId: string): Promise<string | null>;
}

/** 仅用于核对旧队列里缺失来源的历史消息。 */
export abstract class PendingSourceResolver {
  abstract restore(message: InboundMessage): Promise<boolean>;
}

export interface ArtworkContext {
  chatId: string;
  imBotId: string;
  imContactId?: string;
  imRoomId?: string;
}

export abstract class ArtworkProvider {
  abstract resolveArtworkUrl(
    messageId: string,
    compressedUrl: string,
    context: ArtworkContext,
  ): Promise<string>;
}
