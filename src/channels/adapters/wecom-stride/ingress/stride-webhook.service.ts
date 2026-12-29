import { ReplyTurnsRepository } from '@biz/reply-execution/reply-turns.repository';
import { Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  hasEnterpriseCallbackCredential,
  verifyGroupCallback,
} from '../credentials/verified-hosting-route';
import { GroupRouteCredentialsService } from '../credentials/group-route-credentials.service';
import { ChannelGatewayService } from '@channels/gateway/ingress/channel-gateway.service';
import { InboundMessage } from '@channels/gateway/contracts/inbound-message';
import { MessageSource } from '@enums/message-callback.enum';
import { ACTION_MODE } from '@shared-types/action-execution.contract';
import { WECOM_API_TYPE } from '@shared-types/wecom-api.types';
import { STRIDE_PRIMARY_CONNECTION, VERIFIED_HOSTING_ROUTE } from '@/types/hosting-route';

/** Stride 回调的来源核验、纳管回执入库与快速应答。 */
@Injectable()
export class StrideWebhookService {
  private readonly logger = new Logger(StrideWebhookService.name);

  constructor(
    private readonly gateway: ChannelGatewayService,
    @Optional() private readonly replyRecords?: ReplyTurnsRepository,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly groupCredentials?: GroupRouteCredentialsService,
  ) {}

  /**
   * 处理接收到的消息（主入口）
   *
   * 确认持久化并完成必要的入队之后才应答。重放按原始消息 ID 对账。
   */
  handleMessage(messageData: InboundMessage) {
    // 外部报文允许扩展字段，不能由来报选择发送连接或声明已通过核验。
    delete messageData[VERIFIED_HOSTING_ROUTE];
    delete messageData.archive;
    delete messageData.strideTarget;
    delete messageData.memoryCorpId;
    delete messageData.acceptedScope;
    delete messageData.historyReason;
    messageData.connectionId = STRIDE_PRIMARY_CONNECTION;
    messageData._receivedAtMs = Date.now();
    const managed = this.isManagedCallback(messageData);
    if (
      messageData._apiType === WECOM_API_TYPE.GROUP &&
      (managed || this.config?.get<string>('ACTION_EXECUTION_MODE') === ACTION_MODE.EXECUTE)
    )
      return this.handleGroupMessage(messageData, managed);
    // Managed evidence must be durable before ACK; a storage error asks the provider to retry.
    if (
      hasEnterpriseCallbackCredential(
        messageData,
        this.config?.get<string>('STRIDE_ENTERPRISE_TOKEN'),
      )
    ) {
      messageData[VERIFIED_HOSTING_ROUTE] = {
        connectionId: STRIDE_PRIMARY_CONNECTION,
        groupId: messageData.groupId,
      };
      if (managed) return this.appendManagedCallback(messageData, [messageData.orgId]);
    }
    return this.acceptMessageAsync(messageData, messageData._apiType === WECOM_API_TYPE.GROUP);
  }

  private isManagedCallback(message: InboundMessage): boolean {
    return Boolean(
      this.replyRecords &&
        message.isSelf === true &&
        (message.source === MessageSource.API_SEND ||
          (message._sourceInferred === true &&
            message.source === MessageSource.AGGREGATED_CHAT_MANUAL)) &&
        message.externalRequestId?.startsWith('cake_') &&
        message.orgId &&
        message.imBotId,
    );
  }

  private async handleGroupMessage(message: InboundMessage, managed: boolean) {
    const verified = await this.verifyGroupRoute(message);
    if (!verified) {
      // Untrusted self callbacks never settle an action. New execute inputs need a bound route.
      if (
        !message.isSelf &&
        this.config?.get<string>('ACTION_EXECUTION_MODE') === ACTION_MODE.EXECUTE
      )
        throw new ServiceUnavailableException('group_route_identity_unverified');
      return this.acceptMessageAsync(message);
    }
    const scoped = { ...message, groupId: verified.groupId };
    return managed
      ? this.appendManagedCallback(scoped, verified.corpIds)
      : this.acceptMessageAsync(scoped);
  }

  private async verifyGroupRoute(message: InboundMessage) {
    const verified = await verifyGroupCallback(message, this.groupCredentials);
    // This callback contains no original group. A current directory group can differ from
    // the group at dispatch time, so persist only the verified connection and look up the dated binding.
    if (verified)
      message[VERIFIED_HOSTING_ROUTE] = {
        connectionId: STRIDE_PRIMARY_CONNECTION,
        observedGroupId: verified.groupId,
        ...(message.orgId === 'group_callback_org' && {
          verifiedCorpId: verified.corpIds.find((id) => id !== 'group_callback_org'),
        }),
      };
    return verified;
  }

  private async appendManagedCallback(message: InboundMessage, corpIds: string[]) {
    // 必须先确认原消息可归属且没有同 ID 冲突。若追加证据失败，上游重放仍会重试此步骤。
    const response = await this.acceptMessageAsync(message);
    // Historical group turns may use the legacy namespace or the directory's real corp.
    // Only these server-verified scopes may match an existing persisted request.
    for (const corpId of new Set([...corpIds, message.orgId])) {
      const matched = await this.replyRecords!.appendCallback({
        corpId,
        accountId: message.imBotId,
        chatId: message.chatId,
        requestId: message.externalRequestId!,
        messageId: message.messageId,
        text: String(
          (message.payload as Record<string, unknown>)?.pureText ||
            (message.payload as Record<string, unknown>)?.text ||
            '',
        ),
        messageType: message.messageType,
        payload: message.payload as Record<string, unknown>,
      });
      if (matched) break;
    }
    return response;
  }

  private async acceptMessageAsync(message: InboundMessage, verifyGroup = false) {
    if (verifyGroup) await this.verifyGroupRoute(message);
    await this.gateway.accept(message);
    return { success: true, message: 'Message received' };
  }

  /**
   * 处理发送结果回调
   */
  async handleSentResult(resultData: unknown) {
    const requestId = (resultData as { requestId?: string })?.requestId;
    this.logger.debug(`收到发送结果回调: ${requestId || 'N/A'}`);
    return { success: true };
  }
}
