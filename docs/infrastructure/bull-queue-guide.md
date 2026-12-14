# Bull 队列与排障

先确认是哪条业务链、哪个环境和哪个任务。队列状态反映 worker 的执行进度。外部动作是否成功，还要看业务回执。

## 队列与责任

| 队列 | 处理什么 | 从哪里排查 |
| --- | --- | --- |
| `message-merge` | 企微消息聚合与会话串行处理 | [静默窗口、待处理消息与会话锁](../workflows/wecom-message-dataflow.md#22-静默聚合与处理锁) · [回合恢复](../../src/biz/reply-execution/README.md) |
| `memory-consolidation` | 按咨询间隙调度闲置沉淀 | [调度器](../../src/memory/long-term/consolidation-scheduler.service.ts) · [沉淀处理](../../src/memory/long-term/consolidation.processor.ts) |
| `test-suite` | 并行执行独立场景 | [批次与 worker](../architecture/test-suite-architecture.md#场景批次与队列) · [测试指南](../guides/test-suite-guide.md) |
| `group-task` | 群通知计划、准备、发送与汇总 | [群任务流程](../architecture/group-task-pipeline.md) · [发送处理器](../../src/biz/group-task/queue/group-task.processor.ts) |
| `reengagement` | 到期复核并处理主动跟进 | [复聊处理器](../../src/agent/reengagement/follow-up.processor.ts) · [触达底账](../../src/agent/reengagement/touch-ledger.service.ts) |
| `critical-ops-events`、`intervention-tasks`、`reengagement-commands` | 恢复运营事件、介入任务、复聊调度命令 | [关键写入恢复](#关键写入恢复) |

## 连接与重试

- [Bull 模块](../../src/infra/queue/bull.module.ts)负责 Redis TCP 连接。先核对目标环境、队列前缀和 TCP 配置。REST 缓存读写正常，仍需单独验证队列连接。[本地配置](../guides/development-guide.md#启动服务)
- [队列策略](../../src/infra/queue/queue-policy.ts)给出默认尝试次数、退避、任务保留和 worker 锁参数。具体队列和任务可以覆盖默认值。`attempts` 包含第一次执行。锁过期后的 `stalled` 恢复有单独的[预算](../../src/infra/config/constants/runtime-retry.constants.ts)。
- Bull 的 worker 锁用于领取和续租任务。应用侧[业务租约](../../src/infra/queue/redis-lease.service.ts)用于约束同一会话、账号或定时任务的执行权。两者都无法撤回已发出的远端请求。
- 关键写入的退避策略用于可重复的本地落库或命令。报名、邀请和消息发送先看[重试边界](../architecture/runtime-retry-boundaries.md)。结果未知时核实原请求，避免重复触达。

## 常见现象

| 现象 | 先查 | 如何处理 |
| --- | --- | --- |
| 持续 `waiting` | 生产者与消费者的环境和前缀、worker 是否启动、连接和可用槽位 | 测试套件还要检查批次是否已进入 `running`。并发 worker 的阻塞连接应独立，见[注册实现](../../src/biz/test-suite/test-suite.processor.ts)。 |
| 长时间 `delayed` | 静默窗口、定时触达时间、退避、会话锁和发送间隔 | 先核对计划时间与后续输入。复聊和沉淀到期还会复核业务条件。 |
| 出现 `stalled` | 进程重启、连接中断、锁续期和任务是否已经派发 | 根据原任务和回执确定恢复范围。查明原因前保留失败证据。 |
| 群发送显示失败或待核对 | `execId`、群、场次、原任务的 `sendAttempted` 和各段结果 | 已有发送尝试时先核实实际接收。部分成功或结果未知不能重新发送整组。[独立任务边界](../architecture/runtime-capabilities.md#群任务与复聊) |
| 测试进度与页面不一致 | `GET /test-suite/queue/status`、批次执行记录和评审状态 | 进度缓存只用于展示进度。批次完成核实数据库记录，反馈结案另查两侧评审。 |

排障记录保留环境、队列、任务 ID、时间、尝试次数和业务回执。任务完全失败时按[失败告警](../../src/infra/queue/queue-failure.service.ts)追踪。手工清理或重试前先判断原任务是否仍有未完成的业务义务。

## 定时任务与租约

[定时任务执行器](../../src/infra/queue/cron-runner.service.ts)在 Redis 记录开始、完成和失败，保留 90 天。启动时首次观察只记基线，以后发现错过轮次会告警，需人工核实是否补跑。群任务只在生产环境检查，按各自工作日计算。

[业务租约](../../src/infra/queue/redis-lease.service.ts)按持有者令牌原子续期和释放。会话处理与补账共用 `wecom:message:lock:{chatId}`，环境前缀由 Redis 服务添加。每次翻页或外部写入前检查时间、行数和租约。Redis 出错或丢失租约就停止下一次写入，已有 HTTP 请求等待结束后再释放。

| 每轮用时上限均为 10 分钟 | 范围与排查重点 |
| --- | --- |
| [运营日报](../../src/biz/ops-events/crons/ops-daily-report.cron.ts) | 最多 200 行，外部写入每批最多 100 行。发生部分失败时先核对实际写入。 |
| [聊天同步](../../src/biz/feishu-sync/chat-record.service.ts) | 最多 1,000 个会话，外部写入每批最多 100 行。已有记录索引超过 10,000 行时停止，避免凭不完整索引重复创建。 |
| [海绵状态轮询](../../src/biz/ops-events/crons/sponge-status-poll.cron.ts) | 每轮最多 100 条报名，按 `(report_date,id)` 先读同日余量，再补后续日期。检查 Redis 游标，处理不完整时保留原游标，末页清空。按企业和本页精确业务键核对通过事件。[分页查询对照](../db/database-schema.md#查询计划对照) |

## 关键写入恢复

[关键写入配置](../../src/infra/queue/queue-policy.ts)允许合计 5 次尝试，失败后指数退避。完成记录在 7 天内最多保留 1,000 条，失败记录保留待核对。

| 入口 | 失败时怎么处理 |
| --- | --- |
| `critical-ops-events` | 用原业务键和发生时间补报名、取消、改约或面试通过事件。数据库与队列都不可用时查 `ops.critical_event_not_durable`，按[运营事件补账](../architecture/runtime-capabilities.md#运营事件补账)核对，避免重复执行业务动作。 |
| `intervention-tasks` | 飞书任务准备阶段可重试。已记 `dispatchStartedAt` 但没有 `taskGuid` 时，用内容、`clientToken` 和发出时间核实。已创建就补记编号，保留发出标记。报名失败后的暂停托管以实际回执为准。 |
| `reengagement-commands` | 调度、撤销和活跃时间写入失败可重试。撤销只作用于命令创建时确定的截止时间以内，补记活跃时间取最大值，防止覆盖新状态。 |

[Redis 键与过期时间](../db/redis-schema.md) · [重试边界](../architecture/runtime-retry-boundaries.md) · 更新于 2026-12-14
