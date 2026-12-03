# 人工告警触发场景清单

> 当前所有触发飞书告警的代码点。底层统一走 `AlertNotifierService.sendAlert` /
> `OpsNotifierService` / `ConversationRiskNotifierService` / `OnboardFollowupNotifierService`，
> 由 `IncidentReporterService` 与 `InterventionService` 等做编排，最终落到飞书机器人卡片。
>
> 配套查阅：
>
> - 飞书群组与 webhook 配置：[feishu-alert-system.md](./feishu-alert-system.md)
> - 按目标群组聚合的简表：[feishu-alert-system.md](./feishu-alert-system.md) 的「通知分布」
> - Tool gate、Runner handoff、底账和幂等：[handoff-gate-and-intervention-pipeline.md](../architecture/handoff-gate-and-intervention-pipeline.md)

## 人工介入路径对比

| 触发器                  | 是否短路 Agent                     | 本轮是否回复候选人           | 暂停托管/告警执行方式                            |
| ----------------------- | ---------------------------------- | ---------------------------- | ------------------------------------------------ |
| `request_handoff` 工具  | ✅ `shortCircuited` 立即结束 loop  | ❌                           | Runner 最终 outcome 提交后统一写底账、暂停和告警 |
| Tool gate hard-reject   | ✅ `shortCircuited + gateRejected` | ❌                           | Runner 确定性分类为 handoff 后统一提交           |
| `raise_risk_alert` 工具 | ❌ Agent 可继续生成安抚回复        | ✅（投递成功后再提交副作用） | `reply` outcome 投递成功后统一暂停和告警         |
| Input risk intercept    | ✅ 生成前拦截                      | ❌                           | Runner/Outcome 统一提交暂停和告警                |

飞书任务开启后，每次有效提交人工介入都独立创建一条任务，记录本次候选人、会话、原因、负责人及跟进时间；同一会话、同一岗位、同一分钟再次命中也各建一条，不合并到旧任务或追加评论（2026-09-24 裁定）。每次提交使用独立创建标识，仅该次请求的网络重试复用标识，避免响应丢失后重复建单。原有介入提交条件及测试会话过滤仍适用。

---

## 一、对话风险类（人工接管会话）

> 路径：Runner 声明 side-effect intent → 渠道确认最终回合 → `TurnOutcomeInterventionService.commit` → 按意图执行既有判重/冷却 → `InterventionService.dispatch` → 暂停托管 + 飞书人工介入卡。

### 1. Input 守卫前置拦截

- **位置**：[risk-intercept.service.ts](../../src/agent/guardrail/input/risk-intercept.service.ts)
- **位置（语义判定）**：[semantic-risk-screen.service.ts](../../src/agent/guardrail/input/semantic-risk-screen.service.ts)，由 [input-guard.service.ts](../../src/agent/guardrail/input/input-guard.service.ts) 按 `INPUT_SEMANTIC_GUARD_MODE` 编排
- **来源**：`guardrail.source=input_guardrail`；风险意图 `source=regex_intercept`（关键词规则）或 `source=semantic_intercept`（Jev 语义判定），底账 `origin` 均为 `input_guardrail`
- **条件**：`off`/`shadow` 档为用户消息命中高置信关键词正则（包括辱骂、投诉/举报、面试结果追问、明确转人工请求、残障披露）；`enforce` 档为 Jev 对任一类风险打分 ≥ 阈值（默认 0.7），Jev 超时或报错时退回关键词正则
- **暂停时长**：所有人工介入统一进入「临时禁止托管」，次日零点（Asia/Shanghai）自动恢复，包括面试结果追问、入职流程对接、门店自招/已面试通过和在职事务（2026-10-10 用户调整）。面试后业务仍交给真人；手动永久禁止和候选人黑名单命中仍为永久暂停。
- **效果**：Runner 收敛为 `handoff`（`guardrail.phase=inbound`）；Replay 定局后通过既有 `conversation_risk` 意图暂停托管 + 发卡，不另加 `general_handoff`。现役事件为 `inbound_guardrail_handoff`，旧 `inbound_guardrail_block` 仅历史读取兼容

### 2. Agent 主动告警（`raise_risk_alert` 工具）

- **位置**：[raise-risk-alert.tool.ts](../../src/tools/raise-risk-alert.tool.ts)
- **来源**：Agent 工具调用
- **条件**：LLM 在推理中识别到 `abuse / complaint_risk / escalation`
- **效果**：Agent 仍输出共情/安抚话术，dispatch 异步暂停托管 + 发卡

### 3. 转人工短路（`request_handoff` 工具）

- **位置**：[request-handoff.tool.ts](../../src/tools/request-handoff.tool.ts)、通用短路：[generator.agent.ts](../../src/agent/generator/generator.agent.ts)、终态分类：[turn-outcome.ts](../../src/agent/runner/turn-outcome.ts)
- **来源**：Agent 工具调用
- **条件**：面试 / 入职跟进阶段需人工，原因码：
  - `cannot_find_store`
  - `no_reception`
  - `booking_conflict`
  - `onboarding_paperwork`
  - `interview_result_inquiry`
  - `modify_appointment`
  - `self_recruited_or_completed`
  - `other`
- **效果**：工具返回 `shortCircuited: true`，runtime 结束本轮 loop；Runner 将本轮分类为 `handoff`，渠道不发送候选人回复，并由统一副作用出口写转人工底账、暂停托管和发送飞书告警。

### 4. Tool gate hard-reject

- **位置**：[tool-call-analysis.ts](../../src/agent/generator/tool-call-analysis.ts)、[turn-outcome.ts](../../src/agent/runner/turn-outcome.ts)
- **来源**：报名 provenance gate、改约工单归属 gate 等白名单安全门禁
- **条件**：业务工具返回 `shortCircuited: true + gateRejected: true`
- **效果**：不依赖模型再次调用 `request_handoff`，Runner 直接收敛为 handoff；完整机制见 [Gate 拒绝与人工介入流水线](../architecture/handoff-gate-and-intervention-pipeline.md)。

---

## 二、消息处理链路异常（候选人无响应风险）

> 路径：`AlertNotifierService.sendAlert`，标注 `requiresHumanIntervention: true`

### 5. Agent / 消息管道处理失败

- **位置**：[message-processing-failure.service.ts:102](../../src/channels/wecom/message/application/message-processing-failure.service.ts#L102)
- **code**：`agent.invoke_failed` 或 `message.processing_failed`
- **条件**：发送降级回复前的告警（非投递错误）

### 6. 降级回复也失败（CRITICAL）

- **位置**：[message-processing-failure.service.ts:216](../../src/channels/wecom/message/application/message-processing-failure.service.ts#L216)
- **code**：`message.delivery_failed`
- **条件**：用户彻底收不到任何回复

### 7. Agent 主动降级（`isFallback`）

- **位置**：[message-processing-failure.service.ts:301](../../src/channels/wecom/message/application/message-processing-failure.service.ts#L301)
- **code**：`agent.fallback_required`
- **触发链路**：[reply-workflow.service.ts:348](../../src/channels/wecom/message/application/reply-workflow.service.ts#L348) → `sendFallbackAlert`

---

## 三、Agent 安全与守卫告警

### 8. Prompt 注入检测

- **位置**：[input-guard.service.ts](../../src/agent/guardrail/input/input-guard.service.ts)
- **code**：`prompt_injection`
- **条件**：用户输入命中 prompt injection 检测；消息不直接拦截，Prompt 防线追加 system suffix

### 9. Output P0 确定性规则命中

- **位置**：[hard-rules.service.ts](../../src/agent/guardrail/output/rules/hard-rules.service.ts)
- **code**：`output_guardrail_p0_intercepted`
- **条件**：P0 hard rule 命中；首版不可发送，Runner 可能经一次有界修复后放行，也可能最终拦截

### 10. 调试接口异常

- **位置**：[agent.controller.ts:81](../../src/agent/agent.controller.ts#L81)
- **code**：`agent.debug_chat_failed`
- **条件**：`/agent/debug-chat` 接口异常

---

## 四、业务指标周期性告警（cron 5 分钟）

> [analytics-alert.service.ts:84](../../src/biz/monitoring/services/alerts/analytics-alert.service.ts#L84)
> → `BusinessMetricRuleEngine` 评估，阈值由 Supabase `hosting_config` 动态读取，每条 30 分钟节流。

### 12. 成功率（`success-rate`）

- **WARNING**：低于 `successRateCritical + 10`（默认 90%）
- **CRITICAL**：低于 `successRateCritical`（默认 80%）

### 13. 平均响应时间（`avg-duration`）

- **WARNING**：超过 `avgDurationCritical * 0.7`（默认 42s）
- **CRITICAL**：超过 `avgDurationCritical`（默认 60s）

### 14. 在途请求队列（`queue-depth`）

- **WARNING**：超过阈值/2（默认 10）
- **CRITICAL**：超过阈值（默认 20）

### 15. 错误率（`error-rate`）

- **WARNING**：近 1h 错误数超过 `errorRateCritical * 0.7` 向下取整（默认 7/h）
- **CRITICAL**：超过阈值（默认 10/h）

---

## 五、群任务（Bull Queue）

### 14. job 重试耗尽

- **位置**：[group-task.processor.ts:127](../../src/biz/group-task/queue/group-task.processor.ts#L127)
- **code**：`group_task.<jobName>_exhausted`

### 15. 未解析到任何目标群

- **位置**：[group-task.processor.ts:193](../../src/biz/group-task/queue/group-task.processor.ts#L193)
- **code**：`group_task.no_groups_resolved`
- **条件**：plan 阶段 `resolveGroups` 返回空（多半是 token 失效 / room label 缺失 / 缓存污染）

### 16. summarize 阶段汇总卡发送失败

- **位置**：[group-task.processor.ts:509](../../src/biz/group-task/queue/group-task.processor.ts#L509)
- **code**：`group_task.summary_failed`

### 17. 整次执行零成功

- **位置**：[group-task.processor.ts:531](../../src/biz/group-task/queue/group-task.processor.ts#L531)
- **code**：`group_task.all_skipped`（全跳过）或 `group_task.total_failure`（全失败）

### 18. 飞书运营汇总卡发送失败

- **位置**：[notification-sender.service.ts:218](../../src/biz/group-task/services/notification-sender.service.ts#L218)
- **code**：`group_task.feishu_report_failed`

### 19. 飞书运营预览卡发送失败

- **位置**：[notification-sender.service.ts:280](../../src/biz/group-task/services/notification-sender.service.ts#L280)
- **code**：`group_task.feishu_preview_failed`

---

## 六、定时任务失败

> 统一使用 `cron.job_failed` code

### 20. Supabase keep-alive ping 失败（WARNING）

- **位置**：[supabase.service.ts:102](../../src/infra/supabase/supabase.service.ts#L102)
- **频率**：每天 1 次

### 21. 业务指标检查 cron 自身失败

- **位置**：[analytics-alert.service.ts:109](../../src/biz/monitoring/services/alerts/analytics-alert.service.ts#L109)

### 22. 小时统计聚合失败

- **位置**：[analytics-maintenance.service.ts:171](../../src/biz/monitoring/services/maintenance/analytics-maintenance.service.ts#L171)

### 23. 日统计聚合失败

- **位置**：[analytics-maintenance.service.ts:305](../../src/biz/monitoring/services/maintenance/analytics-maintenance.service.ts#L305)

### 24. 数据清理 cron 失败

- **位置**：[data-cleanup.service.ts:299](../../src/biz/monitoring/services/cleanup/data-cleanup.service.ts#L299)

### 25. 聊天记录飞书同步失败

- **位置**：[chat-record.service.ts:107](../../src/biz/feishu-sync/chat-record.service.ts#L107)

### 26. 飞书多维表格同步失败

- **位置**：[bitable-sync.service.ts:166](../../src/biz/feishu-sync/bitable-sync.service.ts#L166)

---

## 七、运营提醒（`OpsNotifierService`）

### 27. 候选群全部满员

- **位置**：[invite-to-group.tool.ts:142](../../src/tools/invite-to-group.tool.ts#L142) / [:263](../../src/tools/invite-to-group.tool.ts#L263)
- **方法**：`sendGroupFullAlert`
- **条件**：拉群时所在城市/行业候选群全部满员

---

## 八、进程级 / HTTP 级兜底

### 28. 未捕获异常（CRITICAL）

- **位置**：[process-exception-monitor.service.ts:37](../../src/observability/runtime/process-exception-monitor.service.ts#L37)
- **code**：`system.process_uncaught_exception`
- **条件**：进程层 `uncaughtException`

### 29. 未处理 Promise 拒绝（CRITICAL）

- **位置**：[process-exception-monitor.service.ts:59](../../src/observability/runtime/process-exception-monitor.service.ts#L59)
- **code**：`system.process_unhandled_rejection`
- **条件**：进程层 `unhandledRejection`

### 30. HTTP 5xx

- **位置**：[http-exception.filter.ts:85](../../src/infra/server/response/filters/http-exception.filter.ts#L85)
- **code**：`server.http_exception`
- **条件**：任意 HTTP 5xx 抛出

---

## 九、子系统错误阈值

### 31. Vision 描述连续失败（WARNING）

- **位置**：[image-description.service.ts:87](../../src/channels/wecom/message/application/image-description.service.ts#L87)
- **条件**：图片/表情描述连续失败达到 `ALERT_THRESHOLD`

---

## 节流与环境策略

- 走 `AlertNotifierService` 的告警按 `dedupe.key`（缺省退化为 `code`）在
  `ALERT_THROTTLE.WINDOW_MS / MAX_COUNT` 内做去重。
- `AnalyticsAlertService` 在去重之上另有 `alertIntervalMinutes`（默认 30 分钟）的最小间隔。
- 非生产环境默认不发，需显式设置 `FEISHU_ALERT_ALLOW_NON_PROD=true` 才打开。

## 关联但非"告警"的通知

- **面试预约结果通知** [duliday-interview-booking.tool.ts:715](../../src/tools/duliday-interview-booking.tool.ts#L715)：
  走 `PrivateChatMonitorNotifierService`，成功/失败都发；失败时同步暂停托管，
  但定位是"结果通知卡"而非告警。
