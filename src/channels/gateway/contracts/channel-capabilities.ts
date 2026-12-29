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

export abstract class ArchiveProgress {
  abstract fresh(corpId: string, revision: number): Promise<boolean>;
}

export abstract class ArchiveMedia {
  abstract image(message: InboundMessage, sdkFileId: string): Promise<string>;
}

export abstract class ArtworkProvider {
  abstract resolveArtworkUrl(
    messageId: string,
    compressedUrl: string,
    context: ArtworkContext,
  ): Promise<string>;
}

/** 只返回当前目录的核实结果，不向配置页泄露凭据。 */
export abstract class StrideOwnership {
  abstract verifyOwnership(
    accountId: string,
    corpId: string,
    groupId: string,
    employeeUserId: string,
  ): Promise<boolean>;
}

export abstract class DesktopVerification {
  abstract invalidate(kind: 'account' | 'corp', id: string): void;
}

export abstract class StrideAddresses {
  abstract external(bot: string, contact: string): Promise<string | undefined>;
  abstract target(
    sender: import('@biz/hosting-config/services/stride-senders.service').StrideSender,
    chat: string,
    contact: string,
    external: string,
    api: import('@/types/wecom-api.types').WecomApiType,
  ): Promise<import('@/types/wecom-channel').StrideTarget | undefined>;
}
