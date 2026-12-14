# 测试套件架构

[测试套件](../../src/biz/test-suite/)把输入样本、执行结果和评审证据分开存储。操作步骤见[测试指南](../guides/test-suite-guide.md)，质量判据见[评估口径](agent-quality-evaluation.md)。

## 执行路径

[控制器](../../src/biz/test-suite/test-suite.controller.ts)以 `/test-suite` 为前缀。下表列出各路径的主要接口。参数和校验见[单条与批量 DTO](../../src/biz/test-suite/dto/test-chat.dto.ts)、[对话 DTO](../../src/biz/test-suite/dto/conversation-test.dto.ts)。

| 路径 | 入口 | 执行与证据 |
| --- | --- | --- |
| 非流式单条 | `POST /chat` | [TestExecutionService](../../src/biz/test-suite/services/test-execution.service.ts) 调 `invokeReviewed`，包含出站审查。需要记忆验证时在回合收尾后读取状态。 |
| 流式对话 | `POST /chat/stream`、`POST /chat/ai-stream` | 测试服务调 `stream`。增量事件由[流式服务](../../src/biz/test-suite/services/test-suite-streaming.service.ts)处理，生成器在结束时触发记忆收尾。 |
| 独立场景 | `POST /batch/submit`、`POST /batches/import-from-feishu` | 前者校验身份并准备执行记录，后者按 `executeImmediately` 决定是否入队。Bull worker 执行单条场景。 |
| 快速建批 | `POST /batches/quick-create` | [导入服务](../../src/biz/test-suite/services/test-import.service.ts)按 `testType` 分流。`scenario` 读测试集，`conversation` 读验证集。 |
| 多轮回放 | `POST /conversations/:sourceId/execute`、`POST /conversations/batch/:batchId/execute` | [ConversationTestService](../../src/biz/test-suite/services/conversation-test.service.ts)逐轮调用 `invoke`，使用样本历史，显式执行回合收尾。 |

`AgentRunnerService.invoke` 直接转给生成器。只有经过 `invokeReviewed` 的测试入口才包含 Runner 的出站审查与修复。企微主聊的入站预检、渠道重放、实际投递与介入提交要沿 `runInboundTurn` 和渠道工作流验证。[Runner](../../src/agent/runner/agent-runner.service.ts) · [入口比较](../workflows/agent-call-chain-comparison.md)

## 场景批次与队列

1. [TestSuiteQueueService](../../src/biz/test-suite/services/test-suite-queue.service.ts)校验独立用例，创建批次与待执行记录。准备好的任务全部入队后才把批次改为 `running`。准备失败会取消批次。
2. [TestSuiteProcessor](../../src/biz/test-suite/test-suite.processor.ts)检查批次状态，再执行场景。并发数由 `TEST_SUITE_WORKER_CONCURRENCY` 控制，单任务超时由 `TEST_SUITE_JOB_TIMEOUT_MS` 控制。单条与整批入队的尝试次数分别配置，排障要看具体入口。
3. Redis 缓存进度。worker 从数据库统计实际完成数，达到批次用例数后，将仍在运行的场景批次切到 `reviewing`。评审保存后由[批次服务](../../src/biz/test-suite/services/test-batch.service.ts)更新统计与完成状态。
4. 查进度用 `GET /batches/:id/progress`，查明细用 `GET /batches/:id/executions`。队列状态见 `GET /queue/status`。取消批次不能撤回已经发出的外部请求。

## 对话回放

[对话解析器](../../src/evaluation/conversation-parser.service.ts)拆分历史对话。验证集导入后，快照固定原始对话与来源。不同对话可以并行，同一对话按轮执行。每轮读取样本历史与当前用户消息，使用测试策略并关闭模型降级。

- `GET /conversations/:sourceId/turns` 返回该对话的轮次。执行时先按快照和轮次查已有记录，未指定强制重跑时复用结果。
- `PATCH /conversations/turns/:executionId/review` 写入该轮评审。评审汇总从实际轮次记录计算。飞书回写还需要快照关联的来源记录。
- 新生成的轮次不调用自动相似度评分器。历史分数字段仍参与有分数的批次统计。没有分数时，要看轮次评审与失败原因，不能把空值当作零分。

## 数据与评审

| 记录 | 粒度 | 注意事项 |
| --- | --- | --- |
| [test_batches](../db/database-schema.md#14-test_batches---测试批次) | 一次批次 | 区分场景与对话。场景按用例计，对话统计同时涉及快照和轮次。 |
| [test_conversation_snapshots](../db/database-schema.md#16-test_conversation_snapshots---对话测试数据源) | 一段对话 | `sourceId` 定位快照，`conversation_id` 用于对话标识，飞书记录 ID 用于回写。 |
| [test_executions](../db/database-schema.md#15-test_executions---测试执行记录) | 一条场景或一轮对话 | 保存测试输入、实际回复、工具、耗时、执行状态和评审。多轮通过 `conversation_snapshot_id` 关联。 |

- [状态枚举](../../src/biz/test-suite/enums/test.enum.ts)分别定义批次、执行、对话源和评审状态。`success` 只说明这次执行成功，质量结论看 `review_status`。评审记录保留 `reviewer_source` 和 `reviewed_by`。
- 场景评审使用 `PATCH /executions/:id/review` 或 `PATCH /executions/batch-review`。重新执行单条场景用 `POST /executions/:id/execute`。结果、评审与回写要分别核实。
- 对记忆有前置条件时，用[记忆夹具服务](../../src/biz/test-suite/services/memory-fixture.service.ts)准备隔离身份。`sourceTrace`、`memorySetup`、`memoryAssertions` 和运行后的 `memoryTrace` 见[字段契约](../workflows/badcase-trace-memory-evaluation.md#字段契约)。

## 从反馈追到验证结果

[反馈服务](../../src/biz/test-suite/services/test-feedback.service.ts)接收样本。[策展导入](../../src/biz/test-suite/services/curated-dataset-import.service.ts)与[来源关联](../../src/biz/test-suite/services/lineage-sync.service.ts)维护反馈、聊天和正式数据集的关系。评审后由[回写服务](../../src/biz/test-suite/services/test-write-back.service.ts)同步结果。原问题是否解决按[测试证据汇总](../workflows/badcase-governance-progress.md)判断。

出现分歧时先从[后台批次页](../../web/src/view/test-suite/list/)查批次和执行 ID，再核对数据库评审、飞书记录 ID 和回写响应。[反馈与策展流程](../workflows/feedback-repair-test-validation-v2.md) · [数据库字段](../db/database-schema.md#测试套件表)

[返回文档中心](../README.md) · 更新于 2026-12-14
