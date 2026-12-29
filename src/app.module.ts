/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { HttpModule } from './infra/client-http/http.module';
import { RedisModule } from './infra/redis/redis.module';
import { GeocodingModule } from './infra/geocoding/geocoding.module';
import { BullQueueModule } from '@infra/queue/bull.module';
import { SupabaseModule } from '@infra/supabase/supabase.module';
import { WebEntryModule } from '@infra/server/web-entry/web-entry.module';
import { FeishuModule } from './infra/feishu/feishu.module';
import { ProvidersModule } from '@providers/providers.module';
import { ToolModule } from '@tools/tool.module';
import { McpModule } from '@mcp/mcp.module';
import { MemoryModule } from '@memory/memory.module';
import { SpongeModule } from '@sponge/sponge.module';
import { AnalyticsModule } from '@analytics/analytics.module';
import { NotificationModule } from '@notification/notification.module';
import { ObservabilityModule } from '@/observability/observability.module';
import { AgentModule } from './agent/agent.module';
import { ChannelsModule } from '@channels/channels.module';
import { BizModule } from '@biz/biz.module';
import { OpsEventsModule } from '@biz/ops-events/ops-events.module';
import { ActionExecutionModule } from '@biz/action-execution/action-execution.module';
import { HostingMemberConfigModule } from '@biz/hosting-config/hosting-member-config.module';
import { HandoffEventsModule } from '@biz/handoff-events/handoff-events.module';
import { HuajuneModule } from '@biz/huajune/huajune.module';
import { TestSuiteModule } from '@biz/test-suite/test-suite.module';
import { EvaluationModule } from './evaluation/evaluation.module';
import { validate } from './infra/config/env.validation';
import { ApiTokenGuard } from './infra/server/guards/api-token.guard';
import { HttpExceptionFilter } from '@infra/server/response/filters/http-exception.filter';
import { DashboardAccessModule } from '@infra/server/dashboard-access/dashboard-access.module';
import { CenterDashboardModule } from '@biz/center-dashboard/center-dashboard.module';

/**
 * 应用根模块
 *
 * 架构：
 * - Core Layer: 技术基础设施（Redis、Supabase、飞书、HTTP）
 * - Provider Layer: 多模型 Provider + 容错 + 路由（@Global）
 * - AI Capability Layer: 工具、MCP、记忆、海绵数据（独立模块）
 * - Observability: Observer 可观测性
 * - Agent Layer: 编排（runner / generator / guardrail / reengagement）
 * - Channel Layer: 企业微信渠道
 * - Business Layer: 监控、用户、消息等业务逻辑
 */
@Module({
  imports: [
    // ==================== 全局配置 ====================
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: process.env.NODE_ENV === 'test',
      envFilePath: [
        ...(process.env.AGENT_ENV === 'local' ? ['.env.agent.local'] : []),
        '.env.local',
        `.env.${process.env.NODE_ENV || 'development'}`,
        '.env',
      ],
      expandVariables: true,
      validate,
    }),

    // ==================== 核心层 (Core Layer) ====================
    HttpModule,
    RedisModule,
    GeocodingModule,
    BullQueueModule,
    SupabaseModule,
    FeishuModule,
    WebEntryModule,
    DashboardAccessModule,
    CenterDashboardModule,

    // ==================== 业务逻辑层 (Business Logic Layer) ====================
    BizModule,
    ActionExecutionModule,
    OpsEventsModule, // 运营事件底账（@Global，写入侧统一入口 OpsEventsRecorderService）
    HostingMemberConfigModule, // 托管成员统一配置（@Global，飞书接收人 + 海绵 token，按 botImId 索引）
    HandoffEventsModule, // 转人工触发底账（@Global，写入侧入口 HandoffRecorderService）
    HuajuneModule, // 花卷招聘事件上报（@Global；2026-06 起调用方已全部移除，模块保留待用）

    // ==================== AI 基础设施 (AI Infrastructure) ====================
    ProvidersModule, // 多模型 Provider（@Global，三层架构）
    ToolModule, // 工具注册表 + 内置工具
    McpModule, // MCP 客户端
    MemoryModule, // 记忆服务（Redis + Supabase 双存储）
    SpongeModule, // 海绵数据服务（岗位/面试 HTTP）
    EvaluationModule, // Agent 评估（LLM 评分 + 对话解析）
    AnalyticsModule, // 纯分析内核（规则、趋势、指标计算）
    NotificationModule, // 面向人的通知编排
    ObservabilityModule, // Observer 可观测性

    // ==================== 业务域 (Business Domains) ====================
    AgentModule, // AI Agent 编排
    ChannelsModule, // 渠道网关与适配器
    TestSuiteModule, // Agent 测试套件（顶层挂载；内部直接 import BizModule / AgentModule / EvaluationModule）
  ],
  providers: [HttpExceptionFilter, { provide: APP_GUARD, useClass: ApiTokenGuard }],
})
export class AppModule {}
