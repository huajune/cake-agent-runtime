# Cake 渠道层

[ChannelsModule](channels.module.ts) 在 `cake-agent-runtime` 内装配公共网关与渠道实现。注册 `wecom-stride` 和 `wecom-peashot`。原 Stride 连接仍为 `stride-primary`，官方存档、桌面监听和执行分别受开关控制，默认全部关闭。

| 配置渠道 | 适配器 | 接收消息 | 投递回复 |
| --- | --- | --- | --- |
| Stride 第三方托管平台 | [`wecom-stride`](adapters/wecom-stride/) | Stride Webhook | Stride API |
| PeaShot 豌豆射手 | [`wecom-peashot`](adapters/wecom-peashot/) | 企微官方会话存档 | 通过 WSS 派给 PeaShot 操作企微桌面端 |

[接入与回退指南](../../docs/guides/wecom-channels.md)涵盖服务端存档配置和单号绑定、迁移与回滚、权限核验、存档及 WSS 协议。

[官方存档读取](adapters/wecom-peashot/official-read.md)说明企业授权边界、Node 24 与 Koffi 子进程、凭据轮换和禁网验证。

## 一条回复经过哪些模块

1. [Stride 回调入口](adapters/wecom-stride/ingress/message-ingress.controller.ts) 接收 `POST /message`，按企业或小组协议校验报文并转换成 [InboundMessage](gateway/contracts/inbound-message.ts)。[StrideWebhookService](adapters/wecom-stride/ingress/stride-webhook.service.ts) 填写来源连接。只有服务端核验过的来源才带有 `VERIFIED_HOSTING_ROUTE`。来源连接本身不能证明账号或租户身份。
2. [官方存档读取器](adapters/wecom-peashot/archive-sync.service.ts)和 Stride 都在入口排除内部单聊和群聊。授权外部单聊按账号和联系人确定归属。未登记员工的记录先隔离，未托管账号的官方消息只存档。
3. [入站处理](gateway/ingress/channel-intake.service.ts)先检查来源、客户类型、会话暂停、黑名单、AI 和单号许可，再检查七类消息与内容，最后按消息号去重。仅存历史时等待保存，普通来信允许并行保存与调度。整页持久化后再提交存档进度。[回复流程](gateway/ingress/reply-workflow.service.ts)在调用模型时读取官方图片。己方单独一条 `~` 仅接管当前会话，Stride 还要求原有手发来源。
4. [投递层](gateway/delivery/) 按分段检查发送许可并维护原请求身份。[ChannelRouter](gateway/routing/channel-router.ts) 复核新动作创建时按账号选定的路由，出现冲突就停发。[StrideAdapter](adapters/wecom-stride/stride.adapter.ts) 解析凭证、调用发送接口并核对受理结果。企业或小组的 `_apiType` 只决定 Stride 内部发送方式。
5. [恢复任务](gateway/delivery/reply-recovery.service.ts) 使用原回合和已审核分段。已受理段跳过，结果未知的段保留待核对。账号、目标、连接或小组归属冲突时停止续发。回合快照保留路由和原请求标识，不写入凭证。

## 企微桌面联系人交叉核验

[DesktopHost](adapters/wecom-peashot/desktop-host.service.ts) 核验本人、组织、账号和设备票据。[联系人核验](adapters/wecom-peashot/desktop-contact.ts)由 v3 只读核验和 v4 执行共用。每次任务都要核实受信来源、回合输入、员工、客户和收发方向。缺少证据时停止，不跨渠道重试。

1. 从官方客户资料核对外部联系人和跟进员工，限定头像来源。[头像计算](adapters/wecom-peashot/avatar.ts)只接收 PNG 或 JPEG，向桌面下发特征，不下发原图和 URL。
2. 从[账本](adapters/wecom-peashot/desktop-ledger.ts)读取当前会话的连续记录。核实本次来信的官方消息号、正文或媒体类型，逐段比对本回合已受理的回复。不得跳过新来信、撤回或不支持的记录。
3. v3 只返回 `not_sent / dry_run`，不授予发送许可。v4 须另行启用，按[执行协议](adapters/wecom-peashot/desktop-connection.ts)持久化一次性许可。服务端核对回执与原请求、尝试、会话及许可。结果未知时保留证据，禁止补发。

[投递服务](gateway/delivery/delivery.service.ts)按企微号整轮排队，换票时保留当前段次。详见[同号整轮、空闲轮换与回执结算](../../docs/guides/wecom-channels.md#同号整轮与空闲轮换)和[隔离验证](../../docs/guides/hosting-acceptance.md#准生产阶段-2-隔离复验)。

## 本地联调 PeaShot

在 Cake 根目录使用 Node 24、pnpm 10.34.5 和本机 Docker。以下测试只用合成消息、本地服务和模拟桌面。

```bash
bash tests/channels/gateway/wecom-local.sh
bash tests/channels/gateway/wecom-full.sh e2e
bash tests/channels/gateway/wecom-full.sh regression
```

[网关测试](../../tests/channels/gateway/wecom-local.sh)覆盖联系人核验、存档进度、去重与 WSS。双进程联调需要同级 PeaShot 的已构建模拟进程。依赖和故障复验见[渠道指南](../../docs/guides/wecom-channels.md#本地复验)。

## 接口和兼容边界

| 入口 | 当前约束 |
| --- | --- |
| 主聊、兜底与主动复聊 | 共用 [文本发送契约](gateway/contracts/channel-adapter.ts)。复聊保留独立调度、去重与生命周期。 |
| 账号、图片、历史来源 | 由 [能力接口](gateway/contracts/channel-capabilities.ts) 注入。历史来源补证只适用于旧 Stride 数据。 |
| 定位、客户详情、群邀请 | 调用方分别依赖 [LocationSender](gateway/contracts/location-sender.ts)、[CustomerDetailProvider](../biz/user/providers/customer-detail.provider.ts)、[GroupInvitationChannel](../biz/group-task/providers/group-channel.provider.ts)。群查询、群发继续使用群任务域已有令牌。 |
| 旧队列、旧回合与尚未标记连接的复聊 | 仅缺少连接字段时使用显式配置的旧连接。出现未知连接不尝试其他通道。待写入入口全部迁移、旧待办与回滚窗口清空后移除该兼容分支。 |

后续适配器直接放在 `adapters/<渠道名>/`。只允许按授权账号单选投递渠道。桌面派单结果未知时保留原尝试，禁止跨渠道重发。

恢复时序见[消息服务架构](../../docs/architecture/message-service-architecture.md)。[回复链集成测试](../../tests/channels/wecom/message/delivery/reply-chain.integration.spec.ts)在隔离 PostgreSQL 中验证重启、回执与原路续发。
