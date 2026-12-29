import { StrideAddressService } from './adapters/wecom-stride/stride-addresses.service';
import { StrideAddresses } from './gateway/contracts/channel-capabilities';
import { WecomDirectoryController } from './gateway/routing/wecom-directory.controller';
import { DesktopHost } from './adapters/wecom-peashot/desktop-host.service';
import { DesktopController } from './adapters/wecom-peashot/desktop.controller';
import { DesktopLedger } from './adapters/wecom-peashot/desktop-ledger';
import { PeashotAdapter } from './adapters/wecom-peashot/peashot.adapter';
import { WecomDelivery } from './gateway/routing/wecom-delivery.service';
import { ArchiveCursor } from './adapters/wecom-peashot/archive-cursor';
import { ArchiveSync } from './adapters/wecom-peashot/archive-sync.service';
import { ArchiveSource } from './adapters/wecom-peashot/archive-source';
import { ArchiveNotifyController } from './adapters/wecom-peashot/archive-notify.controller';
import { ChannelIntakeService } from './gateway/ingress/channel-intake.service';
import {
  StrideOwnership,
  DesktopVerification,
  ChannelBotDirectory,
  PendingSourceResolver,
  ArtworkProvider,
  ArchiveMedia,
  ArchiveProgress,
} from './gateway/contracts/channel-capabilities';
import { BotService } from './adapters/wecom-stride/bot/bot.service';
import { StrideArtworkService } from './adapters/wecom-stride/stride-artwork.service';
import { STRIDE_PRIMARY_CONNECTION } from '@/types/hosting-route';
import { StrideAdapter } from './adapters/wecom-stride/stride.adapter';
import { ChannelRouter } from './gateway/routing/channel-router';
import { GroupRouteCredentialsService } from './adapters/wecom-stride/credentials/group-route-credentials.service';
import { ReplyExecutionModule } from '@biz/reply-execution/reply-execution.module';
import { DurableReplyDeliveryService } from './gateway/delivery/durable-reply-delivery.service';
import { ReplyRecoveryService } from './gateway/delivery/reply-recovery.service';
import { ActionPermitModule } from '@biz/action-permit/action-permit.module';
import { MESSAGE_MERGE_JOB_OPTIONS } from '@infra/queue/queue-policy';
import { Module, forwardRef } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ApiConfigModule } from '@infra/config/api-config.module';
import { BullModule } from '@nestjs/bull';
import { LlmModule } from '@/llm/llm.module';
import { MessageIngressController } from './adapters/wecom-stride/ingress/message-ingress.controller';
import { MessageOpsController } from './gateway/runtime/message-ops.controller';
import { StrideWebhookService } from './adapters/wecom-stride/ingress/stride-webhook.service';
import { MessageProcessor } from './gateway/runtime/message.processor';
import { AgentModule } from '@agent/agent.module';
import { StrideAdapterModule } from './adapters/wecom-stride/stride-adapter.module';
import { ChannelGatewayService } from './gateway/ingress/channel-gateway.service';
import { BizMessageModule } from '@biz/message/message.module';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
import { HostingConfigModule } from '@biz/hosting-config/hosting-config.module';
import { CandidateBlacklistModule } from '@biz/candidate-blacklist/candidate-blacklist.module';
import { UserModule } from '@biz/user/user.module';
import { MonitoringModule } from '@biz/monitoring/monitoring.module';
import { InterventionModule } from '@biz/intervention/intervention.module';
import { MemoryModule } from '@memory/memory.module';

// 导入子服务
import { MessageDeduplicationService } from './gateway/runtime/deduplication.service';

import { MessageFilterService } from './gateway/session/filter.service';
import { SimpleMergeService } from './gateway/runtime/simple-merge.service';
import { MessageDeliveryService } from './gateway/delivery/delivery.service';
import { MessageCallbackAdapterService } from './adapters/wecom-stride/ingress/callback-adapter.service';
import { MessagePipelineService } from './gateway/ingress/pipeline.service';
import { ImageDescriptionService } from './gateway/ingress/image-description.service';
import { ImageBrandBackfillService } from './gateway/ingress/image-brand-backfill.service';
import { BrandResolutionModule } from '@resolution/brand/brand-resolution.module';
import { WecomMessageObservabilityService } from './gateway/telemetry/wecom-message-observability.service';
import { NotificationModule } from '@notification/notification.module';
import { MessageRuntimeConfigService } from './gateway/runtime/message-runtime-config.service';
import { MessageTraceStoreService } from './gateway/telemetry/message-trace-store.service';
import { MessageWorkerManagerService } from './gateway/runtime/message-worker-manager.service';
import { AcceptInboundMessageService } from './gateway/ingress/accept-inbound-message.service';
import { PendingHostingSourceService } from './adapters/wecom-stride/credentials/pending-hosting-source.service';
import { ReplyWorkflowService } from './gateway/ingress/reply-workflow.service';
import { MessageProcessingFailureService } from './gateway/ingress/message-processing-failure.service';
import { TypingPolicyService } from './gateway/delivery/typing-policy.service';
import {
  CandidateBlacklistFilterRule,
  ContactTypeFilterRule,
  EmptyContentFilterRule,
  PausedUserFilterRule,
  SelfMessageFilterRule,
  SourceMessageFilterRule,
  SupportedMessageTypeFilterRule,
} from './gateway/session/filter-rules/message-filter.rules';

/**
 * 在同一进程装配公共消息链路和启用的渠道适配器。
 */
@Module({
  imports: [
    ActionPermitModule,
    ReplyExecutionModule,
    ConfigModule,
    ApiConfigModule,
    LlmModule,
    forwardRef(() => AgentModule),
    StrideAdapterModule,
    BizMessageModule,
    HostingConfigModule,
    CandidateBlacklistModule,
    UserModule,
    forwardRef(() => MonitoringModule),
    NotificationModule,
    InterventionModule,
    MemoryModule,
    BrandResolutionModule,
    // 注册消息聚合队列
    BullModule.registerQueue({
      name: 'message-merge',
      defaultJobOptions: MESSAGE_MERGE_JOB_OPTIONS,
    }),
  ],
  controllers: [
    WecomDirectoryController,
    DesktopController,
    ArchiveNotifyController,
    MessageIngressController,
    MessageOpsController,
  ],
  providers: [
    DesktopHost,
    DesktopLedger,
    PeashotAdapter,
    WecomDelivery,
    ArchiveSource,
    {
      provide: ArchiveMedia,
      inject: [ArchiveSource, WecomDirectoryService],
      useFactory: (source: ArchiveSource, directory: WecomDirectoryService): ArchiveMedia => ({
        async image(message, id) {
          const corp = (await directory.read()).corps.find(
            (c) =>
              c.corpId === message.archive?.corpId &&
              c.archiveConnectionId === message.connectionId &&
              c.revision === message.acceptedScope?.corpRevision,
          );
          if (!corp) throw new Error('archive_scope_invalid');
          return source.image(corp, id);
        },
      }),
    },
    {
      provide: DesktopVerification,
      inject: [DesktopHost],
      useFactory: (host: DesktopHost): DesktopVerification => ({
        invalidate: (kind, id) => host.invalidate(kind, id),
      }),
    },
    ArchiveCursor,
    { provide: ArchiveProgress, useExisting: ArchiveCursor },
    ArchiveSync,
    ChannelIntakeService,
    // 主服务
    MessageRuntimeConfigService,
    MessageTraceStoreService,
    MessageWorkerManagerService,
    StrideAdapter,
    {
      provide: ChannelRouter,
      inject: [StrideAdapter, WecomDelivery, PeashotAdapter],
      useFactory: (stride: StrideAdapter, routing: WecomDelivery, desktop: PeashotAdapter) =>
        new ChannelRouter([stride], STRIDE_PRIMARY_CONNECTION, routing, (id, d) =>
          desktop.forConnection(id, d),
        ),
    },
    StrideWebhookService,
    ChannelGatewayService,
    { provide: ChannelBotDirectory, useExisting: BotService },
    { provide: PendingSourceResolver, useClass: PendingHostingSourceService },
    { provide: ArtworkProvider, useClass: StrideArtworkService },
    MessageProcessor,
    // 子服务（按职责分类）
    MessageDeduplicationService, // 消息去重
    MessageFilterService, // 消息过滤
    SelfMessageFilterRule,
    SourceMessageFilterRule,
    ContactTypeFilterRule,
    PausedUserFilterRule,
    CandidateBlacklistFilterRule,
    SupportedMessageTypeFilterRule,
    EmptyContentFilterRule,
    SimpleMergeService, // 简化版消息聚合（使用 Bull Queue 原生能力）
    DurableReplyDeliveryService,
    ReplyRecoveryService,
    GroupRouteCredentialsService,
    { provide: StrideAddresses, useClass: StrideAddressService },
    { provide: StrideOwnership, useExisting: GroupRouteCredentialsService },
    MessageDeliveryService, // 消息发送（统一分段发送和监控）
    TypingPolicyService, // 发送策略（分段/打字延迟）
    MessageCallbackAdapterService, // 消息回调适配器（支持小组级和企业级格式）
    MessagePipelineService, // 消息处理管线（核心处理逻辑）
    ImageDescriptionService, // 图片描述（异步 vision 识别 → 回写 content）
    ImageBrandBackfillService, // 图片描述缺失的品牌补写（重新持锁 + 过期即弃，§10.3）
    WecomMessageObservabilityService, // 企微消息链路观测（阶段时延 + 结构化调试上下文）
    AcceptInboundMessageService, // 入站预处理（过滤、去重、写历史）
    ReplyWorkflowService, // 回复工作流（调用 Agent → 发送回复）
    MessageProcessingFailureService, // 失败兜底（告警、降级回复）
  ],
  exports: [
    StrideAddresses,
    ChannelGatewayService,
    MessageFilterService,
    MessageProcessor,
    MessageDeliveryService,
  ],
})
export class ChannelsModule {}
