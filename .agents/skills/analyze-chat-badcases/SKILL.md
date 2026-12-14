---
name: analyze-chat-badcases
description: 排查 Cake 生产对话、BadCase 与 GoodCase 反馈，按消息定位根因。按需构建脱敏用例、验证真实 Agent 回复或评审测试批次。规则总体效果使用 analyze-guardrail。
---

# Analyze Chat Badcases

先定位用户要求的阶段。分析、修复、测试、正式写入和通知可以分别交付。

## 业务语境

- 招聘 Agent（不要预设细分赛道/目标，让数据说话）
- 失败代价：候选人流失、需要招募经理人工介入

## 数据源

**生产 Supabase 直连**（只读）：

- 使用当前客户端提供的 Supabase `execute_sql`，先核对环境和项目范围，优先按 ID 小范围只读查询。

先用两张主表按 `message_id` 关联：`chat_messages`（完整对话）+ `message_processing_records`（每 turn 主账本）。确认问题 turn 后，再按 `trace_id/message_id` 下钻 `agent_execution_events`、`guardrail_review_records` 等观测附属表；不要把主表当成全部证据。

字段含义见 `references/schema.md`——在 Step 2 读完原始数据后需要参考。
多表职责、关联键、查询模板和缺行语义见 `references/observability-troubleshooting.md`——定位具体 BadCase 根因时必须读取。

**飞书反馈样本池**：

- `BadCase / GoodCase` 是反馈样本池，不是正式测试资产
- 表配置来自 `FEISHU_BITABLE_BADCASE_*` / `FEISHU_BITABLE_GOODCASE_*`
- 常用字段别名见 `src/biz/feishu-sync/bitable-sync.service.ts` 的 `feedbackFieldAliases`
- 按提交时间分析时，优先用 `提交时间 / 创建时间 / 咨询时间` 做时间窗口；如果字段不存在，再用飞书记录元数据的创建时间兜底

**飞书角色分工**：

- `BadCase / GoodCase`：样本池，只保存证据、观察和候选素材
- `测试集 / 验证集` 是正式数据集，仅在写入范围已授权且质量检查通过后幂等导入。
- `资产关联`：内部血缘表，自动记录样本池和正式数据集之间的关联边

不要把样本池里的记录机械搬运成正式数据集，也不要依赖手动勾选字段决定是否入库。

按[反馈修复与验证流程](../../../docs/workflows/feedback-repair-test-validation-v2.md)区分反馈样本池和正式资产。导入须同时满足质量要求与当前写入授权。

涉及排障链路与记忆评测时，必须同时遵循 `docs/workflows/badcase-trace-memory-evaluation.md`：新反馈要带 `messageId / traceId / sourceTrace`，正式测试资产要带 `sourceTrace / memorySetup / memoryAssertions`，存量数据缺失时先回填再重跑。

## 执行步骤

### 授权与检查点

- 用户只要求分析/诊断时，停在报告和修复建议，不自动改代码、入库或运行测试。
- 修复并验证时按范围生成草稿、运行定向测试并评审。触发测试前确认环境和连带的飞书、数据库或真实消息副作用。
- 正式资产导入、飞书回写、生产同步与外发按当前授权逐项执行。已有明确授权可直接使用，文档里的历史授权不生效。
- 超出授权、ID 语义冲突、批量删除、未脱敏或证据不足时停下相应写入。其他已授权工作可继续。

### Step 0. 选择入口

先判断用户要分析的是哪类来源：

- 用户说"昨天/今天提交的 badcase"、"反馈验证 SOP"、"反馈样本"、"BadCase 表"：走飞书反馈样本池入口，按用户指定时间窗口读取 `BadCase`，必要时同步读取相关 `GoodCase`
- 用户说"最近聊天"、"生产对话抽样"、"抽查最近 N 个候选人"：走生产 Supabase 抽样入口
- 用户没有说清楚来源但提到"提交"或"反馈"：默认走飞书反馈样本池入口，不要退回随机抽样生产对话

时间窗口必须明确写成绝对日期。例如当前日期是 2026-04-23 时，"昨天和今天"应解释为 2026-04-22 00:00:00 到 2026-04-23 23:59:59（使用用户本地时区）。

### Step 1A. 飞书反馈样本池读取

读取 `BadCase` 表中指定时间窗口内提交的记录，整理为统一样本结构：

- `badcaseId`: 优先取 `问题ID / 用例名称 / record_id`
- `submittedAt`: `提交时间 / 创建时间 / 咨询时间`
- `category`: `问题原因 / 分类 / 错误分类`（Web 新反馈优先写 `问题原因`，历史记录兼容旧列）
- `status`: `状态`
- `priority`: `优先级`
- `source`: `来源`
- `chatId`: `chatId / 会话ID`，没有独立字段时从备注里的 `chatId:` 提取
- `candidateName / managerName`
- `userMessage`
- `chatHistory`
- `remark`
- `messageId / traceId / sourceTrace`: 优先取独立字段；缺字段时从 `备注` 或 `SourceTrace / 排障Trace` JSON 里解析
- `memorySetup / memoryAssertions`: 只在正式测试资产中使用；样本池如果带了草案，可以作为策展参考，不要直接视为已验证事实

如果记录只有片段、没有完整对话，但有 `chatId`，再回查生产 Supabase 的 `chat_messages` 补齐完整会话；如果没有 `chatId`，只能基于 `chatHistory` 和备注分析，并在报告里标注证据不足。

### Step 1B. 生产对话抽样

默认抽最近 15 个候选人完整对话。用户指定了其他数量就按用户说的。

读取[抽样查询](queries/latest-chats.sql)，将 `:sample_size` 替换为本次样本量。使用项目 Supabase 的 `execute_sql` 工具，客户端可能为工具名添加前缀。

一次 SQL 拿全所有 turn，不要循环调多次。

### Step 2. 分析

按 `chat_id` 把原始行拼成对话流水（user/assistant 交替），然后判断每条对话里 Agent 的表现。

**不预设分析维度**——结合业务语境自己识别问题、自己归类命名。预设维度会让你只看见已知问题、错过真正有价值的新发现。

字段不理解时查 `references/schema.md`，尤其 `anomaly_flags` / `tool_calls` / `memory_snapshot` 这三个 JSONB 字段是判案主要依据。

对每个候选 BadCase 做分层证据下钻，具体顺序见 `references/observability-troubleshooting.md`：

1. 用 `chat_messages + message_processing_records` 锚定问题 turn、`message_id/trace_id` 和主链终态。
2. 按同一 trace 查 `agent_execution_events` 中留存的模型尝试、工具、守卫和异常线索。完整工具调用清单从主流水读取；单条事件需要结合当轮输入、结果和业务回执判断。
3. 涉及出站拦截/改写/静默时查 `guardrail_review_records`；涉及转人工、预约、投递、复聊时再查对应业务观测表。
4. 查 `monitoring_error_logs` 排除观测落库、外部依赖或投递基础设施异常。
5. 确认“模型当时实际收到了什么”时，按处理 ID 查 `message_processing_invocations` 的调用清单，再点读一次调用的 `request_body` 与 `response_body`。旧记录可从 `message_processing_turn_snapshots.request` 查看 Cake 准备的上下文。

报告中的根因必须附 `message_id/trace_id + 表名 + 关键字段`。观测表无行不自动等于“没有执行”：先判断该表是否稀疏、测试流是否隔离、写入是否异步以及是否超出保留期。

### Step 3. 产出分析报告

在对话里直接输出 markdown。模板：

```markdown
# 对话分析报告（chat × N）

## 概要

- 样本范围：{时间范围}
- 总 turn / assistant turn 数 / 失败率 / 平均时延
- 有 anomaly_flags 的 turn 比例
- 有 fallback 的 turn 比例

## 问题分类

### [你自己命名的问题]

- 触发样本：chat_id={xxx}, chat_id={xxx}
- 典型片段（引用 2~3 行对话原文）
- 判断理由
- 修复方向：具体到代码位置 / prompt 段落 / 工具实现

## 整体观察

（对这批样本的整体判断）
```

### Step 4. 与用户对齐

仅在处理优先级或修复方向确实需要用户裁定时提问。

探索式分析不要跳过这步直接改代码——用户可能有你看不到的业务优先级和上线计划。若用户一开始已经点名具体修复内容并明确要求“实现/修复并验证”，该请求本身就是优先级确认，可直接进入 Step 5，但要先复述范围与不可控依赖。

### Step 5. 实施修复

按常规开发流程：

- 先用多表证据把根因定位到 `prompt / stage / tool / data / memory / guardrail / delivery / workflow / observability`，不要只凭最终话术猜代码位置
- Read 相关代码定位问题点
- 改代码 / prompt / 工具实现
- 遵循[工程规范](../../../docs/guides/engineering-standards.md)。
- 招聘口径从[业务规则维护](../maintain-business-rules/SKILL.md)定位到主题与消费者。

### 按需继续

- 需要构建测试样本时读 [Step 6 策展与质量检查](references/curation.md)。先脱敏，再明确动态事实由哪一次工具结果决定。
- 需要执行回归或写入时读 [Step 7–11 验证、导入与回写](references/verification.md) 中对应步骤。区分临时测试、正式资产、飞书回写、生产同步、通知，分别报告结果。
- 只需查询调用流水时读[观测关联键](references/observability-troubleshooting.md)，不要加载整套策展流程。

## 判断边界

**你被期望做**：

- 判断对话好坏（招聘语境 + 业务常识）
- 归类问题模式，自己命名
- 读代码定位、改代码
- 生成测试用例并根据用户反馈迭代

**你不要做**：

- 探索式分析先报告。正式写入核对 Step 7，避免语义覆盖或未授权的删除、禁用和外发。
- 不要把 `BadCase / GoodCase` 当成正式测试资产表，它们只是样本池
- 不要依赖任何手动勾选字段来决定是否进入 `测试集 / 验证集`
- 从 `docs/business-rules/README.md` 查主题，按链接核对实现。
- 不要把 SQL 原始结果直接丢给用户——先按 chat_id 聚合成对话流水再分析
- 不要在任何文件里写 `CAKE_MACHINE_API_TOKEN` 的值
- 批量排查先读流水摘要。定位具体回合后，查 `message_processing_turn_snapshots.request` 看 Cake 准备的上下文。核对供应商实际输入时，先列出该处理 ID 的模型调用，再点读选中调用的 `request_body`。

## 参考文件

- `queries/latest-chats.sql` — 生产对话抽样 SQL，Step 1B 直接用
- `references/schema.md` — 两表字段含义 + anomaly_flags / tool_calls / memory_snapshot JSONB 结构
- `references/test-suite-api.md` — test-suite 端点速查，Step 8/9 用
- `references/test-execution-fixtures.md` — 真实 Agent 测试的来源标记、动态工具 fixture、静默断言与评审口径，Step 6/9 用
- `references/observability-troubleshooting.md` — 生产与 test-suite 的多表证据链、关联键、查询顺序和结论规范，Step 2/5/9 用
- `docs/workflows/feedback-repair-test-validation-v2.md` — 反馈修复测试验证链路 V2，定义样本池、正式测试资产和血缘关系边界
