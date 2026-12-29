import type { FilterResult } from '../contracts';
import { SimpleMergeService } from '../runtime/simple-merge.service';
import { Optional } from '@nestjs/common';
import { canReply } from './channel-intake.service';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { MessageRuntimeConfigService } from '../runtime/message-runtime-config.service';
import { Injectable } from '@nestjs/common';
import { BusinessTenantResolver, runForTenant } from '@infra/supabase/business-tenant';
import { ReplyDeferredError } from '@biz/reply-execution/reply-execution.types';
import { VERIFIED_HOSTING_ROUTE } from '@/types/hosting-route';
import { AcceptInboundMessageService } from './accept-inbound-message.service';
import {
  ArchiveProgress,
  PendingSourceResolver,
} from '@channels/gateway/contracts/channel-capabilities';
import { ReplyWorkflowService } from './reply-workflow.service';
import { InboundMessage } from '../contracts/inbound-message';

/**
 * 消息处理管线服务
 *
 * 门面，对外暴露三个入口：
 *   execute(dto)             — 完整入站管线，委托 AcceptInboundMessageService
 *                              （自发消息/过滤/去重/写历史/前置打点）；ChannelGatewayService 唯一调用点
 *   processSingleMessage()   — 直发路径，委托 ReplyWorkflowService
 *   processMergedMessages()  — 聚合路径，委托 ReplyWorkflowService（MessageProcessor 调用）
 */
@Injectable()
export class MessagePipelineService {
  constructor(
    private readonly acceptInboundMessage: AcceptInboundMessageService,
    private readonly replyWorkflow: ReplyWorkflowService,
    private readonly tenants: BusinessTenantResolver,
    private readonly pendingSources: PendingSourceResolver,
    private readonly progress: ArchiveProgress,
    private readonly directory?: WecomDirectoryService,
    private readonly runtime?: MessageRuntimeConfigService,
    @Optional() private readonly merge?: SimpleMergeService,
  ) {}

  // ========================================
  // 公开入口
  // ========================================

  /**
   * 消息处理管线入口（ChannelGatewayService 的唯一调用点）
   *
   * 返回值：
   *   shouldDispatch=true  — 需要触发 AI，由 ChannelGatewayService 决定是否 dispatch
   *   shouldDispatch=false — 管线已终止，response 是最终响应
   */
  async execute(
    messageData: InboundMessage,
    checked?: FilterResult,
  ): Promise<{
    shouldDispatch: boolean;
    response: { success: boolean; message: string };
    content?: string;
  }> {
    if (messageData.acceptedScope && messageData[VERIFIED_HOSTING_ROUTE])
      return this.acceptInboundMessage.execute(messageData, checked);
    const [tenantId] = await this.tenants.resolve([this.source(messageData)]);
    return runForTenant(tenantId, () => this.acceptInboundMessage.execute(messageData));
  }

  async processSingleMessage(messageData: InboundMessage): Promise<void> {
    const [original, current] = await this.tenants.resolve([
      this.source(messageData),
      { botId: messageData.imBotId, at: Date.now(), connectionId: messageData.connectionId },
    ]);
    if (original && original === current && (await this.active([messageData], original)).length)
      await runForTenant(original, () =>
        this.replyWorkflow.processSingleMessage(
          messageData,
          this.selectReplay(messageData.imBotId, original),
        ),
      );
  }

  async processMergedMessages(
    messages: InboundMessage[],
    batchId: string,
    assertOwned?: () => Promise<void>,
  ): Promise<'deferred' | 'archive_pending' | void> {
    if (!messages.length) return;
    const botId = messages[messages.length - 1].imBotId;
    const batch = await this.ownedBatch(messages, botId);
    if (batch && this.merge && messages[0]?.acceptedScope) {
      const rejected = messages.filter((m) => !batch.messages.includes(m));
      if (rejected.length) {
        await assertOwned?.();
        await this.merge.ackPendingMessageIds(
          messages[0].acceptedScope.queueKey,
          rejected.map((m) => m.messageId),
        );
      }
    }
    // 先过滤撤权、过期和停用的输入。存档仍在追页时保留原 pending，不创建回复回合。
    const last = batch?.messages.at(-1);
    if (
      last?.archive &&
      last.acceptedScope &&
      !(await this.progress.fresh(last.archive.corpId, last.acceptedScope.corpRevision))
    )
      return 'archive_pending';
    if (batch?.messages.length)
      return runForTenant(batch.tenant, () =>
        this.replyWorkflow.processMergedMessages(
          batch.messages,
          batchId,
          assertOwned,
          this.selectReplay(botId, batch.tenant),
        ),
      );
  }

  private selectReplay(botId: string, tenant: string) {
    return async (messages: InboundMessage[]) => {
      let batch;
      try {
        batch = await this.ownedBatch(messages, botId);
      } catch {
        throw new ReplyDeferredError('pending_hosting_source_unavailable');
      }
      if (batch?.tenant !== tenant) throw new ReplyDeferredError('pending_hosting_owner_changed');
      return batch.messages;
    };
  }

  private async ownedBatch(messages: InboundMessage[], botId: string) {
    const { connectionId, chatId, acceptedScope } = messages[messages.length - 1];
    if (
      messages.some(
        (m) =>
          m.chatId !== chatId ||
          (m.connectionId !== connectionId && (!acceptedScope || !m.acceptedScope)) ||
          m.imBotId !== botId ||
          m.acceptedScope?.tenantId !== acceptedScope?.tenantId ||
          m.acceptedScope?.queueKey !== acceptedScope?.queueKey,
      )
    )
      throw new ReplyDeferredError('batch_source_mismatch');
    const sources = [
      ...messages.map((m) => this.source(m)),
      { botId, at: Date.now(), connectionId },
    ];
    let owners = await this.tenants.resolve(sources);
    if (!owners.at(-1)) return;
    let restored = false;
    for (const [i, message] of messages.entries()) {
      if (
        !owners[i] &&
        !message.archive &&
        message.imBotId === botId &&
        (await this.pendingSources.restore(message))
      )
        restored = true;
    }
    if (restored) {
      sources[sources.length - 1] = { botId, at: Date.now(), connectionId };
      owners = await this.tenants.resolve(sources);
    }
    const current = owners.pop();
    if (!current) return;
    return {
      tenant: current,
      messages: await this.active(
        messages.filter((m, i) => m.imBotId === botId && owners[i] === current),
        current,
      ),
    };
  }

  private async active(messages: InboundMessage[], tenant: string): Promise<InboundMessage[]> {
    if (!this.directory) return messages;
    await this.runtime?.syncSnapshot();
    if (this.runtime && !this.runtime.isAiReplyEnabled()) return [];
    const d = await this.directory.read();
    return messages.filter((m) => canReply(d, m, tenant));
  }

  private source(message: InboundMessage) {
    return {
      connectionId: message[VERIFIED_HOSTING_ROUTE]?.connectionId ?? message.connectionId,
      botId: message.imBotId,
      at: Number(message.timestamp),
      messageId: message.acceptedScope?.sourceMessageId ?? message.messageId,
      groupId: message[VERIFIED_HOSTING_ROUTE]?.groupId,
    };
  }
}
