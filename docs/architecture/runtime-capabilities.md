# 运行能力与恢复边界

已进入执行档的主聊需要保护原输入、外部动作与分段投递结果。群任务和复聊各自负责恢复。排查时先确定动作归属，再查持久记录和实际回执。

| 能力           | 所有者                                       | 保证与边界                                                                                     |
| -------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 工具动作声明   | `tools/tool-contracts.ts`                    | 效果、重放、时效、次数和门禁均由契约声明；未声明的动态工具不能注册                             |
| 业务重复报名   | 报名/预检工具与预约快照                      | 复用已有工单回执；跨账号、不同岗位及查不到的情况分别表达                                       |
| 持久执行纪律   | `biz/action-execution`                       | 同意图先登记再派发；未知不重做；成功与本地同步分别记账                                         |
| 输入归属与回复 | `biz/reply-execution`、企微消息处理与投递    | `execute` 登记输入归属，保存待发分段。恢复时核对原请求的受理凭证，各模式均按消息 ID 确认输入。 |
| 生成与重试保护 | `llm/tool-replay-fence.ts`、Runner/Generator | 异常保留最小动作证据；已成功或未决动作不因上层重跑再次执行                                     |
| 候选人进度     | `biz/candidate-progress`                     | 工单事实按人共享，聊天状态按聊天隔离；无证据即 unknown；窗口先比较再评审                       |
| 当前行动许可   | `biz/action-permit`                          | 入站、worker、生成前和实际派发前各自检查当前许可                                               |
| 后台任务       | `infra/queue`                                | 持有者令牌租约、有界等待、共用队列参数及用尽告警                                               |

## 外部动作与恢复

排查报名、取消、改约、邀请和主聊分段投递时，先确认企业、账号、会话与原始输入。再按动作 ID 和原派发尝试查[动作表与回执表](../db/database-schema.md#回复执行与外部动作)。群任务和复聊另查[独立任务](#群任务与复聊)。

- **当前结论**　`agent_action_records` 每个动作一行。`status`、`result`、`evidence` 表示当前采信的结果与依据。`previous_action_id` 关联同一企业和资源上的前次动作。取消与改约共用工单资源。
- **每次回执**　`agent_action_evidence` 按企业、动作、尝试和回执摘要留证。同次派发可以有多份回执。核实预约要看主表采信的结果与原恢复信息，不能用最后到达的回执覆盖原结论。
- **执行权**　`claim` 生成派发身份。核实接管只变更 owner 和 fence，`settle` 仍要提交原 `dispatchAttemptId`。其他尝试的回执只留证。[执行器](../../src/biz/action-execution/action-executor.service.ts) · [仓储](../../src/biz/action-execution/action-records.repository.ts) · [派发身份测试](../../tests/biz/action-execution/action-attempt-contract.postgres.sql)

### 状态及恢复入口

| 状态                 | 恢复行为                                                               |
| -------------------- | ---------------------------------------------------------------------- |
| registered           | 尚未调用外部，可取消或领取。不会由扫描器擅自开始业务动作               |
| executing / unknown  | 查询或接受可靠回调。租约过期只授予核实权，不能再次派发                 |
| succeeded / pending  | 外部已成功，只补本地状态。不能把补账失败展示为业务失败                 |
| succeeded / complete | 读取原结果，不再派发                                                   |
| failed               | 必须有“本次请求未生效且已终止”的证据。只有显式可重试的失败才能重新领取 |
| cancelled            | 只允许取消未派发动作，不得复活                                         |

超时、进程退出或保存回执失败都不能证明外部调用失败。海绵受理报名却没有返回工单号时，执行档保留未知状态并拦住同一资源的重复提交。当前有工单、群成员已存在、邀请卡获受理，也不能单独证明某次超时请求的最终结果。

[恢复任务](../../src/biz/action-execution/action-recovery.service.ts)每分钟最多领取 25 条，整轮限时 30 秒，单次只读查询限时 5 秒。默认从原 `occurredAt` 起最多自动核实 24 小时、尝试 6 次，重试不刷新期限。超出预算仍可接收原尝试的可信证据。晚到回调核对企业、账号、聊天、请求号、文本类型和正文，已确认输入的回合不会因此重启或重发。

### 运营事件补账

外部成功时，需同步的动作先记 `local_sync=pending`。只补本地事实，不重新报名、发消息或邀请。[分段回复](../../src/biz/reply-execution/README.md#发一段文本要等几次数据库)在保存受理凭证时完成该段，岗位记忆和跟进由整轮收尾。

[运营事件服务](../../src/biz/ops-events/services/action-ops-event.service.ts)按原 `occurredAt`、原工单号和派发前保存的 `recovery.opsEventPayload` 补账。重试跨天仍计入原报表日。

| 动作             | 事件                         | 保留的业务幂等键                           |
| ---------------- | ---------------------------- | ------------------------------------------ |
| `sponge.booking` | `booking.succeeded`          | 原工单编号                                 |
| `sponge.cancel`  | `booking.canceled`           | `工单编号:canceled`                        |
| `sponge.modify`  | `booking.interview_modified` | `工单编号:interview_modified:本次改约指定的新面试时间` |

- 数据库确认写入、确认重复或[关键写入队列](../infrastructure/bull-queue-guide.md#关键写入恢复)确认接收后才算持久化。两个通道都失败时保持待补账。进群结果通过 `enrich_booking_invite_event` 只补原报名的邀请信息，保留已知终态、原时间和计数。[查询计划对照](../db/database-schema.md#查询计划对照)
- 后台与在线处理共用会话租约。补写工单时 `apply_active_booking_projection` 在候选人共享行上核对事件版本，保留较新的改约、其他工单和取消标记。过期动作不能恢复已取消的工单。[进度与版本](../../src/biz/candidate-progress/README.md)
- 补写表单、身份与邀请时校验旧值和缓存代次。保留较新的身份与邀请时间，遇到冲突、缓存已过期或当前状态不可信时保留待处理。[补写实现](../../src/biz/action-execution/action-local-sync.service.ts)

### 人工核实

首次 `unknown` 即可查询，超过预算后 `review_required=true`。通过受控运维连接按企业、状态和时间小批量核对。仅 `service_role` 可调用 `review_agent_action(jsonb)`，同一事务记录审计与结论。[核实测试](../../tests/biz/action-execution/action-review.postgres.sql)

1. 用 `corpId`、`actionId`、原 `accountId`、`payloadHash` 和 `dispatchAttemptId` 锁定原尝试，提交操作者 `operator` 与可追溯的 `basis` 编号。
2. 证据不充分时用 `leave_unknown`。确认成功或失败时，`completion` 必须有 `requestTerminated=true`。`succeeded` 需要可补账的结果，`failed` 还需 `kind=definitive_no_effect`。
3. 失败结论不能自动授权重试。已确认成功的动作不能降级，`retry_local_sync` 只恢复本地补账预算。

## 回复与后台恢复

主聊在 Redis 中调度待处理消息，在 PostgreSQL 中登记 `execute` 回合及其分段发送结果。各模式都按原消息 ID 确认输入。应用启动时和此后每分钟检查到期回合。原进程最后一次保存原文、开始投递或续租后的 5 分钟内，可以按原文和受理凭证接着发。超过截止时间就放弃未发部分，按已有凭证补完本地收尾。正常收发与宕机后的两条时序见[企微消息服务架构](message-service-architecture.md#主聊收发时序)。

## 群任务与复聊

主聊的 `ACTION_EXECUTION_MODE` 和 `ACTION_EXECUTION_CUTOVER_AT` 只控制主聊。报名后安排提醒属于主聊收尾，提醒到期后由复聊执行。两类独立任务均不创建主聊回合、输入或动作记录，派发前各自核对权限和时效。

| 任务 | 中断或重启后先查 | 何时可以继续 |
| --- | --- | --- |
| [群任务](group-task-pipeline.md#关键机制) | 原 Bull 任务的 `sendAttempted`、同群当日场次成功键、分段结果与汇总 | 尚未派发可按重试预算继续。已有发送尝试且未确认完整成功时保留待核对结果，禁止整组重发或自动补发余段。 |
| [复聊](reengagement-pipeline.md#托管账号掉线恢复) | 原触达槽、托管状态、渠道受理结果和最新工单 | 明确离线或明确拒收且零受理，才按原触达身份延后，重新核对后再生成。部分受理、未知或外部成功后记账失败，均不得据此再次派发。 |

历史群发送计划只供隔离审计。旧执行任务须根据原请求和回执逐笔核实，不能将备份直接放回队列。两条链路共用邀请服务，邀请结果未知时都要停止，不能换群补发。

## 执行模式与部署

- `ACTION_EXECUTION_MODE` 默认 `observe`。启用 `execute` 时必须设置 `ACTION_EXECUTION_CUTOVER_AT`，核对原输入时间、持久回合身份、账号和恢复任务。观察记录不能升级为派发凭据。
- 切回 `observe` 或 `off` 时保留切换边界，继续核实和补账。执行档或已有切换边界时，动作存储故障会停止新派发。涉及分段续发、快照或删列时按[验收与回滚](../db/database-schema.md#验收与回滚)核对数据库备份及其后的外部投递。
- 清理任务每 10 分钟分批处理超过 90 天的正文与结果，每批最多 100 条，每轮最多 10,000 条或 30 秒。执行档保护未决和待补账动作。保留输入身份、动作身份和审计依据。回退应用无法恢复已清理正文。[保留测试](../../tests/biz/action-execution/action-retention.postgres.sql)

## 详细实现与验证

- [动作状态与恢复](#状态及恢复入口) · [运营事件补账](#运营事件补账) · [人工核实](#人工核实)
- [回复回合的 RPC、执行权校验与测试](../../src/biz/reply-execution/README.md)
- [重试职责与故障矩阵](runtime-retry-boundaries.md)
- [候选人进度与七套窗口](../../src/biz/candidate-progress/README.md)
- [后台作业、租约与补账](../infrastructure/bull-queue-guide.md#定时任务与租约)
- [隔离 PostgreSQL 验证](../db/database-schema.md#隔离库验证)

确定性测试、隔离 PostgreSQL 事务/竞争验证与真实模型受控回归分别证明不同边界。模型回归使用虚构候选人和本地业务替身，不代表供应商线上幂等能力已经验证，也不代表已发布到生产。

### 历史验收样本

[11 月 4 日原始记录](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/runtime-acceptance-2026-11-04.json)可复核报名拒绝与已有工单、邀请成功后补账、未知结果和发送中断等场景。该轮包含生产只读核对、隔离测试和模拟调用，未修改生产模式或实际派发供应商请求。判断具体请求是否成功仍需查询原回执。

[10 月 21 日集成回归](https://github.com/huajune/cake-agent-runtime/blob/v11.23.2/docs/technical/runtime-systematization-validation.md) · [10 月 28 日观察档检查](https://github.com/huajune/cake-agent-runtime/blob/v11.23.2/docs/technical/runtime-execute-readiness-2026-10-28.md) · [11 月 4 至 6 日验收过程](https://github.com/huajune/cake-agent-runtime/blob/v11.23.2/docs/technical/runtime-acceptance-2026-11-04.md) · [旧协议退役条件](https://github.com/huajune/cake-agent-runtime/blob/v11.23.2/docs/technical/runtime-action-records.md)
