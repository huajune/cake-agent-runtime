import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { STRIDE_PRIMARY_CONNECTION } from '@/types/hosting-route';
import { ReplyDeferredError } from '@biz/reply-execution/reply-execution.types';
import { SendMessageType } from '@enums/send-message.enum';
import {
  WECOM_API_TYPE,
  WECOM_SEND_ERROR_CODE,
  WECOM_SEND_FAILURE_REASON,
} from '@shared-types/wecom-api.types';
import { readHttpFailureCodes, describeHttpFailure } from '@infra/client-http/http-request-error';
import type {
  ChannelAdapter,
  ReplyRoute,
  TextCommand,
} from '@channels/gateway/contracts/channel-adapter';
import {
  ReplySendError,
  classifyReplySendError,
} from '@channels/gateway/delivery/reply-send-error';
import { MessageSenderService } from './message-sender/message-sender.service';
import { GroupRouteCredentialsService } from './credentials/group-route-credentials.service';
import { hasEnterpriseCallbackCredential } from './credentials/verified-hosting-route';

@Injectable()
export class StrideAdapter implements ChannelAdapter {
  readonly connectionId = STRIDE_PRIMARY_CONNECTION;

  constructor(
    private readonly sender: MessageSenderService,
    private readonly groupCredentials: GroupRouteCredentialsService,
    private readonly config: ConfigService,
  ) {}

  matchesRoute({ primary, message }: ReplyRoute): boolean {
    const apiType = primary._apiType ?? WECOM_API_TYPE.ENTERPRISE;
    return (
      (apiType === WECOM_API_TYPE.ENTERPRISE || apiType === WECOM_API_TYPE.GROUP) &&
      (!message || (message._apiType ?? WECOM_API_TYPE.ENTERPRISE) === apiType)
    );
  }

  async resolveCredentials({ primary, message, corpId, accountId }: ReplyRoute) {
    if (primary._apiType === WECOM_API_TYPE.GROUP) {
      try {
        const route = await this.groupCredentials.resolveForRecovery({
          corpId: corpId,
          accountId: primary.strideTarget?.imBotId ?? accountId,
          groupId: primary.groupId,
        });
        if (route) return route;
      } catch {
        // A directory failure cannot fall through to a new model run or fallback send.
      }
      throw new ReplyDeferredError('group_credential_resolution');
    }
    const token = this.config.get<string>('STRIDE_ENTERPRISE_TOKEN')?.trim();
    if (!token) throw new ReplyDeferredError('enterprise_credential_resolution');
    if (message && !hasEnterpriseCallbackCredential(message, token))
      throw new ReplyDeferredError('enterprise_callback_unverified');
    return { token, groupId: primary.groupId };
  }

  async sendText({ text, ...target }: TextCommand): Promise<void> {
    try {
      const response = await this.sender.sendMessage({
        ...target,
        messageType: SendMessageType.TEXT,
        payload: { text },
      });
      if (response?.errcode !== 0)
        throw new ReplySendError(true, false, 'reply_send_result_unconfirmed');
    } catch (error) {
      if (error instanceof ReplySendError) throw error;
      if (readHttpFailureCodes(error).providerCode === WECOM_SEND_ERROR_CODE.HOSTING_UNAVAILABLE) {
        // 明确拒收，独立复聊在托管恢复后续发。
        throw new ReplySendError(
          false,
          false,
          describeHttpFailure(error),
          WECOM_SEND_FAILURE_REASON.HOSTING_UNAVAILABLE,
        );
      }
      throw classifyReplySendError(error);
    }
  }
}
