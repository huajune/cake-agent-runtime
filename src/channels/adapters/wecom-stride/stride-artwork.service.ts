import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { toErrorMessage } from '@infra/utils/error.util';
import type {
  ArtworkContext,
  ArtworkProvider,
} from '@channels/gateway/contracts/channel-capabilities';

@Injectable()
export class StrideArtworkService implements ArtworkProvider {
  private readonly logger = new Logger(StrideArtworkService.name);
  private readonly artworkApiUrl: string;
  private readonly artworkToken: string;

  constructor(configService: ConfigService) {
    const baseUrl = configService.get<string>('STRIDE_ENTERPRISE_API_BASE_URL')!;
    this.artworkApiUrl = `${baseUrl}/api/v2/message/loadArtWorkImage`;
    this.artworkToken = configService.get<string>('STRIDE_ENTERPRISE_TOKEN')!;
  }

  /**
   * 通过 loadArtWorkImage API 获取原图 URL，失败时回退到压缩图。
   * 调用方应在存储聊天记录前调用，将结果写入 payload.artworkUrl。
   */
  async resolveArtworkUrl(
    messageId: string,
    compressedUrl: string,
    context: ArtworkContext,
  ): Promise<string> {
    try {
      const apiUrl = `${this.artworkApiUrl}?token=${this.artworkToken}`;
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messageId,
          chatId: context.chatId,
          imBotId: context.imBotId,
          imContactId: context.imContactId,
          imRoomId: context.imRoomId,
        }),
        signal: AbortSignal.timeout(8_000),
      });
      const data = (await res.json()) as { errcode: number; errmsg: string; url?: string };
      if (data.errcode === 0 && data.url) {
        this.logger.log(`[原图] 获取成功 [${messageId}]`);
        return data.url;
      }
      this.logger.warn(`[原图] API 返回 errcode=${data.errcode} [${messageId}]: ${data.errmsg}`);
    } catch (err) {
      this.logger.warn(`[原图] 获取失败 [${messageId}]: ${toErrorMessage(err)}`);
    }
    return compressedUrl;
  }
}
