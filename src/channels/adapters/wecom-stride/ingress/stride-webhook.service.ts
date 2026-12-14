import { ReplyTurnsRepository } from '@biz/reply-execution/reply-turns.repository';
import { toErrorMessage } from '@infra/utils/error.util';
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
   * 立即 ACK 语义：托管平台若 callback 未尽快返回 200，会按"超时"规则补发同内容消息
   * （此前出现过同一"六姐"被补发 3 次的流水）。为避免补发，本方法只做同步打点，
   * 随后把 runtimeConfig.syncSnapshot → pipeline 过滤 → 分派 全部放到微任务队列里执行，
   * 普通消息立即 ACK；纳管发送回调须先验证来源并持久化证据。
   */
  handleMessage(messageData: InboundMessage) {
    // 外部报文允许扩展字段，不能由来报选择发送连接或声明已通过核验。
    delete messageData[VERIFIED_HOSTING_ROUTE];
    messageData.connectionId = STRIDE_PRIMARY_CONNECTION;
    messageData._receivedAtMs = messageData._receivedAtMs ?? Date.now();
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
      };
    return verified;
  }

  private async appendManagedCallback(message: InboundMessage, corpIds: string[]) {
    // Historical group turns may use the legacy namespace or the directory's real corp.
    // Only these server-verified scopes may match an existing persisted request.
    for (const corpId of new Set(corpIds)) {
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
    return this.acceptMessageAsync(message);
  }

  private acceptMessageAsync(messageData: InboundMessage, verifyGroup = false) {
    void this.processMessageAsync(messageData, verifyGroup).catch((error) => {
      const errorMessage = toErrorMessage(error);
      this.logger.error(`[异步消息处理] messageId=${messageData.messageId} 失败: ${errorMessage}`);
    });

    return { success: true, message: 'Message received' };
  }

  private async processMessageAsync(
    messageData: InboundMessage,
    verifyGroup: boolean,
  ): Promise<void> {
    if (verifyGroup) {
      try {
        await this.verifyGroupRoute(messageData);
      } catch {
        this.logger.warn('无法核实小组回调来源，本条历史记录的租户待核对');
      }
    }
    await this.gateway.accept(messageData);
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
