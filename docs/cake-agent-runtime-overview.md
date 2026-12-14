# Cake 招聘 Agent 系统概览

Cake 通过企业微信接待候选人。它能查岗位、回答用工问题、收集报名资料、预约面试，也能把需要人处理的对话交给招聘顾问。运营同事在后台管理托管账号、查看处理记录和跟进结果。

以候选人连续发来“浦东有晚班吗”“周末也能做”为例，下面沿着两条消息说明一轮回复怎样产生、什么时候能执行报名，以及事后怎样查证。

## 从收到消息到发出回复

| 环节 | 系统做什么 | 可以查什么 |
| --- | --- | --- |
| 接收与聚合 | 企微回调进入 `POST /message`。普通来信先应答，后台按消息 ID 去重、保存聊天记录。合并模式等候选人停顿后再处理，同一会话用租约锁串行处理。 | [消息时序与中断恢复](architecture/message-service-architecture.md#主聊收发时序) |
| 判断是否转人工 | Runner 在生成前让 Jev 判断本轮来信。命中转人工条件时停止生成，统一提交暂停与通知。未命中或判定不可用时，Agent 仍可结合上下文请求人工接手。 | [风险场景与动作](architecture/semantic-decision-taxonomy.md#入站风险如何判定) |
| 组装上下文 | 结合本轮两条消息、之前的咨询、候选人档案和招聘策略。把“浦东”“晚班”“周末”作为查岗线索，区分本人的陈述、引用内容和岗位要求。 | [记忆与状态](architecture/memory-and-state.md) · [上下文组装](knowledge-base/05-Prompt-Section动态组装体系.md) |
| 查岗与办理业务 | 模型选择工具。查岗结果提供门店、班次和薪资依据。候选人决定报名后，工具核实表单、确认和已有工单，再尝试提交。 | [班次匹配](architecture/shift-matching.md) · [收资表](architecture/collection-form-machine.md) · [预约事务](knowledge-base/19-收资与预约事务状态机.md) |
| 审查草稿 | 本地规则与 Jev 分工检查回复。需要修复时，Runner 最多改写或重新生成一次，再复审。已经提交报名或拉群动作时，只允许无工具改写。 | [审查与修复](architecture/guardrail-quality-system.md) |
| 投递与收尾 | 确定最终回合后，按结局投递、转人工或跳过。需要回复时按段发送，按实际投递结果收尾。未送出的草稿不能当成已经告诉候选人的内容。 | [企微数据流](workflows/wecom-message-dataflow.md) · [回合执行与续发](../src/biz/reply-execution/README.md) |

## 三个容易混淆的判断

### 能查到岗位，能否说已报名

查岗返回可推荐的岗位，报名成功还要看实际工单。模型写出“已帮你约好”不能证明提交成功。遇到超时或回执不完整，先沿原动作核实。外部已成功、本地记录未写完时，只补本地记录，避免再次提交。[动作记录与恢复](architecture/runtime-capabilities.md#外部动作与恢复)

### 下次还能否记住这次咨询

短期记忆保存当前咨询的消息、事实和岗位选择。长期档案保留有依据的候选人资料、求职意向及摘要。消息回看、会话状态过期、闲置沉淀分别计时，默认均为 7 天。事实缓存另留沉淀读取时间。具体配置和写入条件见[记忆模块](../src/memory/README.md)与[候选人证据](architecture/candidate-profile-domain.md)。

### 没收到回复，是否代表系统出错

先区分回合结局和投递结局。`handoff` 表示交给人工，`skipped` 表示本轮跳过，`reply` 才进入正常回复路径。需要核实企微受理了哪些分段时，查看回合和动作回执。通道受理也不能证明候选人已读。[人工介入与通知](architecture/handoff-gate-and-intervention-pipeline.md) · [运行与恢复边界](architecture/runtime-capabilities.md)

## 主聊之外的入口

| 入口 | 触发与用途 | 与主聊的区别 |
| --- | --- | --- |
| [主动复聊](architecture/reengagement-pipeline.md) | 根据业务事件排程，到期复查是否仍适合联系。 | 独立生成器不注册报名等工具，触达结果写入复聊记录。 |
| [群任务](architecture/group-task-pipeline.md) | 按排班或手动触发生成群通知。 | 按群和账号排队、去重，独立处理失败和重试。 |
| [调试与批量回归](workflows/agent-call-chain-comparison.md) | 用指定历史、用例或对话样本检查回复。 | 流式调试、非流式审查和生产企微入口的覆盖范围不同，测试结果要注明入口。 |

## 排查时从哪条记录开始

1. **候选人发了什么**　查 `chat_messages`。一轮可能合并多条渠道消息。
2. **这轮做了什么**　看 `message_processing_records` 的处理结果、阶段耗时和 `tool_calls`。工具总量以主流水统计，部分执行事件会采样。
3. **模型看到了什么**　查 `message_processing_turn_snapshots` 还原回合上下文。需要核对某次 HTTP 调用时，再按处理 ID 和调用 ID 查 `message_processing_invocations`。
4. **为什么没有照原稿发出**　查 `guardrail_review_records` 的首审、修复和复审记录，再对照投递及介入结果。

[处理流水与权限](architecture/monitoring-system-architecture.md) · [数据表](db/database-schema.md) · [排障与观测](knowledge-base/10-可观测性体系.md)

## 继续阅读

- 运营同事从[运营手册](product/agent-for-operations.md)和[报表口径](product/ops-data-spec-for-operations.md)开始。
- 研发同事从[开发指南](guides/development-guide.md)、[Agent 运行时架构](architecture/agent-runtime-architecture.md)和[架构专题](knowledge-base/00-MOC-架构知识库总览.md)开始。
- 修改招聘行为前查[业务规则](business-rules/README.md)和[Prompt 规则台账](prompt-rule-ledger.md)。验证效果时区分[离线评测](guides/test-suite-guide.md)与[生产指标](architecture/agent-quality-evaluation.md)。

[返回文档中心](README.md) · 更新于 2026-12-14
