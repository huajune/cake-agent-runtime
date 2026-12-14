# Cake 渠道层

[ChannelsModule](channels.module.ts) 在 `cake-agent-runtime` 内装配公共网关与渠道实现。当前只注册 Stride 第三方托管连接 `stride-primary`。启动配置、控制器地址、Bull 队列名与 Redis 键沿用原值。

## 一条回复经过哪些模块

1. [Stride 回调入口](adapters/wecom-stride/ingress/message-ingress.controller.ts) 接收 `POST /message`，按企业或小组协议校验报文并转换成 [InboundMessage](gateway/contracts/inbound-message.ts)。[StrideWebhookService](adapters/wecom-stride/ingress/stride-webhook.service.ts) 填写来源连接。只有服务端核验过的来源才带有 `VERIFIED_HOSTING_ROUTE`。来源连接本身不能证明账号或租户身份。
2. 普通消息尽快应答，执行模式的小组输入先验证来源。纳管的自发回调经核验后按原请求写入证据，再返回成功。两个发送结果回调地址 `/message/sent-result` 和 `/message/sentResult` 保持可用。
3. [ChannelGatewayService](gateway/ingress/channel-gateway.service.ts) 启动准入、过滤和去重，依据运行配置选择直接处理或 `message-merge` 队列。[ReplyWorkflowService](gateway/ingress/reply-workflow.service.ts) 衔接招聘 Agent 和回合收尾。招聘决策与守卫留在 Agent。
4. [投递层](gateway/delivery/) 按分段检查发送许可并维护原请求身份。[ChannelRouter](gateway/routing/channel-router.ts) 选取原连接，[StrideAdapter](adapters/wecom-stride/stride.adapter.ts) 解析凭证、调用发送接口并核对受理结果。企业或小组的 `_apiType` 只决定 Stride 内部发送方式。
5. [恢复任务](gateway/delivery/reply-recovery.service.ts) 使用原回合和已审核分段。已受理段跳过，结果未知的段保留待核对。账号、目标、连接或小组归属冲突时停止续发。回合快照只增加 `connectionId`，不写入凭证。

## 接口和兼容边界

| 入口 | 当前约束 |
| --- | --- |
| 主聊、兜底与主动复聊 | 共用 [文本发送契约](gateway/contracts/channel-adapter.ts)。复聊保留独立调度、去重与生命周期。 |
| 账号、图片、历史来源 | 由 [能力接口](gateway/contracts/channel-capabilities.ts) 注入。历史来源补证只适用于旧 Stride 数据。 |
| 定位、客户详情、群邀请 | 调用方分别依赖 [LocationSender](gateway/contracts/location-sender.ts)、[CustomerDetailProvider](../biz/user/providers/customer-detail.provider.ts)、[GroupInvitationChannel](../biz/group-task/providers/group-channel.provider.ts)。群查询、群发继续使用群任务域已有令牌。 |
| 旧队列、旧回合与尚未标记连接的复聊 | 仅缺少连接字段时使用显式配置的旧连接。出现未知连接不尝试其他通道。待写入入口全部迁移、旧待办与回滚窗口清空后移除该兼容分支。 |

后续适配器直接放在 `adapters/<渠道名>/`。启用第二条业务通道前还需完成账号绑定、租户归属、队列与会话隔离，以及独立动作的能力检查。当前没有启用官方存档、桌面派发或双通道自动切换。

恢复时序见[消息服务架构](../../docs/architecture/message-service-architecture.md)。[回复链集成测试](../../tests/channels/wecom/message/delivery/reply-chain.integration.spec.ts)在隔离 PostgreSQL 中验证重启、回执与原路续发。
