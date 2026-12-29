# Cake 企微托管改造清单

[项目待办](README.md) · [现有渠道实现](../../src/channels/README.md) · [现有账号管理](../product/organization-members-and-business-accounts.md#两种托管方式)

> 2026-12-29 共享测试库已迁至 `20261229090000`。5 位同意存档的联系人已逐一核对，能解密的 12 条消息与测试库一致。双来源已修复并复验官方先到时的漏回，仍缺同一条来信的两端真实消息号。未迁移生产或真实外发。

**成员和企微账号的绑定只用两张表。** `tenant_members.hosting_group_id` 保留 Stride 小组负责人关系。每个企微号在 `hosting_accounts` 中占一行，两个渠道都把负责成员和托管状态写入 `member_id`、`hosting_enabled`。

**两个入口都只放行外部联系人单聊。** 企微官方提供的外部单聊消息全部存档。Cake 在原有的被动回复许可检查中读取账号的 `hosting_enabled`。

## 1. 负责人和托管状态如何联动

下表最后两列是 `hosting_accounts` 的字段。Stride 账号继承小组负责人和小组开关。PeaShot 账号直接绑定成员，托管状态跟随本人的授权连接。

| 渠道 | 事件 | `member_id` | `hosting_enabled` |
| --- | --- | --- | --- |
| Stride | 指定或交接小组负责人 | 组内全部号改为新负责人的 `tenant_members.id` | 不变 |
| Stride | 解除小组负责人绑定 | 组内全部号清为 `NULL` | 不变 |
| Stride | 开启或恢复小组托管 | 不变 | 组内全部号设为 `true` |
| Stride | 暂停小组托管 | 不变 | 组内全部号设为 `false` |
| Stride | 首次同步、新号入组、账号转组 | 随 `group_id` 更新为目标组负责人，无负责人则为 `NULL` | 继承目标组当前开关 |
| PeaShot | 新绑定或换绑到新成员 | 写入所绑定成员的 `tenant_members.id` | `false`，等待本人授权建联 |
| PeaShot | 仅取票或只读核验 | 保留绑定 | 不开启托管 |
| PeaShot | 本人授权、身份匹配且执行连接建立成功 | 保留绑定 | `true` |
| PeaShot | 断联、心跳超时或撤销执行授权 | 保留绑定 | `false` |
| PeaShot | 解绑 | 清为 `NULL`，保留账号和历史 | `false` |

- **Stride** 只联动同组织、对应小组且 `channel = 'wecom-stride'` 的账号。负责人交接时一并更新新旧成员的 `hosting_group_id` 和受影响组内账号的 `member_id`。小组启停时一并保存组级开关和组内账号的 `hosting_enabled`，不增加单号开关。每次变更在同一事务内完成。
- **空组** 仍保留负责人和小组开关。即使全组账号都已移出，下一个入组的号也能直接继承两项设置，无需从旧账号反推。
- **PeaShot** 只更新当前账号。绑定后即可核验身份、申请建联。解除当前“必须先开托管才能建立执行连接”的依赖。换绑后原成员的连接失效，新成员须重新授权建联。
- **Cake** 在被动回复链路统一读取账号状态。`false` 时不生成 AI 回复、不新建回复发送任务。`true` 时继续检查消息、会话和业务许可。人工接管一个会话或拉黑一个客户，均不改变整号状态。

## 2. 账号管理与数据

| 修改位置 | 目标 |
| --- | --- |
| 账号管理 → 开通账号 / 托管绑定 | Stride 保留「负责小组」。PeaShot 区域只保留「企业 CorpID」「员工 UserID」两个输入框，填写后直接保存。使用当前成员与所属组织，无需先登记企业。 |
| 企微渠道页面 | 移除「企微渠道」独立页面及其在「运行时配置」「账号管理」中的入口，去掉企业下拉框和「新增企微主体」。不向运营展示存档连接、凭据引用、存档开关。 |
| 账号管理 → 企微明细 | 一号一行，展示企微账号、所属企业、企微 ID、托管方式和托管状态。Stride 显示所属小组。区分登录状态、绑定状态和托管状态。刷新后与数据库一致。 |
| `hosting_bindings` | 将现有绑定迁回成员表和账号表，核对完成后删除该表。 |
| `wecom_corporations`、`archive_enabled` | 移除独立主体表及企业级存档开关。官方存档仍需有效的企业授权和服务端凭据。 |

### `tenant_members` 成员表

只列与本次绑定有关的字段，其他成员字段保持不变。

| 字段 | 类型 | 用途 |
| --- | --- | --- |
| `id` | `uuid` | Cake 成员主键。两个渠道的 `hosting_accounts.member_id` 都引用它。 |
| `organization` | `text` | 成员所属业务组织，须与所负责账号的 `tenant_id` 一致。 |
| `hosting_group_id` | `text`，可空 | 保留并恢复使用，记录该成员负责的 Stride 小组。每名成员最多负责一个组，每组最多一个负责人。 |

成员表不新增 PeaShot 字段，也不重复保存企业 CorpID、员工 UserID 或企微账号主键。

### `hosting_accounts` 企微账号表

| 字段 | 类型 | 用途与约束 |
| --- | --- | --- |
| `bot_im_id` | `text` | 保留 Cake 内部稳定主键，供消息历史和发送任务引用。 |
| `corp_id` | `text` | 企微企业 CorpID。保留字段，移除对独立主体表的外键。 |
| `wecom_user_id` | `text` | 企微员工 UserID，由 `employee_user_id` 改名。与 `corp_id` 联合唯一。 |
| `tenant_id` | `text` | Cake 业务组织，引用 `tenants.id`。 |
| `group_id` | `text`，可空 | Stride 必填真实所属小组。PeaShot 为 `NULL`，不再用 `bot_im_id` 充当小组 ID。 |
| `member_id` | `uuid`，可空 | 保留并恢复使用，引用 `tenant_members.id`。Stride 随组内负责人联动，PeaShot 直接绑定。 |
| `channel` | `text` | 当前发送渠道，取 `wecom-stride` 或 `wecom-peashot`。同一企微号只选一个发送渠道。 |
| `hosting_enabled` | `boolean` | 默认 `false`，表示该号是否开启被动 AI 托管，按第 1 节联动。 |
| `effective_at` | `timestamptz` | 当前授权和路由生效时间，用于区分停托、换绑前后的消息。 |
| `revision` | `integer` | 配置版本，用于并发更新校验。 |
| `created_at`、`updated_at` | `timestamptz` | 创建时间、最后更新时间。 |
| `updated_by` | `uuid`，可空 | 人工操作记录操作人。目录同步不冒用负责人身份。 |
| `execution_expires_at` | `timestamptz`，可空 | PeaShot 执行心跳有效期。续期不变更版本，超时停止派发。 |

**同一成员可以同时负责一个 Stride 小组和一个 PeaShot 号。** 同组多个 Stride 号可共用同一个 `member_id`。`member_id` 的唯一约束只适用于已绑定的 PeaShot 账号。

### 绑定与回显

| 场景 | 保存 | 重新打开绑定弹窗 |
| --- | --- | --- |
| Stride | 在 `tenant_members.hosting_group_id` 保存负责小组，按第 1 节联动组内账号。 | 从成员表读取负责小组，即使是空组也能回显。 |
| PeaShot | 按 `(corp_id, wecom_user_id)` 查找或创建账号，核对组织和渠道后写入 `member_id`。绑定立即保存，无需等待建联。 | 在当前组织内按 `member_id = tenant_members.id` 和 `channel = 'wecom-peashot'` 查账号，回显 `corp_id` 和 `wecom_user_id`。断联后仍可回显，解绑后清空。 |

账号明细按组织和 `member_id` 查出成员负责的所有企微号。Cake 从单号记录读取当前负责人和托管状态。小组负责人的身份不授予 PeaShot 执行权限。

### 同一企微号如何对应两个消息来源

两个入口按企业和员工两个 ID 识别同一企微号，数据库保留 `UNIQUE (corp_id, wecom_user_id)`。`chat_messages.im_bot_id` 和 `agent_action_records.account_id` 沿用 `hosting_accounts.bot_im_id`。[PeaShot 绑定](../../supabase/migrations/20261229090000_hosting_accounts.sql)只在新建账号时分配一次 `wb_` 加去掉连字符的随机 UUID。旧 Stride 账号迁移时沿用原编号。换绑或 Stride 的 `wxid` 变化都不重新生成主键。

- [官方存档通知](../../src/channels/adapters/wecom-peashot/archive-notify.controller.ts)唤醒拉取。企业取自本次存档连接。[单聊记录](../../src/channels/adapters/wecom-peashot/archive-message.ts)中，客户发给员工时取 `tolist[0]`，员工发给客户时取 `from`，得到员工 UserID。
- [Stride 名册](../../src/biz/center-dashboard/hosting-bindings.service.ts)同一行提供 `corpId`、`wecomUserId` 和 `wxid`。前两项对应企微身份，`wxid` 是 Stride 当前的收发地址，可随目录同步更新。企业回调的 `imBotId` 和小组回调的 `data.botWxid` 都对应这个地址。
- **绑定时** 按两个 ID 复用已有账号。可从同组织已同步的 Stride 名册查到当前 `wxid`，无需手填。查不到也允许独立绑定 PeaShot。匹配到同一账号不自动切换托管渠道，只有选定渠道能触发自动回复。

## 3. 两个渠道沿用生产的处理顺序

以 Cake 生产版 `v11.24.3`（`28bd7a71`）的 Stride 被动回复流程为基准。会话范围提前到各渠道入口判断。外部单聊归一化后，Cake 沿用原有回复许可、去重和写历史的顺序，在原小组开关的位置读取 `hosting_enabled`。两个渠道共用现有 [Channel Gateway](../../src/channels/gateway/ingress/channel-gateway.service.ts) 和 [ChannelRouter](../../src/channels/gateway/routing/channel-router.ts)。

### 两个入口，统一消息格式

```text
Stride 企业或小组回调                  Cake 拉取企微官方会话存档
        ↓                                      ↓
仅放行外部联系人单聊                   仅放行外部联系人单聊
        ↓                                      ↓
normalizeCallback()                    officialMessage()
        └──────────────────┬───────────────────┘
                           ↓
           统一消息 InboundMessage（保留原消息类型）
                           ↓
                   进入 Cake 共用流程
```

**群聊（含外部群）和内部单聊在入口结束处理，不生成 `InboundMessage`，不写入单聊历史。** Stride 的“小组回调”指回调接口的类型，其中的外部联系人单聊仍然放行。

- **Stride** 沿用回调来源校验和回执处理，根据回调字段区分会话范围，不新增联系人有效性查询。[normalizeCallback](../../src/channels/adapters/wecom-stride/ingress/callback-adapter.service.ts) 统一企业和小组报文，保留真实来源、平台会话和发送地址。
- **企微官方存档** 只要官方返回外部联系人单聊消息，Cake 就按消息 ID 去重存档。未绑定、已解绑、未建联、断联或停托均不影响留存。[officialMessage](../../src/channels/adapters/wecom-peashot/archive-message.ts) 保留原消息类型、收发方向、官方 `msgid`、`seq` 和历史标记。官方接口的读取权限由接入端处理，Cake 成员绑定和 PeaShot 执行授权只参与回复与发送判断。
- **共用部分** 接收 [InboundMessage](../../src/channels/gateway/contracts/inbound-message.ts)，核对组织、企微号和会话归属，按需通过 [MessageParser](../../src/channels/gateway/utils/message-parser.util.ts) 提取正文。官方存档是接收来源，Cake 写入 `chat_messages` 发生在下图的分支中。

### 两个入口支持相同的七类来信

**Stride 和企微官方存档都支持文本、图片、语音、文件、位置、表情和小程序。PeaShot 目前只发送文本。** 两个入口按各自格式填充 `InboundMessage.messageType` 和对应的 `payload`。Cake 沿用 Stride 的内容解析、历史记录和回复规则。七类来信通过业务判断后都可以触发回复。

| 官方 `msgtype` | Cake 统一类型 | 与 Stride 对齐的内容 |
| --- | --- | --- |
| `text` | `TEXT` | 文本正文 |
| `image` | `IMAGE` | 可供图片理解使用的图像 |
| `voice` | `VOICE` | 语音、时长及可用的转写内容 |
| `file` | `FILE` | 文件名、大小及可用的文件引用 |
| `location` | `LOCATION` | 地点名称、地址和坐标 |
| `emotion` | `EMOTION` | 表情及可用的媒体内容 |
| `weapp` | `MINI_PROGRAM` | 小程序卡片标题、描述等信息 |

客户发来图片时，Cake 可以理解图片并生成文字回复，PeaShot 只收到审核通过的文本发送任务。历史补录、撤回、停托等限制依然生效。

### 生产顺序与三种处理结果

```text
解析组织归属
  ├─ 己方消息 → 判断 ~ 接管、保留己方历史，发送回执独立对账，结束
  ↓ 客户来信
按生产顺序过滤，命中即返回对应结果
  1. 消息来源 → 联系人类型（自动回复限个人微信客户）
  2. 会话暂停 / 人工接管 → 候选人黑名单 → 全局 AI 开关
  3. 渠道账号资格 → hosting_enabled（原小组开关位置）
  4. 支持的七类消息 → 按类型判断内容非空
  ├─ 命中 Stride 直接过滤规则 → 按原规则处理后结束
  ├─ 官方外部单聊不满足回复条件 → 仅存历史，继续去重
  ↓ 仅存历史或允许回复
按 messageId 去重 → 重复则结束
  ├─ 组织归属待核实 → 只记历史，结束
  ↓
更新会话活跃时间，保留加好友和破冰处理
  ├─ 仅存历史 → 等待写入 chat_messages，结束
  ↓ 允许回复
启动异步写入 chat_messages，不等待写完
  ↓
再次检查全局 AI 开关 → 已关闭则停止分派
  ↓
开启聚合时等待静默窗口并复核许可，关闭时直接处理
  ↓
核对归属 → AI 生成 → 内容审核 → 形成回复计划
  ↓
每段发送前复核 → 生成发送任务 agent_action_records
  ↓
ChannelRouter ──┬─ Stride  → 平台 API 与回执对账
                └─ PeaShot → 仅派发文本任务、核对目标和草稿、单次授权
```

| 过滤结果 | 生产行为与双渠道约定 |
| --- | --- |
| 直接过滤 | Stride 沿用原规则。已核验回调中来源不符合回复要求（`INVALID_SOURCE`）的非空外部单聊仍可写历史。官方外部单聊即使不符合自动回复条件也要保留。 |
| 仅存历史（`historyOnly`） | 命中会话暂停、黑名单、全局 AI 关闭或账号停托等条件，跳过余下过滤项，进入去重。官方外部单聊无有效绑定或不属于七类可回复消息时也走此分支。等待写入历史，记录原因，不聚合、不生成回复、不建发送任务。 |
| 允许回复 | 通过全部过滤并去重后，按原规则预处理图片，异步写入历史。分派前再看全局开关，保留聚合及发送前的动态复核。 |

### 两个渠道在相同位置判断什么

| 判断位置 | Stride | 企微官方存档与 PeaShot |
| --- | --- | --- |
| 方向与来源 | 己方消息沿用原手发来源校验。客户来信按 `MOBILE_PUSH` 判断。 | 官方存档中的己方文本按内容识别 `~` 接管，不查发送来源。历史补录、只读同步、撤回以及未绑定或断联期间的外部单聊消息只留历史。绑定或重连后不追发。 |
| 账号资格与托管 | 保留名册及归属核验。读取单号 `hosting_enabled`，回复时不再叠加 `group_blacklist`。小组负责人联动不增加新的回复条件。 | 按账号的 `member_id` 核对同组织有效成员。自动回复要求本人已授权建联且单号已托管，不查 Stride 名册或小组。 |
| 发送执行 | 复用原会话地址和请求号，保留既有发送能力。 | 通过 WSS 仅派发 `wecom.send_text`。派单及提交前核对当前授权连接、目标会话、最新消息和一次性许可。 |

两个渠道沿用个人微信客户的自动回复范围。黑名单命中后保留永久暂停当前会话、记录命中和告警。保留会话锁、记忆、入站守卫、招聘工具、出站审核、分段和幂等。生成期间收到新消息按原规则合并，已成功的报名、改约等操作不得重复执行。换绑、停托或转人工后拦住后续任务，发送结果未知时按原请求对账，不切渠道补发。

**主动业务单独保留。** Stride 小组暂停只停止被动 AI 回复。面试提醒、主动回访继续走原有开关、权限及频控，群任务维持原链路。

### Stride 和 PeaShot 的 `~` 会话接管规则

**PeaShot 托管期间，外部联系人单聊中出现一条己方新文本，归一化后全文恰好为一个 `~`，即触发接管。** 只判断 `isSelf = true`、`messageType = TEXT` 和文本内容。不区分人工手发与自动发送，不查询发送任务或回执。

- **Stride** 保留原有来源校验，己方文本还须来自 `MOBILE_PUSH` 或 `AGGREGATED_CHAT_MANUAL`。
- **文本匹配** 两个渠道复用[现有归一化规则](../../src/channels/gateway/ingress/accept-inbound-message.service.ts)，去除首尾空白并识别全角 `～` 等变体。客户发来的 `~`、己方发送的「好的~」或 `~~`、非文本消息和历史补录均不触发接管。
- **暂停与告警** 两个渠道首次命中时都以 `human_intervention` 暂停当前会话的 AI 回复，保留消息历史，沿用现有人工介入告警，拦住该会话尚未派发的回复和后续发送任务。其他会话、`hosting_enabled`、`member_id`、小组开关和 PeaShot 连接保持不变。已停托时只留历史。会话已暂停或消息重复到达时不重复暂停或告警。

### 可以优化什么

保留生产规则的先后和提前返回行为。可优先复用同一条消息在同一阶段的正文解析结果。同一轮重复匹配候选人黑名单时，可评估复用命中记录，保留原处置时机。不同阶段的权限复查仍需读取当时的状态。

- 会话暂停优先于黑名单，已暂停的会话不会因后续来信重复告警。黑名单优先于全局开关，首次命中时即使 AI 已关闭也要执行暂停和告警。
- 会话范围由两个入口各自判断一次。进入共用流程后，消息类型、空内容过滤及去重保留原有位置，避免跳过黑名单处置等业务动作。
- 官方拉取游标只记录同步进度。需要写历史的记录确认保存后才能提交该页进度。游标不能代替 Cake 的消息去重。普通消息可以并行写历史和调度回复，PeaShot 实际发送前仍须确认同步进度和最新消息。

生产版本依据 · [过滤顺序](https://github.com/huajune/cake-agent-runtime/blob/v11.24.3/src/channels/gateway/session/filter.service.ts#L41-L71) · [回复许可](https://github.com/huajune/cake-agent-runtime/blob/v11.24.3/src/biz/action-permit/services/action-permit.service.ts#L41-L76) · [去重及历史分支](https://github.com/huajune/cake-agent-runtime/blob/v11.24.3/src/channels/gateway/ingress/accept-inbound-message.service.ts#L93-L233) · [分派前复查](https://github.com/huajune/cake-agent-runtime/blob/v11.24.3/src/channels/gateway/ingress/channel-gateway.service.ts#L45-L98) · [聚合后复查](https://github.com/huajune/cake-agent-runtime/blob/v11.24.3/src/channels/gateway/runtime/message.processor.ts#L180-L197)

## 4. 现状与迁移

**实施范围**　[账号管理](../../web/src/view/accounts/list/index.tsx)直接录入两项 ID。[入站](../../src/channels/gateway/ingress/channel-intake.service.ts)区分存档与回复资格。[桌面连接](../../src/channels/adapters/wecom-peashot/desktop-connection.ts)用 v4 执行心跳开通和续期。PeaShot 端同时更新了[最近消息校验](../../../peashot-agent/src/apps/wecom/history.ts)及[受管启动](../../../peashot-agent/docs/guides/managed-session.md)。

### 账号与绑定的迁移顺序

1. 在目标环境停掉旧写入进程，核对原组织、小组、个人号、空组、消息和未决动作。按版本顺序应用迁移，先在测试环境核对，再随代码版本发布。新旧进程不能同时派单。
2. [迁移](../../supabase/migrations/20261229090000_hosting_accounts.sql)按有效绑定回填成员与账号，明确解绑的旧列清空。保留原主键，按名册双标识回填 Stride。以 `group_blacklist` 保存空组开关，在同一事务更新组内单号。被动回复只读单号，主动触达独立校验。
3. 旧企业名称、连接、配置版本与凭据文件引用迁入服务端受限的 `system_config`。原来停用的引用封存为 `inactiveRef`，不会自动启用。PeaShot 个人绑定保留，组号清空，执行连接由本人重新授权。完成依赖核对后删除旧表。
4. 按顺序应用 [Stride 升级迁移](../../supabase/migrations/20261229100000_stride_continuity.sql)和[桌面回执迁移](../../supabase/migrations/20261229110000_desktop_receipts.sql)，按[升级步骤](../guides/wecom-channels.md#从-v11243-升级-stride)启动并补齐旧名册。用[只读核对](../../scripts/peashot/hosting-audit.sql)比对迁移前后汇总。复核授权、连接、未决动作和目录，再放行新来信。回退时停止派单、保留游标、原动作及证据。

### 验收证据与边界

- 共享测试库上次验证至[账号迁移](../../supabase/migrations/20261229090000_hosting_accounts.sql)。17 个组的负责人保持一致，其中 6 个空组。12 个 Stride 号与实时名册逐号相符，7 开、5 关。1 个 PeaShot 号保留个人绑定，组号为空，托管和存档均关闭。未决发送为 0。后续 `20261229100000` 仅完成[隔离验证](../../tests/supabase/hosting-isolated.sh)，另测旧名册 6 开、6 关、身份冲突、原请求回执和事务回滚。
- [网关回归](../../tests/channels/gateway/wecom-local-stack.spec.ts)用隔离 PostgreSQL、Redis、PostgREST 和 WSS 验证五位模拟联系人的绑定前消息以及归属待核实的消息。[双进程联调](../../tests/channels/gateway/wecom-full.ts)核对三次生成与审核、一次模拟桌面点击、两次 Stride 模拟发送及原尝试对账。PC 浏览器验证 1440×900 和 1920×1080。
- [官方复查](../guides/hosting-acceptance.md#共享测试库与官方存档)核实 7 位联系人中 5 位同意。可解密记录按人计为 8、3、1、0、0 条，均在初次绑定前。测试库逐条核实 12 条，回复输入与发送任务均为 0。两位未命中者在缺少 v5 私钥期间是否有过消息无法判断。
- [双来源验收](../guides/hosting-acceptance.md#共享测试库与官方存档)核实 4 个 Stride 号有官方存档权限。测试号本人不在 Stride 名册，测试库没有可配对的回调。[隔离回归](../../tests/channels/gateway/wecom-full.ts)覆盖两种到达顺序。原始消息号相等且双方归属一致时复用历史，保留 Stride 原号复核来源。不同原始号各存一条，只有选定渠道能触发。不能凭员工、正文或时间判重。

## 5. 验收清单

除明确写明共享测试库或官方接口的项目外，勾选仅代表隔离验证。模型、桌面点击和发送均为模拟，未验证收件。

- [x] **账号管理** 在可写的 dev 环境只填 CorpID 和员工 UserID 即可绑定 PeaShot。未建联、断联后刷新均回显两个 ID。成员表不重复存储，原 Stride 绑定不变。
- [ ] **同号双来源** 还需同一员工、同一位已同意客户、同一条来信的官方记录与真实 Stride 回调。对照两端原始消息号及归属，再隔离复验历史、回复和派单次数。名册交集与模拟回调不能证明两端原始消息号相同。
- [x] **账号标识** Stride 更换 `wxid` 后仍沿用原 `bot_im_id` 和历史。没有 Stride 记录的员工能独立绑定 PeaShot。不同企业中相同的员工 UserID 不串号。
- [x] **迁移** 本次测试样本迁入 12 个 Stride 号，逐号核对负责人，7 开、5 关。保留已有 PeaShot 绑定、主键、历史和任务。重复迁移不重复建号、不恢复已解绑关系。删除旧表后，绑定、回显、建联和发送前核验仍正常。
- [x] **小组负责人** 给空组指定负责人，入组多个号后均写入同一 `member_id`。交接、解除负责人时核对新旧成员及所有受影响账号，托管开关保持不变。
- [x] **小组开关和转组** 暂停、恢复不改变负责人。移出最后一个号后保留组级设置。新号入组、旧号转组均继承目标组的负责人和开关。其他组织、无关小组及 PeaShot 不受影响。
- [x] **同一成员管理两个渠道** 同时负责一个 Stride 组和一个 PeaShot 号。成员明细分别列出组内各号和个人号。PeaShot 断联只停托，解绑才清空 `member_id`。换绑后旧成员不能继续派单，新成员须重新建联。
- [x] **接管条件** PeaShot 收到己方新文本 `~` 或 `～`，即使 `source = UNKNOWN`、没有任务或回执也能接管，关联到发送任务时结果相同。Stride 仍只接受原有两种手发来源。
- [x] **接管范围** 两个渠道都只暂停当前会话、告警一次并拦住尚未派发的回复。其他会话、账号开关和连接不受影响。客户发 `~`、己方发「好的~」或 `~~`、历史重放、停托期间的消息均不新增暂停或告警。PeaShot 重连后不补触发。
- [x] **入口筛选** 分别向两个入口提供外部联系人单聊、内部单聊、内部群聊和外部群聊。只有外部联系人单聊生成 `InboundMessage`。其余消息不写单聊历史，不进入单聊回复流程。官方返回的外部企微客户单聊也要存档，沿用原规则不自动回复。
- [x] **PeaShot 生命周期** 未绑定、已绑定未建联、断联、超时、撤权或解绑后，官方仍返回的外部单聊消息均去重存档，不生成回复或发送任务。无需手动开托管即可授权建联，首次绑定或重连后不补发旧消息。
- [x] **测试会话** 5 位同意者已与官方可解密窗口逐一核对。12 条绑定前的消息各存一次，隔离建联前后重放均未补发。建联后将一条真实来信的通用短句作为新事件回放，重复投递后只有一次生成、审核、建任务和模拟派单。本次没有新到的真实来信，真机及收件另验。
- [x] **七类来信** 每类各取一组等价的 Stride 回调和官方记录，对照归一化后的类型、可用内容、历史记录和回复资格。图片、语音等不能因缺少文本正文被当作空消息丢弃。
- [x] **PeaShot 仅发文本** 覆盖最新来信为图片、连续收到语音和文字等情况。能核实目标时仅派发审核通过的文本，目标或最新消息不匹配时不发送。确认没有生成图片、语音或文件发送任务。
- [x] **归一化** 分别用 Stride 企业回调、小组回调和企微官方记录，核对归一化后的账号、会话、方向、来源、消息 ID、时间、类型和内容。
- [x] **生产结果对照** 对同一组输入核对留存内容和原因、接管状态、告警次数、回复及发送任务数。覆盖已暂停且命中黑名单、首次命中黑名单且全局关闭、停托、非目标来源、空内容及重复消息。
- [x] **顺序与时序** 两个渠道都先过滤再去重。仅存历史分支等待写入后结束，普通消息在历史写入尚未完成时仍可调度。全局开关在分派前关闭时、会话在聚合期间被接管时均停止回复。官方记录重放不能重复入库或派单。
- [x] **发送与隔离** 聚合或生成期间停托、断联、换绑能拦住后续任务。正常任务只走指定渠道。停用 PeaShot 后 Stride 仍可独立运行，面试提醒、主动回访和群任务通过原有回归。
