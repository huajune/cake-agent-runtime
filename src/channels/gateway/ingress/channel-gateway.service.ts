import type { FilterResult } from '../contracts';
import { ChannelIntakeService, type ReceiptObserver } from './channel-intake.service';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { toErrorMessage } from '@infra/utils/error.util';
import type { InboundMessage } from '../contracts/inbound-message';
import { MessageTrackingService } from '@biz/monitoring/services/tracking/message-tracking.service';
import { SimpleMergeService } from '../runtime/simple-merge.service';
import { MessageDeduplicationService } from '../runtime/deduplication.service';
import { MessagePipelineService } from './pipeline.service';
import { WecomMessageObservabilityService } from '../telemetry/wecom-message-observability.service';
import { MessageRuntimeConfigService } from '../runtime/message-runtime-config.service';
import { MessageParser } from '../utils/message-parser.util';

/** 所有渠道共用的准入、聚合与分派入口。平台应答、凭据校验由接入方负责。 */
@Injectable()
export class ChannelGatewayService implements OnModuleInit {
  private readonly logger = new Logger(ChannelGatewayService.name);

  // 监控统计：跟踪正在处理的消息数
  private processingCount: number = 0;

  constructor(
    // 子服务
    private readonly simpleMergeService: SimpleMergeService,
    private readonly deduplicationService: MessageDeduplicationService,
    private readonly pipelineService: MessagePipelineService,
    private readonly wecomObservability: WecomMessageObservabilityService,
    // 监控
    private readonly monitoringService: MessageTrackingService,
    private readonly runtimeConfig: MessageRuntimeConfigService,
    private readonly intake: ChannelIntakeService,
  ) {}

  /**
   * 模块初始化 - 记录当前运行时配置快照
   */
  async onModuleInit() {
    this.logger.log(
      `AI 自动回复功能: ${this.runtimeConfig.isAiReplyEnabled() ? '已启用' : '已禁用'} (来自运行时配置)`,
    );
    this.logger.log(
      `消息聚合功能: ${this.runtimeConfig.isMessageMergeEnabled() ? '已启用' : '已禁用'} (来自运行时配置)`,
    );
  }

  async accept(messageData: InboundMessage, observe?: ReceiptObserver): Promise<void> {
    let available = true;
    try {
      await this.runtimeConfig.syncSnapshot();
    } catch {
      available = false;
      this.logger.warn('回复开关暂不可用，本次只保存历史');
    }
    return this.intake.receive(
      messageData,
      (checked, beginStore) => this.afterReceipt(messageData, checked, beginStore),
      available,
      observe,
    );
  }

  private async afterReceipt(
    messageData: InboundMessage,
    checked?: FilterResult,
    beginStore?: () => Promise<unknown>,
  ): Promise<void> {
    // 归属与去重完成后处理接管或调度，历史确认由入站服务负责。
    const pipelineResult = checked
      ? await this.pipelineService.execute(messageData, checked)
      : await this.pipelineService.execute(messageData);
    const stored = beginStore?.();
    if (!pipelineResult.shouldDispatch) return;
    // 首次写入与分派并行，只在实际保存后打点。重领时历史已由入站服务核实。
    // 写库异常仍由入站服务处理，打点失败不改变派单结果。
    void (stored ?? Promise.resolve())
      .then(() => this.wecomObservability.markHistoryStored(messageData.messageId))
      .catch(() => this.logger.warn('未记录入站历史保存时间'));

    // 步骤 5: 全局 AI 开关
    await this.runtimeConfig.syncSnapshot();
    if (!this.runtimeConfig.isAiReplyEnabled()) {
      const parsed = MessageParser.parse(messageData);
      await this.ensureRequestTrace(messageData, pipelineResult.content ?? parsed.content);
      await this.wecomObservability.updateDispatch(messageData.messageId, 'disabled');
      const successMetadata = await this.wecomObservability.buildSuccessMetadata(
        messageData.messageId,
        {
          scenario: MessageParser.determineScenario(),
          replyPreview: '[AI回复已禁用]',
          replySegments: 0,
          extraResponse: { disabledAiReply: true },
        },
      );
      this.logger.log(
        `[AI回复已禁用] 消息已记录到历史 [${messageData.messageId}]` +
          (parsed.chatId ? `, chatId=${parsed.chatId}` : ''),
      );
      this.monitoringService.recordSuccess(messageData.messageId, successMetadata);
      await this.deduplicationService.markMessageAsProcessedAsync(messageData.messageId);
      return;
    }

    // 步骤 6: 分派（聚合 or 直发）
    await this.dispatchMessage(messageData);
  }

  /**
   * 分派消息（聚合 or 直接处理）
   */
  private async dispatchMessage(messageData: InboundMessage): Promise<void> {
    // 存档必须先可靠入队并让出拉页循环，空页追平后才能处理回复。
    if (messageData.archive || this.runtimeConfig.isMessageMergeEnabled()) {
      try {
        await this.simpleMergeService.addMessage(messageData);
      } catch (error) {
        const parsed = MessageParser.parse(messageData);
        const errorMessage = toErrorMessage(error);

        this.logger.error(`[聚合调度] 处理消息 [${messageData.messageId}] 失败: ${errorMessage}`);
        await this.ensureRequestTrace(messageData, parsed.content);
        await this.wecomObservability.updateDispatch(messageData.messageId, 'merged');
        const failureMetadata = await this.wecomObservability.buildFailureMetadata(
          messageData.messageId,
          {
            scenario: MessageParser.determineScenario(),
            errorType: 'merge',
            errorMessage,
            extraResponse: {
              phase: 'enqueue',
              chatId: parsed.chatId,
            },
          },
        );
        this.monitoringService.recordFailure(messageData.messageId, errorMessage, failureMetadata);
        throw error;
      }
      return;
    }
    this.processingCount++;
    try {
      await this.pipelineService.processSingleMessage(messageData);
    } finally {
      this.processingCount--;
    }
  }

  /**
   * 清理缓存
   */
  async clearCache(options?: {
    deduplication?: boolean;
    history?: boolean;
    mergeQueues?: boolean;
    chatId?: string;
  }) {
    const opts = options || { deduplication: true, history: true, mergeQueues: true };
    const cleared = { deduplication: false, history: false, mergeQueues: false };

    if (opts.deduplication) {
      await this.deduplicationService.clearAll();
      cleared.deduplication = true;
    }
    if (opts.history) cleared.history = true; // 历史由 Supabase 永久存储，无需手动清理
    if (opts.mergeQueues) cleared.mergeQueues = true; // Redis TTL 自动处理

    return { timestamp: new Date().toISOString(), cleared };
  }

  private async ensureRequestTrace(
    messageData: InboundMessage,
    content: string,
    batchId?: string,
  ): Promise<void> {
    if (await this.wecomObservability.hasTrace(messageData.messageId)) {
      return;
    }

    await this.wecomObservability.startRequestTrace({
      traceId: messageData.messageId,
      primaryMessage: messageData,
      scenario: MessageParser.determineScenario(),
      content,
      batchId,
    });
  }
}
