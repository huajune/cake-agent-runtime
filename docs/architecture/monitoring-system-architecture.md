# 监控系统架构设计

> Cake Agent Runtime - 监控数据采集、投影与查询架构

**最后更新** 2026-11-26（核对消息存储、查询及保留期）

本文的消息排障路径按 #1588 和 #1589 联合代码说明。生产验收见[消息存储切换记录](../db/database-schema.md#消息存储切换记录)。

---

## 目录

1. [架构概览](#架构概览)
2. [存储策略](#存储策略)
3. [数据流详解](#数据流详解)
4. [服务组件](#服务组件)
5. [前端调用链路](#前端调用链路)
6. [数据结构定义](#数据结构定义)
7. [定时任务](#定时任务)
8. [故障恢复](#故障恢复)
9. [性能与成本](#性能与成本)

---

## 架构概览

监控模块位于业务层 [src/biz/monitoring/](../../src/biz/monitoring/)，采用
**「Supabase 为真 + 预聚合投影 + Redis 实时计数」** 的三段式结构。主数据源不在进程内存里，
服务重启不丢可观测数据。

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              数据产生层                                      │
│         WeComMessagePipeline / MessageProcessor.runtime 触发                 │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                   采集写入层 (services/tracking)                             │
│                                                                             │
│   ├── MessageTrackingService                                                │
│   │     recordMessageReceived → upsert message_processing_records (processing)
│   │     recordSuccess / recordFailure → 还原终态记录并 upsert                │
│   │                                                                         │
│   └── MonitoringCacheService                                                │
│         Redis: monitoring:active_requests / :peak_active_requests            │
│         进程内 MonitoringGlobalCounters（只在本实例累计，非权威）             │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                        Supabase 事实表 (SoT)                                 │
│                                                                             │
│   ├── message_processing_records  每条请求的处理流水                        │
│   ├── monitoring_error_logs       失败快照                                   │
│   └── user_activity               用户活跃 / Token 消耗                       │
│                                                                             │
│   → Dashboard 通过后台接口按员工账号的可见范围读取业务数据                  │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      │ 聚合投影 (cron)
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                 投影/维护层 (services/maintenance + projections)             │
│                                                                             │
│   每小时 5 分: aggregate_hourly_stats RPC → monitoring_hourly_stats         │
│   每天 0:10:  aggregate_daily_stats  RPC → monitoring_daily_stats           │
│                                                                             │
│   启动时自动回填缺失窗口（startup: 3h / 7d；cron: 14d / 30d 上限）            │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                    查询与展示层 (services/dashboard)                         │
│                                                                             │
│   AnalyticsDashboardService   Dashboard 概览 / 业务指标聚合                   │
│   AnalyticsQueryService       System / Trends / 最近消息 / 活跃用户            │
│   AnalyticsAlertService       每 5 min 评估业务指标 → AlertNotifierService    │
│                                                                             │
│   热路径 (今天) 走 message_processing_records 直查                            │
│   历史 (昨天/本周/本月) 走 monitoring_hourly_stats / monitoring_daily_stats   │
└─────────────────────────────────────────────────────────────────────────────┘
```

看板指标由 `AnalyticsController` 提供，聊天与处理流水详情由 `MessageController` 提供。两者都使用 `/analytics` 路径。

---

## 存储策略

### 三层数据分工

| 层级 | 技术 | 生命周期 | 主要用途 |
|------|------|----------|----------|
| **事实层** | Supabase `message_processing_records` / `monitoring_error_logs` | 两表默认均为 90 天，可分别配置 | 真正的数据源；Dashboard 热路径 + 小时聚合输入 |
| **投影层** | Supabase `monitoring_hourly_stats` / `monitoring_daily_stats` | 默认跟随处理流水，90 天 | 历史 Dashboard 查询，减少原始表扫描 |
| **实时层** | Redis `monitoring:active_requests` / `:peak_active_requests` | 持久 (INCRBY) | 多实例共享在途请求计数、峰值 |

### 为什么以 Supabase 为真相源

1. **可靠性**：监控数据不能因为进程重启归零，运维看板需要长期趋势。
2. **多实例一致性**：Supabase 作为 SoT + Redis 计数器天然支持水平扩展。
3. **查询能力**：SQL/RPC 直接支持分位数、窗口切片、JSONB 聚合，比自己维护 Map 更灵活。
4. 可续发普通回复在保存已审核分段时，把当时的回合快照、模型 HTTP 调用和主流水一并提交。企微受理后再结算投递结果。其他入口在收尾时提交已采集的内容。列表和统计读主流水摘要，总部选中一次调用后再加载 HTTP 正文。[消息留档与示例](../knowledge-base/10-可观测性体系.md#一轮回复可以有三次模型调用)

### Redis Key 清单

| Key | 类型 | 作用 |
|-----|------|------|
| `monitoring:active_requests` | INTEGER | 当前在途请求数（接收 +1 / 终态 -1） |
| `monitoring:peak_active_requests` | INTEGER | 运行期峰值（只增不减，重置需手动） |

`MonitoringGlobalCounters`（totalMessages/totalSuccess/...）只是**本实例**的心跳计数，
非权威值——Dashboard 的真实数据一律取自 Supabase 与 Redis 共享计数。

---

## 数据流详解

### 1. 实时写入路径

```
WeCom 消息入站
    │
    ▼
MessageTrackingService.recordMessageReceived()
    ├── upsert message_processing_records (status=processing)
    ├── incrementActiveRequests(+1)  → Redis
    ├── incrementCounter('totalMessages', 1)
    └── user_activity 先占位 (messageCount=1, tokenUsage=0)

    … Agent 调用链路执行（由 wecom-observability 收集时间线） …

MessageTrackingService.recordSuccess / recordFailure()
    ├── 从进程内 metadata.agentInvocation 提取终态记录（timings / toolCalls / memorySnapshot / anomalyFlags …）
    ├── applyTerminalCounters（success/failure/fallback 计数器）
    ├── save_processing_snapshot → 同事务保存终态主流水、可用回合快照及已采集的模型 HTTP 调用
    ├── user_activity 补写 tokenUsage（如果 > 0）
    └── incrementActiveRequests(-1)
```

聚合路径下，入站消息都会各自写一条 `processing` 记录；trace 创建后通过
`dropMergedSourceRecords(sourceMessageIds, batchId)` 一次性删除源行并回收 activeRequests 计数，
只在 batchId 那一行回写终态，避免"源行永远停留在 processing"。

### 2. 数据投影路径

```
每小时 5 分 (Asia/Shanghai)
    │
    ▼
AnalyticsMaintenanceService.aggregateHourlyStats()
    └── catchUpHourlyStats('cron')
           │
           ├── 读取 monitoring_hourly_stats 最新一行 → 计算回填窗口 (最多 14 天)
           │   启动时走 'startup' 分支，上限 3 小时
           │
           └── 逐小时调用 RPC aggregate_hourly_stats(p_hour_start, p_hour_end)
                  └── monitoring_hourly_stats.saveHourlyStats(...) (UPSERT)

每天 00:10 (Asia/Shanghai)
    │
    ▼
AnalyticsMaintenanceService.aggregateDailyStats()
    └── catchUpDailyStats('cron')
           └── RPC aggregate_daily_stats → monitoring_daily_stats (UPSERT)
```

### 3. 数据清理路径

```
每天凌晨 3 点
    │
    ▼
DataCleanupService.cleanupExpiredData()
    ├── deleteExpiredAgentInvocations           两类快照共用一批清理额度（默认保留 90 天）
    ├── cleanupGuardrailReviewRecords           清理守卫审查档案
    ├── cleanupAgentExecutionEvents             清理执行事件
    ├── cleanupMessageProcessingRecords         删除到期流水，级联删除关联快照
    ├── cleanupErrorLogs / cleanupMonitoringStats
    ├── cleanupHandoffEvents
    └── cleanupReengagementTouches              30 天清文本，90 天清触达记录
```

### 4. 读取路径

```
GET /analytics/dashboard/overview?range=today|week|month
    │
    ▼
AnalyticsDashboardService
    │
    ├── today     → 走 message_processing_records 直查 + Redis activeRequests
    └── week/month→ 走 HourlyStatsAggregatorService（从 monitoring_hourly_stats 汇总）
                    + DailyStatsAggregatorService（从 monitoring_daily_stats 汇总）
                    + 当前小时 fallback 到原始表（避免空窗）
```

---

## 服务组件

### services/tracking — 采集写入

| 服务 | 职责 |
|------|------|
| [MessageTrackingService](../../src/biz/monitoring/services/tracking/message-tracking.service.ts) | 消息生命周期埋点；从 `agentInvocation` 快照还原终态并持久化；异常信号 `anomalyFlags` 计算（tool_loop / tool_empty_result / tool_narrow_result / tool_chain_overlong） |
| [MonitoringCacheService](../../src/biz/monitoring/services/tracking/monitoring-cache.service.ts) | Redis 共享计数（activeRequests / peakActiveRequests）+ 本实例全局计数器 |

> `recordAiStart/End`、`recordSendStart/End` 等生命周期方法仅作为兼容入口保留，权威时间线由
> Redis trace（wecom-observability 维护）记录，终态时从 `response.timings` 还原。

### services/dashboard — 查询

| 服务 | 职责 |
|------|------|
| [AnalyticsDashboardService](../../src/biz/monitoring/services/dashboard/analytics-dashboard.service.ts) | `/dashboard/overview`：概览 + 业务指标（咨询/预约/转化）+ 降级统计 + 队列状态 |
| [AnalyticsQueryService](../../src/biz/monitoring/services/dashboard/analytics-query.service.ts) | `/dashboard/system`、`/stats/trends`、`/metrics`、`/users`、`/recent-messages`、`/system` |

### services/projections — 投影

| 服务 | 职责 |
|------|------|
| [HourlyStatsAggregatorService](../../src/biz/monitoring/services/projections/hourly-stats-aggregator.service.ts) | 从 `monitoring_hourly_stats` 预聚合数据重建 Dashboard 所需统计（overview / fallback / scenario / tool / 小时趋势） |
| [DailyStatsAggregatorService](../../src/biz/monitoring/services/projections/daily-stats-aggregator.service.ts) | 从 `monitoring_daily_stats` 重建日级趋势 |

### services/maintenance — 聚合 + 清空/缓存清除

| 服务 | 职责 |
|------|------|
| [AnalyticsMaintenanceService](../../src/biz/monitoring/services/maintenance/analytics-maintenance.service.ts) | 小时/日聚合 cron（含启动回填）+ `POST /analytics/clear` + `POST /analytics/cache/clear` |

### services/alerts — 告警

| 服务 | 职责 |
|------|------|
| [AnalyticsAlertService](../../src/biz/monitoring/services/alerts/analytics-alert.service.ts) | 每 5 分钟评估 `BusinessMetricRuleEngine`（成功率 / 平均耗时 / 队列深度 / 错误率），通过 `AlertNotifierService` 发飞书告警；阈值通过 `AgentReplyConfig` 动态下发 |

### services/cleanup — 数据清理

| 服务 | 职责 |
|------|------|
| [DataCleanupService](../../src/biz/monitoring/services/cleanup/data-cleanup.service.ts) | 每天 03:00 分层清理；失败通过 `IncidentReporterService` 上报 |

### Repositories

| Repository | 表 / RPC |
|------------|---------|
| [MonitoringRecordRepository](../../src/biz/monitoring/repositories/record.repository.ts) | `message_processing_records` + `get_dashboard_*` / `aggregate_hourly_stats` / `aggregate_daily_stats` RPC |
| [MonitoringHourlyStatsRepository](../../src/biz/monitoring/repositories/hourly-stats.repository.ts) | `monitoring_hourly_stats` |
| [MonitoringDailyStatsRepository](../../src/biz/monitoring/repositories/daily-stats.repository.ts) | `monitoring_daily_stats` |
| [MonitoringErrorLogRepository](../../src/biz/monitoring/repositories/error-log.repository.ts) | `monitoring_error_logs` |

---

## 前端调用链路

### React Dashboard 架构

```
┌─────────────────────────────────────────────────────────────────────────────┐
│  web/src/view/dashboard/* + hooks/analytics/*                               │
│  ├── useDashboardOverview(range)  ─► GET /analytics/dashboard/overview      │
│  ├── useSystemMonitoring()        ─► GET /analytics/dashboard/system        │
│  ├── useTrendsData(range)         ─► GET /analytics/stats/trends            │
│  ├── useMetrics()                 ─► GET /analytics/metrics                 │
│  ├── useClearData()               ─► POST /analytics/clear                  │
│  └── useClearCache()              ─► POST /analytics/cache/clear            │
│                                                                             │
│  聊天记录、消息处理流水 → useDashboardUpdates → GET /dashboard/events (SSE) │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│  AnalyticsController (src/biz/monitoring/monitoring.controller.ts)          │
│  ├── GET  /analytics/dashboard/overview  → AnalyticsDashboardService        │
│  ├── GET  /analytics/dashboard/system    → AnalyticsQueryService            │
│  ├── GET  /analytics/stats/trends        → AnalyticsQueryService            │
│  ├── GET  /analytics/metrics             → AnalyticsQueryService            │
│  ├── GET  /analytics/users               → AnalyticsQueryService            │
│  ├── GET  /analytics/user-trend          → AnalyticsQueryService            │
│  ├── GET  /analytics/recent-messages     → AnalyticsQueryService            │
│  ├── GET  /analytics/system              → AnalyticsQueryService            │
│  ├── POST /analytics/clear               → AnalyticsMaintenanceService      │
│  └── POST /analytics/cache/clear         → AnalyticsMaintenanceService      │
└─────────────────────────────────────────────────────────────────────────────┘
```

聊天记录页的绿色「实时」表示页面已连上[后台刷新通道](../../src/biz/center-dashboard/dashboard-access.controller.ts)。通道在连接时和之后每 15 秒发送一次刷新信号，不传会话内容。[页面](../../web/src/hooks/chat/useDashboardUpdates.ts)在可见时通过原有接口重新读取数据。断开时标签显示「连接中」，5 秒后尝试重连。

每次信号只刷新当前日期和搜索条件下的[会话列表首页](../../web/src/hooks/chat/chat-session-pages.ts)、当前会话详情和顶部统计。已经翻页时，列表保留被挤出首页的会话，移除后续页中已上浮的重复项，继续下拉时沿用原末页游标。切换筛选条件复用同一条事件流。

### API 端点列表

| 方法 | 路径 | 用途 | 建议刷新 |
|-----|------|------|---------|
| GET | `/analytics/dashboard/overview?range=today\|week\|month` | Dashboard 概览 | 5s |
| GET | `/analytics/dashboard/system` | 系统监控（队列 / 运行时） | 5s |
| GET | `/analytics/stats/trends?range=...` | 趋势数据（小时/日/分钟） | 10s |
| GET | `/analytics/metrics` | 详细指标（慢记录 / 分位数） | 10s |
| GET | `/analytics/users?date=YYYY-MM-DD` | 活跃用户 | 10s |
| GET | `/analytics/user-trend` | 咨询用户趋势 | 30s |
| GET | `/analytics/recent-messages?limit=50` | 最近消息 | 5s（或 Realtime） |
| GET | `/analytics/message-processing-records` | 流水列表，输入与回复预览最多 50 / 120 字符 | 列表 |
| GET | `/analytics/message-processing-records/:messageId?requestView=context` | 总部详情首屏读主流水、回合上下文及回合响应，中心只返回授权 BOT 的运营摘要 | 打开详情 |
| GET | `/analytics/message-processing-records/:messageId/request` | 总部按需读 Cake 为本轮准备的完整请求 | 展开请求 |
| GET | `/analytics/message-processing-records/:messageId/model-calls` | 总部分页读这一轮的 HTTP 调用清单 | 打开原文列表 |
| GET | `/analytics/message-processing-records/:messageId/model-calls/:id` | 总部读选中尝试的请求、响应字节及完整性标记 | 选中一次调用 |
| GET | `/analytics/system` | 运行时版本 / 启动时间 | - |
| POST | `/analytics/clear` | 清空所有监控数据 | - |
| POST | `/analytics/cache/clear?type=all\|metrics\|history\|agent` | 清除缓存 | - |

中心访问回合完整请求、模型调用清单及单次原文均返回 HTTP 403。[消息接口](../../src/biz/message/message.controller.ts) · [中心访问范围](../product/organization-members-and-business-accounts.md#登录后如何确定数据和菜单)

> API 默认启用 `ApiTokenGuard`，Dashboard 使用个人的 Supabase 访问令牌；自动化监控可使用服务端 `CAKE_MACHINE_API_TOKEN`。

---

## 数据结构定义

### 消息处理的三张表

| 表 | 一行记录什么 | 常用字段与读取时机 |
| --- | --- | --- |
| `message_processing_records` | 一次处理尝试 | `message_id` 定位流水，列表读状态、预览、耗时和 token 数。详情读 `tool_calls` 的参数与结果，按 `stepPosition` 归入 `agent_steps` 中对应步骤。 |
| `message_processing_turn_snapshots` | 一次处理至多一份 Cake 回合快照 | `message_id` 关联流水。`request` 保存回合请求和上下文，`response` 保存回合级响应。 |
| `message_processing_invocations` | 一次供应商 HTTP 请求，重试也单算 | `message_id` 找同轮调用，`id` 定位一次调用。清单读 `provider`、`started_at`、`http_status`、`complete`，点开才取 `request_body` 和 `response_body`。 |

响应中断时保留已采集的部分。进程在第一次保存这些内容之前退出，该轮 HTTP 原文可能缺失。切换前只有 SDK 快照的流水可以查看历史上下文，当时没有逐次采集供应商原文。[仓储字段与查询](../../src/biz/message/repositories/message-processing.repository.ts) · [存储事务](../../supabase/migrations/20261125080100_processing_snapshot_storage.sql) · [可续发回复的保存与结算](../../supabase/migrations/20261125100000_ordinary_reply_segment_io.sql)

### HourlyStats（小时投影）

```typescript
interface HourlyStats {
  hour: string;                      // ISO 整点
  messageCount: number;
  successCount: number;
  failureCount: number;
  timeoutCount: number;              // 2026-04-16 新增
  successRate: number;

  avgDuration: number;
  minDuration: number;
  maxDuration: number;
  p50Duration: number;
  p95Duration: number;
  p99Duration: number;

  avgQueueDuration: number;          // 2026-04-16 新增
  avgPrepDuration: number;           // 2026-04-16 新增
  avgAiDuration: number;
  avgSendDuration: number;

  activeUsers: number;
  activeChats: number;
  totalTokenUsage: number;

  fallbackCount: number;
  fallbackSuccessCount: number;

  errorTypeStats: Record<string, number>;  // JSONB
  scenarioStats: Record<string, { count: number; successCount: number; avgDuration: number }>;
  toolStats: Record<string, number>;
}
```

### DailyProjectionStats（日投影）

```typescript
interface DailyProjectionStats {
  date: string;                      // YYYY-MM-DD (local)
  messageCount: number;
  successCount: number;
  failureCount: number;
  timeoutCount: number;
  successRate: number;
  avgDuration: number;
  tokenUsage: number;
  uniqueUsers: number;
  uniqueChats: number;
  fallbackCount: number;
  fallbackSuccessCount: number;
  fallbackAffectedUsers: number;
  avgQueueDuration: number;
  avgPrepDuration: number;
  errorTypeStats: Record<string, number>;
}
```

### Supabase 表结构

```sql
-- 小时聚合（baseline + 20260416173000_add_monitoring_daily_stats.sql）
CREATE TABLE monitoring_hourly_stats (
  hour                  TIMESTAMPTZ PRIMARY KEY,
  message_count         INTEGER NOT NULL DEFAULT 0,
  success_count         INTEGER NOT NULL DEFAULT 0,
  failure_count         INTEGER NOT NULL DEFAULT 0,
  timeout_count         INTEGER NOT NULL DEFAULT 0,
  success_rate          NUMERIC DEFAULT 0,
  avg_duration          INTEGER DEFAULT 0,
  min_duration          INTEGER DEFAULT 0,
  max_duration          INTEGER DEFAULT 0,
  p50_duration          INTEGER DEFAULT 0,
  p95_duration          INTEGER DEFAULT 0,
  p99_duration          INTEGER DEFAULT 0,
  avg_queue_duration    INTEGER NOT NULL DEFAULT 0,
  avg_prep_duration     INTEGER NOT NULL DEFAULT 0,
  avg_ai_duration       INTEGER DEFAULT 0,
  avg_send_duration     INTEGER DEFAULT 0,
  active_users          INTEGER DEFAULT 0,
  active_chats          INTEGER DEFAULT 0,
  total_token_usage     BIGINT  DEFAULT 0,
  fallback_count        INTEGER NOT NULL DEFAULT 0,
  fallback_success_count INTEGER NOT NULL DEFAULT 0,
  error_type_stats      JSONB   NOT NULL DEFAULT '{}'::jsonb,
  scenario_stats        JSONB   DEFAULT '{}'::jsonb,
  tool_stats            JSONB   DEFAULT '{}'::jsonb,
  created_at            TIMESTAMPTZ DEFAULT NOW(),
  updated_at            TIMESTAMPTZ DEFAULT NOW()
);

-- 日聚合（20260416173000_add_monitoring_daily_stats.sql）
CREATE TABLE monitoring_daily_stats (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stat_date               DATE UNIQUE NOT NULL,
  message_count           INTEGER NOT NULL DEFAULT 0,
  success_count           INTEGER NOT NULL DEFAULT 0,
  failure_count           INTEGER NOT NULL DEFAULT 0,
  timeout_count           INTEGER NOT NULL DEFAULT 0,
  success_rate            NUMERIC DEFAULT 0,
  avg_duration            INTEGER DEFAULT 0,
  total_token_usage       BIGINT  NOT NULL DEFAULT 0,
  unique_users            INTEGER NOT NULL DEFAULT 0,
  unique_chats            INTEGER NOT NULL DEFAULT 0,
  fallback_count          INTEGER NOT NULL DEFAULT 0,
  fallback_success_count  INTEGER NOT NULL DEFAULT 0,
  fallback_affected_users INTEGER NOT NULL DEFAULT 0,
  avg_queue_duration      INTEGER NOT NULL DEFAULT 0,
  avg_prep_duration       INTEGER NOT NULL DEFAULT 0,
  error_type_stats        JSONB   NOT NULL DEFAULT '{}'::jsonb,
  created_at              TIMESTAMPTZ DEFAULT NOW(),
  updated_at              TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_monitoring_daily_stats_stat_date ON monitoring_daily_stats(stat_date DESC);
```

核心 RPC：
- `aggregate_hourly_stats(p_hour_start, p_hour_end)` — 扫描 `message_processing_records` 返回一行聚合结果
- `aggregate_daily_stats(p_day_start, p_day_end)` — 同上，按天
- `get_dashboard_overview_stats` / `get_dashboard_fallback_stats` / `get_dashboard_daily_trend` /
  `get_dashboard_hourly_trend` / `get_dashboard_minute_trend` / `get_dashboard_scenario_stats` /
  `get_dashboard_tool_stats`

---

## 定时任务

| 服务 | Cron | 时区 | 任务 |
|------|------|------|------|
| AnalyticsMaintenanceService | `5 * * * *` | Asia/Shanghai | 小时统计聚合（startup 回填 3h / cron 回填 14d） |
| AnalyticsMaintenanceService | `10 0 * * *` | Asia/Shanghai | 日统计聚合（startup 回填 7d / cron 回填 30d） |
| AnalyticsAlertService | `*/5 * * * *` | 默认 | 业务指标告警评估（成功率 / 平均耗时 / 队列 / 错误率） |
| DataCleanupService | `0 3 * * *` | Asia/Shanghai | 分层清理 |

环境变量（保留天数）：

| 变量 | 默认值 | 动作 |
|------|--------|------|
| `DATA_CLEANUP_PROCESSING_DAYS` | 90 | 删除过期处理流水 |
| `DATA_CLEANUP_AGENT_INVOCATION_DAYS` | 跟随处理流水 | 回合快照按 `created_at`、HTTP 调用按 `started_at` 到期，两表合计受同一批量上限约束 |
| `DATA_CLEANUP_ERROR_LOGS_DAYS` | 跟随处理流水 | 删除过期错误日志 |
| `DATA_CLEANUP_MONITORING_STATS_DAYS` | 跟随处理流水 | 清理小时与日投影 |

聊天消息和用户活动永久保留。

---

## 故障恢复

### 场景 1：应用实例重启

- `MessageTrackingService.onModuleInit` 仅打印日志，不再加载内存快照。
- `AnalyticsMaintenanceService.onModuleInit` 触发 `catchUpHourlyStats('startup')` 与
  `catchUpDailyStats('startup')`，补齐最近 3 小时 / 7 天缺失窗口。
- `DataCleanupService.onModuleInit` 立即执行一次 `timeoutStuckProcessingRecords`，
  把上次运行遗留的 `processing` 记录（>30 min）置为 `timeout`，避免 activeRequests 被永久占用。

### 场景 2：Redis 不可用

- `incrementActiveRequests` 抛错被捕获，仅记录 warn，不阻塞主流程。
- Dashboard 队列面板会显示 0；主数据仍由 Supabase 提供。
- peak 值不会在本轮更新，Redis 恢复后从新峰值继续累积。

### 场景 3：Supabase 写入失败

- 收尾事务失败时，`saveRecordToDatabase` 默认最多尝试 3 次，沿用原调用 ID，避免重复记一次 HTTP 请求。
- 重试耗尽时记录错误并触发 `message_processing_terminal_persist_failed` 告警。流水可能停在 `processing`，小时与日聚合只能使用已提交的数据。排查缺失原文时先核对这条告警。[终态写入与告警](../../src/biz/monitoring/services/tracking/message-tracking.service.ts)

### 场景 4：聚合 RPC 失败

- `aggregateSingleHour` 抛错 → `AnalyticsMaintenanceService` 通过
  `IncidentReporterService.notifyAsync`（code=`cron.job_failed`）上报飞书告警。
- 下次 cron 或应用重启会重新补齐缺失窗口（回填窗口会自动延伸至最早允许小时）。

---

## 性能与成本

### Supabase 资源估算（约 300 条消息/天）

| 对象 | 行数 | 平均大小 | 30 天占用 |
|------|------|----------|-----------|
| `monitoring_error_logs` | 波动 | 1 KB | <1 MB |
| `monitoring_hourly_stats` | 约 720/30 天 | ~500 B | ~360 KB |
| `monitoring_daily_stats` | 30/30 天 | ~500 B | ~15 KB |
| `user_activity` | 波动 | <1 KB | <5 MB |

11 月 17 日至 24 日的旧格式生产样本中，4,860 条回合快照的四个正文与版本字段合计 455.3 MiB。联合迁移后，单次 HTTP 的请求与响应按字节另存，容量估算需要重新采样。[升级前的采样记录](https://github.com/huajune/cake-agent-runtime/blob/abd6fa4d20974fd844a59da2de36ca0959e3a5ce/docs/technical/runtime-storage-followup-2026-11-24.md)

统计首字延迟读主流水的 `ttft_ms`，时间过滤使用 `received_at`，工具统计读 `tool_calls`。列表和统计都无需展开模型原文。

### Redis 命令估算

| 操作 | 次数/消息 |
|------|-----------|
| `INCRBY monitoring:active_requests` | 2 (接收 +1 / 终态 -1) |
| `GET monitoring:active_requests` | Dashboard 每次刷新 1 |
| `GET/SET monitoring:peak_active_requests` | 接收时 1（若突破峰值） |

按 300 消息/天 × 3 次 ≈ 900 命令/天，远低于 Upstash 免费额度（10,000/天）。

### 优化建议

1. **热路径预聚合**：`today` 仍对 `message_processing_records` 直查，若 TPS 升高可启用分钟聚合（`get_dashboard_minute_trend` 已准备好）。
2. **投影窗口**：启动回填上限可配置（目前硬编码），生产环境如果长时间离线建议上调 cron 上限（14d/30d）再人工触发。

---

## 相关文档

- [Agent Runtime 架构](./agent-runtime-architecture.md)
- [消息服务架构](./message-service-architecture.md)
- [Redis Key 设计与使用说明](../db/redis-schema.md)
- [飞书通知系统](../infrastructure/feishu-alert-system.md)
- [人工告警触发场景清单](../infrastructure/human-alert-triggers.md)

---

**维护者**：DuLiDay Team
