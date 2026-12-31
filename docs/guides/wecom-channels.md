# Cake 企微渠道接入与回退

[单号托管清单](../todo/stride-peashot-hosting.md) · [迁移与复验](hosting-acceptance.md) · [渠道代码](../../src/channels/) · [关系模型与字段](#wecom-schema)

**官方存档、桌面监听和执行默认关闭。** Stride 沿用原连接。启用官方读取前核实企业授权范围，桌面托管还需本人绑定和执行连接。迁移先在测试环境验证。

**回执与撤权**　[增量函数](../../supabase/migrations/20261223090000_wecom_relations.sql)按回合、动作顺序加锁。Stride 先经 Gateway 保存，再比对原请求和首次入库记录，禁止给桌面动作追加回调受理证据。桌面管理员确认须核对唯一文本凭证、原会话与尝试，明确未点击或同文歧义不能结算。本人取票和撤销由专用控制器完成，撤销同时使在途取票失效，许可持久化后还会复查连接和绑定。存档覆盖锚点与整页进度在同一 Redis 脚本中提交，追平标记绑定主体版本。

## 本地复验

安装项目依赖后，在 Cake 根目录运行 `bash tests/channels/gateway/wecom-local.sh`。需要本机 Docker 已缓存 `postgres:17.11-alpine`、`postgrest/postgrest:v12.2.12`、`redis:6-alpine` 并提供 OpenSSL。脚本用临时库装载合成夹具，运行 [SQL 断言](../../tests/channels/gateway/wecom.integration.sql) 和 Gateway 测试，最后回收容器、网络和临时证书。未设置隔离参数直接运行 Jest 时，部分集成用例会跳过。

[完整联调脚本](../../tests/channels/gateway/wecom-full.sh)使用本机 Docker socket，自建临时网络、回环 HTTP/WSS、带 AOF 的 Redis 和测试 CA，退出即回收。要求两个项目已安装依赖，目录同级，Cake 使用 Node.js 24、pnpm 10.34.5、Python 3。入口不继承业务环境，禁止指向已有数据库或 Redis。桌面场景使用同级 PeaShot 已构建的模拟进程。

```bash
bash tests/channels/gateway/wecom-full.sh e2e
bash tests/channels/gateway/wecom-full.sh interrupt
bash tests/channels/gateway/wecom-full.sh ambiguous
bash tests/channels/gateway/wecom-full.sh stride-restart
for point in cache before pending mid after
do
  bash tests/channels/gateway/wecom-full.sh "$point" || exit 1
done
bash tests/channels/gateway/wecom-full.sh regression
```

- [入口](../../tests/channels/gateway/wecom-full.ts)在正常、断线与歧义场景启动实际 AppModule，经过全局鉴权与组织拦截器、Bull MessageProcessor、AgentRunner、出站审核和原恢复器，通过独立 Node 子进程启动 PeaShot。正常场景由轮询读入合成页，业务窗口查询建立暖缓存。核对正式回执、账本、重放和恢复结果。强杀与页面场景单独控制初始化顺序。HTTP 转接本地 PostgREST 与 Redis。独立进程通过 WSS 通信。IPC 只为模拟宿主提供票据、物理窗口和观测。主链不插入预审回复、动作或许可。
- `e2e` 中 `independent_stride` 的 `totals` 依次是历史、输入归属、回合、动作、证据，单段回复预期为 `[15,5,3,3,3]`。随后跨主体同消息测试只增加一行历史。`interrupt` 在桌面点击后丢回执，核对停托和原尝试恢复。`ambiguous` 用两个原始 ID 的己方同文阻止确认。`stride-restart` 在两条已核实的 Stride 路由收到应答后强杀回调进程。重新消费后再重放 HTTP 己方回执，检查 `stride-exact-callback` 只多一份完成证据。五个存档故障点分别在镜像前、首次入队前、写入待处理列表后创建 Bull 任务前、半页及整页提交前终止读取者，等待租约自然失效。前三个中断点只在注入故障的读取进程中控制写库与入队的先后，避免并发时错过指定位置。恢复进程沿用正常并发。
- `regression` 为原 Stride、鉴权、消息和账本测试提供隔离容器。Gateway 另跑 `wecom-local.sh`。页面回归使用已安装的 Playwright 和 Chromium，设置 `TEST_PLAYWRIGHT_DIR` 指向含 `playwright` 的 node_modules，再执行 `bash tests/channels/gateway/wecom-full.sh pc`。使用真实配置组件与隔离 HTTP 接口，桌面验收视口为 1440×900 和 1920×1080。
- 外部边界由合成存档页、客户资料、Stride 测试端、模型、登录身份和隔离桌面代替。这些脚本不接真实存档、Roll SSO、物理桌面和收件端。官方库加载另见[禁网测试](../../tests/channels/gateway/finance-native.ts)。模拟对端的 SQL 分项测试可构造记录，不能代替上面的双进程验收。

## 数据怎样流转

1. 两个入口都在构造消息前排除群聊和内部单聊。Stride 核对企业令牌或小组目录。官方存档以企业、员工、外部联系人确定双方，读取前核实权限和同意时间。外部企微客户单聊只留历史。未绑定、解绑、停托、断联不影响授权消息的保存。员工组织未知时入隔离历史，租户不可见。
2. [公共接入](../../src/channels/gateway/ingress/channel-intake.service.ts)按来源、客户类型、会话暂停、黑名单、全局开关、账号资格和单号开关依次检查，最后判断类型及内容，再去重。己方新文本单独一个 `~` 仅暂停当前会话，Stride 还校验手发来源。补历史、撤回和停托期的接管指令不生效。
3. 文本、图片、语音、文件、位置、表情和小程序可进入原招聘流程。仅存历史等待入库。普通消息完成预处理后并行写库和调度，聚合前后及每次投递动态复核。重领须匹配接收版本，新授权不补发旧消息。官方整页保存后提交游标。首收超过五分钟或超前超过三十秒的消息不触发回复。
4. [路由](../../src/channels/gateway/routing/wecom-delivery.service.ts) 校验当前账号和动作创建时选定的渠道。已迁入 Stride 号发前验证员工、企业和小组，再查当前绑定。执行前变更、主体冲突、证据不足、桌面离线或已存在许可均停止。禁止切换渠道补发。桌面仅处理已审核的单聊文本，不能用于群发、附件或主动复聊。
5. Stride 明确受理后推进原回复。桌面 v4 以当前会话、请求、尝试和许可完全匹配的 `ui_observed` 回执为依据，经[账本](../../src/channels/adapters/wecom-peashot/desktop-ledger.ts)持久化成功才结算该段。单独的同文消息、失联和未核实的界面观察均不能作为受理证据。受理不代表客户收到或已读。

<a id="wecom-schema"></a>

## 数据模型与字段

[数据库迁移](../../supabase/migrations/20261229090000_hosting_accounts.sql) · [成员管理](../product/organization-members-and-business-accounts.md#两种托管方式)

| 核对事项 | 依据 |
| --- | --- |
| 小组负责人 | `tenant_members.hosting_group_id` 非空唯一。交接和解绑在同一事务联动新旧负责人和组内 Stride 账号。空组仍持有设置 |
| 同一个企微号 | `hosting_accounts` 按 `(corp_id, wecom_user_id)` 唯一。首次手工绑定分配 `wb_` 加无连字符 UUID。原 Stride 编号沿用，换 `wxid` 仅更新收发地址。历史和动作仍使用稳定 `bot_im_id` |
| 负责成员 | 读 `hosting_accounts.member_id`。同组织多个 Stride 号可共用成员。PeaShot 账号的非空成员唯一，`group_id` 为空。本人登录身份以 `tenant_members.user_id` 查成员，再比对成员主键和组织 |
| 被动回复 | 读当前账号的 `hosting_enabled`、版本和生效时间。Stride 校验真实目录、小组和组织，不要求负责人在线。PeaShot 校验个人绑定、有效成员和执行连接 |
| 组开关 | `system_config.group_blacklist` 只作为组级设置。组开关与账号状态一起提交，新号和转组自动继承。主动回访、提醒与群任务仍执行自己的许可和频控 |
| 官方连接 | 受限的 `system_config` 键 `wecom_corp:<CorpID>` 存 `name`、唯一的 `archiveConnectionId`、正整数 `revision` 和 `credentialRef` 文件名引用。配置变更须递增版本。旧停用引用保留在 `inactiveRef`，不自动开始读取。浏览器无权读取凭据配置 |

### 当前授权和历史归属分开查

- Stride 按事件发生时的 `hosting_bot_memberships` 和 `hosting_group_ownership` 确定组织。官方消息按已验证企业和员工对应的稳定账号确定组织。保留原会话与联系人编号，归属冲突不猜测。未分配的历史带 `wecom_identity_pending`，后续绑定不改变其原始归属。
- 官方消息按企业和官方 `msgid` 生成 Cake 主键，另存原始 `msgid`、`seq` 与员工标识。双来源原始消息号相同且组织、企微号、客户、方向一致时，补全已有历史的官方证据或 Stride 地址。消息号不同时保留两条记录。只有选定渠道能触发回复。
- 发送时重新校验当前渠道、成员或目录、账号版本及会话。原企业、员工、组织不可直接覆盖。旧回合只按冻结的渠道及原尝试号对账。

### 保持原账本和消息来源

[会话详情](../../src/biz/message/repositories/chat-message.repository.ts)在新投影读失败时只重查一次原字段集，始终沿用相同的租户可见视图和会话过滤。旧视图中的 `stride-primary` 可确定来源，其余缺少证据的行显示未知。该兼容仅用于历史展示。授权和发送不会在缺少关系表、冻结路由或许可字段时跳过校验。

聊天记录将官方存档渠道显示为 **PeaShot**。总部和组织账号都在权限过滤后调用[发送方查询](../../supabase/migrations/20261230183000_peashot_reply_senders.sql)，仅为己方单聊文本补充可选的 `replySender`。原始 `source`、人工接管与自动回复逻辑不变。

- **AI 发送**要求动作成功，并有指向该条存档的核验回执，或桌面回执和许可时段内的存档原文一一对应。核对范围限定在同一组织、账号、连接和会话。
- **真人发送**是推断。己方实时存档入库时，只有身份已核实且消息时间不早于本次绑定生效时间，才将当时的托管渠道写入 `payload.archiveHostingChannel`。仅在快照为 PeaShot、企业与员工身份匹配、发送时没有对应的桌面发送许可时显示真人。企微存档本身不提供操作人身份。
- 切换渠道后不按账号当前配置反推历史。缺少渠道快照的旧消息、切换后才到达的切换前消息仍可凭回执核实 AI，无法核实时只显示渠道。Stride 回调沿用原有来源标签。
- 候选人来信、回执未定、同文冲突及查询失败时只显示渠道。发送方查询超时不重试，连续失败达到熔断阈值后只暂停该查询，聊天记录照常返回。

| 位置 | 保存内容 |
| --- | --- |
| `chat_messages` | 复用 `hosting_connection_id`，由数据库按已登记的连接写入 `channel_type`。保留 `upstream_msgid / archive_seq` 作为逐条来源证据。`ingress_hash / ingress_version / ingress_pending / ingress_claim / ingress_expires` 用于冲突识别和恢复 |
| `agent_reply_inputs / agent_reply_turns` | 保留每条输入和原回合、审核分段、租约及恢复协议 |
| `agent_action_records / agent_action_evidence` | 原动作新增 `wecom_route / wecom_permit / wecom_desktop_evidence / wecom_receipt_id`，逐次记录渠道快照、单次许可、端侧结果、唯一受理凭证 |
| Redis | `wecom:archive:seq:{corpId}` 保存最后一整页的十进制进度，无 TTL。独立租约、补历史标记、退避和追平标记随主体隔离。每个环境用独立 Redis 命名空间 |

## 迁移顺序与新旧读写

按文件时间顺序应用 12 月 22、23、28 日的迁移、[单号迁移](../../supabase/migrations/20261229090000_hosting_accounts.sql)、[Stride 升级迁移](../../supabase/migrations/20261229100000_stride_continuity.sql)和[桌面回执迁移](../../supabase/migrations/20261229110000_desktop_receipts.sql)。迁移先核对组织和原绑定，迁出企业配置，回填账号及小组设置，然后切换视图、触发器与函数，删除旧关系表。旧开关或旧绑定残值不能恢复授权。PeaShot 需要本人重新建立执行连接。

### 从 v11.25.2 升级会话接续

先应用[会话接续迁移](../../supabase/migrations/20261230120000_stride_conversation_continuity.sql)，再滚动升级应用。旧版五参调用按托管账号判断渠道，新版显式区分 Stride 与官方存档。长期记忆只补归属唯一且没有键冲突的行，未定位的旧记忆保持隔离。历史待核实消息不回写、不补发。

平台号未变且通过核验的 Stride 账号即使开通存档，也能用完整原生地址接收暂缺外部号的首次来信。己方回执须有唯一客户证据。两个来源按同一上游消息号、租户、账号和方向对齐，仅在官方身份未指向其他历史会话时补齐原来信的空外部号。官方存档自身必须有外部号。

同一外部号的联系人一致时，优先沿用唯一官方会话。只有 Stride 历史时，优先匹配本次 Stride 地址，其余按最近活跃时间续接。不同联系人或多个官方会话时，官方入口拒绝合并。跨账号、外部号冲突和记忆企业编号冲突仍会拦截。用 `bash tests/supabase/hosting-isolated.sh` 验证新旧阶段和重复迁移。

### 从 v11.24.3 升级 Stride

1. 先在测试环境演练。发布前重新核对实时名册与已登记的组织、平台号、小组、负责人、组开关、全局 AI 开关及未决动作。确保回调入口在切换期间能保留或重试请求。让旧实例结束已接收的聚合和发送任务，停止旧写入与目录同步，再迁移。旧版的发送逻辑和名册格式与新版触发器不兼容。
2. 生产启动在监听 HTTP 和启动队列前[核实名册](../../src/biz/center-dashboard/hosting-bindings.service.ts)。旧快照未携带企业、员工标识时，读取完整实时名册并在同一事务内补齐，再逐号核实。实时号缺失、小组冲突、身份不完整或复查失败时停止启动。已核实的实例重启无需再次拉取上游。切勿仅回滚镜像、重放旧队列或换渠道补发。
3. 对照[只读汇总](../../scripts/peashot/hosting-audit.sql)，核实 `stride_verified` 与原有效 Stride 数一致，`stride_enabled_verified` 与原开通数一致，归属、负责人、组开关无差异。核对未决记录保留原请求号和尝试号。放量后核对第一条自然来信、原地址发送与回执，等一个目录同步周期后复查。遇到差异先停派并保留现场。

旧快照、现有归属和实时名册共同确认的同一在托号，沿用最近一次目录核验、归属或开关变化中最晚的时间，最多保留原来五分钟的回复窗口。新号、转组、复托不沿用旧授权。

用 `bash tests/supabase/hosting-isolated.sh` 验证老快照、开关、错组回滚和原尝试。用 `bash tests/channels/gateway/wecom-full.sh stride-restart` 验证企业与小组回调、启动期间的首条来信、进程中断、重放、原地址及回执去重。两者都使用隔离服务。

### 后台与 Stride 迁移

1. 记录旧账号与未决动作的基线。迁移完成后使用[迁移后只读核对](../../scripts/peashot/hosting-audit.sql)，对照组、号、负责人、开关、旧消息与未决尝试。
2. 在「账号管理」中填写负责小组及可选的企业 CorpID、员工 UserID。可以单独绑定 PeaShot，不依赖企业登记、虚拟小组或 Stride 目录。绑定成功不授予官方存档读取权限。
3. 刷新 Stride 目录时核实企业、员工和真实平台号。缺身份、缺归属或选择了其他渠道时停止被动回复。同步和个人绑定均不隐式切换渠道。切换前先停派、核对原动作和历史，再单独处理渠道变更。
4. 只在配置了企业授权与有效凭据的服务端启用官方读取。授权撤销后移除有效凭据引用并更新版本，保留历史、游标和原请求凭证。

## 官方读取

[Finance v4 接入与禁网验证](../../src/channels/adapters/wecom-peashot/official-read.md)使用 Node 24 同容器常驻子进程。已在 Docker Linux ARM64 验证预编译 Koffi 3.5.1 和腾讯动态库。真实企业授权、存档解密和延迟另验。GetChatData 覆盖企业流，先核准整个可读范围。严禁只凭一个已授权会话开启读取。

| 启动配置 | 说明 |
| --- | --- |
| `WECOM_ARCHIVE_ENABLED` | 显式设为 `true` 才启动轮询与辅助回调。追平后，符合托管条件的新消息可进入回复流程。仅需核对迁移时保持关闭 |
| `WECOM_ARCHIVE_CREDENTIAL_DIR` | 受信目录的绝对路径。按 `<credentialRef>.json` 读取，仅属主可读写，拒绝符号链接、跨企业凭据及无效字段 |
| `WECOM_DESKTOP_ENABLED`、`WECOM_DESKTOP_EXECUTE` | 分别控制独立 TLS 监听和 v4 写任务。两者独立，先只开监听 |
| `WECOM_DESKTOP_HOST / WECOM_DESKTOP_PORT` | 默认绑定 `127.0.0.1`。启用时指定监听端口 |
| `WECOM_DESKTOP_CERT / WECOM_DESKTOP_KEY` | 服务器证书链和私钥的本机文件路径，不随源码分发 |

凭据目录 0700，配置和各版本私钥 0600。配置字段为 `corpId`、`archiveSecret`、`customerSecret`、`financeLibrary` 和 `privateKeys`，后两者分别为库绝对路径和版本号到 PEM 绝对路径的映射。可配 `certPath`、`excludedEmployees` 和 `callback`。成品镜像建议明确指定 CA 文件 `/app/finance-ca.pem`。不再接受外部程序路径。SDK 和凭据在运行时由仓库外只读挂载，私有文件轮换或主体版本变更后对应令牌与子进程失效。

常规应用由 [ArchiveSource](../../src/channels/adapters/wecom-peashot/archive-source.ts)在持有企业租约时按需启动拉页进程，媒体读取独立排队。子进程只负责 C 调用、解密和基础校验。认证、客户资料、归属、持久化、调度和游标均留在主进程，Stride 沿用原入口。每页去重客户，许可和同意按页最多复用 5 秒。头像二进制只在证据核验时下载。

- 只对确认的群聊、内部互聊、已批准排除的员工、企业切换和授权事件分类过滤。明确不同意不存正文，身份或同意无法核实则停页。保留七类内容。图片和表情保存 SDK 引用，调用模型前读取媒体。撤回和不支持的类型仅保留历史，不能作为执行依据。原始页全被过滤仍提交末序号，仅明确空页能追平。已知五天未追平时停止并告警。

- 每秒检查已启用企业，每轮最多连续读 8 页，每页最多 100 条。慢请求不会在同一企业重入。单页未全部持久化、解密失败或无法核实归属时不前移该页进度。租约 60 秒，操作间续租，过期持有者不能提交。首次启动或丢失进度先补历史。丢键时 `wecom_archive_anchor` 只取最后入库的原序号和原消息号，重放必须同时命中两者并追到空页。若可读取窗口已越过原记录、返回空页或相同序号对应其他记录，保留核对位置，告警、退避并拒绝派发。序号可以稀疏，不能仅凭跳号推定丢失。
- [存档游标](../../src/channels/adapters/wecom-peashot/archive-cursor.ts)的追平标记有效期为 12 秒。实时页没有受管外部单聊时，只能延续与原进度、企业版本相符的有效标记。只要有受管单聊，包括只有一条己方消息的短页，都先清除标记，完成入库后继续拉到空页。空页提交前再次核验目录和凭据版本。
- `GET /channels/wecom-peashot/archive/:corpId` 验签并返回解密回显。`POST` 只接受已核实的 `msgaudit_notify`，会合并重复唤醒。通知不写正文、不推进序号、不绕过退避。应用普通消息回调不能代替读取器。
- 员工存档许可、外部单聊双方和消息发生时的客户同意均已核实，且 `externalcontact/get` 首页明确返回数字错误码 `84061` 时，保留原会话及消息，仅存历史。客户类型记为未知，昵称和头像留空，不触发回复或接管。资料恢复或消失后重放，按首存类型核对完整消息摘要，保留原记录。续页异常、其他错误和身份冲突仍停页。
- 排查时看 `archive_progress` 的脱敏主体、页请求数、原始条数、各类过滤、有效数、插入与重复计数、末序号及追平标记。`profileMissing` 统计按上述规则处理的消息数。遇到 `archive_page_held` 先查阶段和权限。不能根据最大序号估算精确积压数，不能手工跳过疑难页。若第一批包含绑定前历史，先确认历史归属和可读时间边界。

## 同号整轮与空闲轮换

[投递服务](../../src/channels/gateway/delivery/delivery.service.ts)按账号串行处理同一轮的全部分段、换票和结算。打字速度和段落间隔仅用于 Stride。PeaShot 正常发送和断点续发都跳过模拟打字，每段仍要等待前段确认、复查暂停并单独取得许可。来信聚合、错误退避和授权期限保持原有规则。

[PeaShot v4](../../src/channels/adapters/wecom-peashot/desktop-connection.ts)在派单前和每次签发前都检查存档。落后时每 250 毫秒复查一次，同进程的同企业、同版本空页提交可提前唤醒复查。唤醒后仍须核对 Redis 的进度、版本和追平标记。两个阶段各自从首次发现落后起最多等 12 秒，受原派单和连接期限约束，许可等待还要预留 1 秒。

- 派单前追平后重新核对绑定、来信、联系人和会话末尾。未追平则保留 `reply_pre_dispatch_check_unconfirmed`，不下发任务。同轮重复领取会延期，其他号可以并行。
- 首段填稿后申请许可。后续段在派发前按段申请，存档落后时允许等追平后再查一次。暂停、黑名单、全局开关和目录并发读取，目录只合并在途 RPC。等待存档追平后整组重查。仅在调用 `wecom_issue_permit` 前允许等待，签发请求发出后禁止重试。签发成功后再次核对当前绑定、成员、开托状态、会话和期限，再随首段的 `task.commit` 或后续段的 `task.dispatch` 下发许可。若 A1 后出现客户来信或人工接管，后续段停止。

排查许可耗时可查看 `desktop_permit_timing`。首段从收到准备帧、后续段从预签发开始计时。`preissued` 标记预签发。到签发复核结束或停止的 `totalMs` 包括排队 `queueMs`、存档等待 `archiveWaitMs`、检查 `checkMs`、签发事务 `issueMs` 及签发后复核 `postCheckMs`。事件另含段序号和是否进入提交阶段，不记录会话、许可标识或聊天内容。提交不代表桌面已发送。

[联系人核验](../../src/channels/adapters/wecom-peashot/desktop-contact.ts)以最后一条本轮来信为锚点，按方向、正文或媒体类型核对连续记录。单条与同文均有效。锚点后的官方记录必须按顺序匹配本轮已成功的前几段，只有尚未归档的部分才从账本补入。即使两段内容相同，也按段序逐条计算。[许可和回执事务](../../supabase/migrations/20261229110000_desktop_receipts.sql)在发许可时重查输入与接管状态，回执按连接、企微号、`externalRequestId`、`dispatchAttemptId` 和 `permitId` 核对。匹配的 `ui_observed` 直接结算，无需等待存档。`duplicate` 不重复推进，`not_sent` 结束该次尝试，`unknown` 停派整号，保留原尝试待核实。

[桌面宿主](../../src/channels/adapters/wecom-peashot/desktop-host.service.ts)在五分钟连接剩余不超过 65 秒时停止派新段，留出 60 秒任务预算与回执时间。在途段要先收完回执并入账。空闲时以 `4001` 发起换票，保留原队列位置和已有心跳租期。最多等 30 秒，且不超过原尝试期限。PeaShot 重新确认员工，重新取票。Cake 核对同一授权、设备、路由与当前任务后才继续。连接到期立即失效，撤权和未知结果以 `4003` 停用。不能凭重连重新执行已发段。

## WSS 与对账

桌面宿主先用 Cake 本人登录身份调用 `GET /channels/wecom-peashot/me`，与私有配置逐项比对，再请求 `POST /channels/wecom-peashot/ticket`，请求体含 `version / deviceId / imBotId`。**目标校验链**为已验证的登录身份 → `tenant_members.user_id` → `tenant_members.id` → `hosting_accounts.member_id` → 同组织的 PeaShot 号及其官方连接。设备标识仅限定本次会话，客户端不可自报成员或企业取得授权。现有票据 30 秒、单次有效，返回值仅交给对应进程。用 `Authorization: Bearer <ticket>` 连 `wss://<host>:<port>/channels/wecom-peashot/desktop`，不能把令牌放在 URL。每个会话最长 5 分钟，重连重新取票。退出调用 `POST /channels/wecom-peashot/revoke`，Roll 真实退出联动另验。

| 协议 | 允许行为 |
| --- | --- |
| v3 | `observe` 注册，登录本人通过 `POST /channels/wecom-peashot/probe` 提供 `imBotId / chatId`。核对昵称、头像及当前会话的连续记录。成功只得 `not_sent / dry_run` |
| v4 | `execute` 注册。凭据、版本、会话、设备、租户、企业、员工、托管账号、连接均要相符。首次注册和心跳有超时限制，后续心跳超时 40 秒会断开。任务和结果还要匹配原请求及尝试 ID |

v4 的 [帧定义](../../src/channels/adapters/wecom-peashot/desktop-connection.ts) 和 [测试对端](../../tests/channels/gateway/wecom-desktop.spec.ts) 是 Cake 侧契约。桌面发送 `device.register`，收到 `device.ready` 后发送 `device.heartbeat`。首次已登录且未暂停的 v4 心跳启用托管，后续续期不改变版本。计划轮换沿用原有心跳租期。意外断联、暂停、撤权或超时自动停托。最近消息逐条比对方向、文本或媒体控件类型，不能跳过最后一张图。Cake 核验身份和连续记录后下发 `task.dispatch`。首段仍需 `task.prepared → task.commit`。续发（`index >= 1`）的派发帧顶层携带独立的 `permitId`，端侧无须再请求许可，回执 `task.result` 必须带回原许可，未写稿即停止也一样。数据库仍逐段检查回合、前缀和最新输入。每段有独立的许可与回执。两端使用相同的[脱敏契约样本](../../tests/channels/gateway/wss-v4.json)。主联调在隔离桌面完成一次点击。丢回执后新连接只取新票，不重复派发。

升级先更新 PeaShot，再更新 Cake。旧版严格解析器会拒绝新增字段。能忽略该字段的旧 v4 若仍提交准备帧，Cake 只回一次同一许可，重复请求即断开。全部执行器升级并确认不再发送续段准备帧后可移除该兼容分支。回退时先退 Cake。无需 SQL 迁移。

存档同步并发核实同意状态与联系人资料。明确拒绝的事件不预取，核验结果不允许时不会入库或触发回复。仅存档分类使用 30 秒有效的详情缓存，按企业、员工、外部联系人及凭据和配置版本隔离，异常与 `84061` 不缓存。每页终核账号和凭据。发现候选消息即清除追平标记，只有后续空页提交后才能恢复并通知。

**结果未知时先停派。** 不允许补点、重发、跨渠道补发或把相同文案直接判为成功。管理员核实原始尝试后，可调用 `POST /config/wecom/confirm-receipt`，传 `corpId / requestId / attemptId / messageId / verifiedOriginalAttempt=true`。其中 `messageId` 是已入库的 Cake 消息 ID。服务端校验企业、连接、租户、账号、会话、方向、原文、许可时间及唯一性。同文有歧义则继续待核实。确认后幂等追加原动作证据，对仍在 planned 阶段的原回合终止续发期限，由 ActionRecoveryService 与 ReplyRecoveryService 依次核实并只结算已受理前缀。已超过恢复窗口且进入人工复核的历史回合仍需按原账本复核，不能重开生成。受理、对方收到和已读分别判定。

**回退顺序**　先暂停对应 Stride 小组或撤销 PeaShot 桌面票据和连接，保留原进度与所有在途凭证。已发出许可按未知处理并核实。确认无未决动作，再核验 Stride 目录、小组及切换时间，通过同一账号行变更渠道，确认首条新消息只投一次。不得删除账号、清游标、回退到旧 JSON 或卸载迁移来恢复服务。
