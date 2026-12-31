# Cake 账号管理与企微单聊验收记录

2026-12-29 · **共享测试库上次验证至 `20261229090000`，企微可解密窗口与库中 12 条消息逐条一致。生成、审核和模拟 WSS 派单已在隔离环境验证。仍缺同一条消息在两端的真实原始编号。** 本次未真实外发。最新状态见[单号托管验收清单](../todo/stride-peashot-hosting.md#5-验收清单)。操作入口见[渠道指南](wecom-channels.md)。

## 当前版本的隔离复验

### 12 月 31 日 PeaShot 续段预签发与并发许可检查

本次仅改应用层和[协议样本](../../tests/channels/gateway/wss-v4.json)，未更改迁移。先更新 PeaShot，再更新 Cake。旧版严格解析器会拒绝新增字段，能忽略扩展的旧 v4 如仍发送准备帧，只可收到一次相同的许可。详见[升级与回退](wecom-channels.md#同号整轮与空闲轮换)。

| 证据 | 本次复验 |
| --- | --- |
| 本地自动化 | 类型检查、改动文件 Prettier 和 ESLint、后端构建及 55 条业务规则通过。定向测试 6 套 113 项通过，另 1 项需要临时 TLS 的测试在网关隔离环境通过。覆盖四项并发校验与拒绝顺序、目录请求合并、存档详情缓存失效、首段两阶段授权、续段预签发和兼容回包。 |
| 模拟对端 | `wecom-local.sh` 16 套 187 项通过，另 4 个双进程场景在 `wecom-full.sh e2e` 的 5 项测试内通过。`regression` 102 套 1653 项通过。丢回执与同文歧义各仅一次模拟点击，歧义保持 `unknown`。Stride 重启重放无重复发送。5 个存档中断点均在自然过期后恢复，末页缓存 6 条、待处理 2 条。 |
| 真机 | 未连接实际企微客户端。两端申请与回执使用本机回环，不代表 macOS 或 Windows 实际发送速度。 |
| 真实服务 | 未部署、未触达联系人。上线验收须分别核对首段、连续 4–6 段、插话、人工暂停与界面干扰。生产 `checkMs ≤ 250 ms` 待实测。 |

[固定延迟回归](../../tests/channels/gateway/desktop-archive.spec.ts)使用虚拟时钟。暂停、黑名单、总开关和目录各耗时 200 毫秒，其余模拟依赖即时返回。四项并发后 `checkMs` 为 200 毫秒，许可检查与账本共享一次在途目录读取，签发后再次读取模拟目录耗时 200 毫秒，合计 400 毫秒。测试不将模拟值当作生产耗时。

### 12 月 31 日 PeaShot 逐段许可和打字延迟

| 证据 | 实测及边界 |
| --- | --- |
| 本地自动化 | Cake 后端类型检查、构建、前端构建、改动文件 ESLint 和 55 条业务规则通过。[分段投递](../../tests/channels/wecom/message/services/delivery.service.spec.ts)核对 PeaShot 首发与恢复都不计算打字延迟，第二段前暂停仍拦截。显式 Stride 和省略连接的旧请求保留原等待 |
| 模拟对端 | 隔离 PostgreSQL、PostgREST、Redis、回环 WSS 下 `wecom-local.sh` 16 套 172 项通过，另 4 个双进程用例在 `wecom-full.sh e2e` 的 5 项测试内通过。`regression` 102 套 1653 项通过。`interrupt` 丢回执、`ambiguous` 同文歧义都仅模拟点击一次，歧义保持未知。`stride-restart` 重放未增加发送次数 |
| 真机 | 未操作 macOS 或 Windows 企微。窗口焦点、存档回流和多段端到端耗时待真机验证 |
| 真实服务 | 未发布、未向真实联系人发送消息。需要在实际服务中按段比对 [许可分项计时](wecom-channels.md#同号整轮与空闲轮换) |

[固定延迟模拟](../../tests/channels/gateway/desktop-archive.spec.ts)从收到 `task.prepared` 计时到发出 `task.commit`。目录读取 100 毫秒、成员读取 80 毫秒、行动许可复核 400 毫秒、签发事务 100 毫秒，其余模拟调用即时返回。与 `4f346bf3` 对照，存档已追平时从 800 降至 600 毫秒，账本自身的目录读取从 6 次降至 2 次。存档在 2500 毫秒时追平，同进程唤醒从 3400 降至 3100 毫秒，跨进程仅靠定时复查为 3250 毫秒。模拟固定了存档时间，未测量真实入库或网络耗时。

### 单号托管初次复验

[升级步骤](wecom-channels.md#从-v11243-升级-stride)包含 [Stride 接续](../../supabase/migrations/20261229100000_stride_continuity.sql)和[桌面回执](../../supabase/migrations/20261229110000_desktop_receipts.sql)。两份增量均已在本地临时库回放，尚需在共享测试库按顺序核对。

网关复验启用[双进程测试](../../tests/channels/gateway/desktop-turns.spec.ts)后，15 套 136 项通过，包含不同账号并发与同号重复领取保护。端到端合成场景核对了 3 次生成与审核、1 次模拟桌面点击和 2 次模拟 Stride 发送。3 个回合均已结算，各有一份受理证据。未验证真实发送或收件。

### 准生产阶段 2 隔离复验

- [同号整轮与空闲轮换](wecom-channels.md#同号整轮与空闲轮换)由两层测试覆盖。`wecom-local.sh` 在隔离 PostgreSQL 运行[分段断言](../../tests/channels/gateway/wecom-segments.sql)，核对连续同文、存档滞后、归档追平、来信和人工接管。[联系人测试](../../tests/channels/gateway/desktop-contact.spec.ts)逐条补入两条同文记录，验证部分归档和完全归档的上下文一致。网关 Jest 15 套通过，132 项通过，4 项独立进程测试在 `wecom-full.sh e2e` 中启用。
- [独立进程测试](../../tests/channels/gateway/desktop-turns.spec.ts)使用[测试宿主](../../tests/channels/gateway/desktop-turn-host.ts)、内存账本和真实回环 WSS。5 项通过，其中 4 项跨进程。A1 尚未归档时轮换后继续 A2，点击依次为 A1、A2、A3、B1、B2、C1。A1 后新来信时只停 A 的后续段。未知结果后无补点。强杀并重启 Cake 测试宿主后重新取票，旧许可未触发点击。另 1 项检查不同号并行和同轮防重。
- [完整链路](../../tests/channels/gateway/wecom-full.ts)独立验证真实 Cake 服务与隔离账本。官方己方消息尚未归档时已观察到 1 个 `acked` 回合、1 个 `succeeded` 动作、1 份受理证据。重放同一回执和后续存档未增加受理数。最终桌面与 Stride 合计 3 个回合、3 个动作、3 份受理证据。
- `interrupt` 点击后丢回执，先保持未知，经核对唯一原尝试后恢复结算。`ambiguous` 出现两个不同消息编号的同文记录，仍为未知。两个场景均只点击一次。
- `stride-restart` 有一次等待发布进程就绪超过 20 秒，单独复跑通过。收到两份 HTTP 应答后强杀发布进程，恢复后仅产生 2 次 Stride 发送。精确回调重放只新增 1 份完成证据，未新增动作或发送。
- `wecom-full.sh regression` 覆盖 Stride、鉴权、消息、动作与回合等 102 套 1634 项，全部通过。Cake 后端构建、类型检查和本次变更的 16 个 TypeScript 文件格式与 ESLint 检查通过。
- 本轮使用模拟桌面、合成存档与模型替身。未接共享库或真实服务。macOS 企业微信 5.0.16 建连时的独立员工核验、写稿后唯一具名发送按钮与实际收件仍待另行授权实测。Roll SSO 在本轮范围外。

以下分批记录保留当时版本、样本和计数。当前桌面结果以[回执核对](wecom-channels.md#wss-与对账)为准，隔离测试命令见[本机隔离复验](#本机隔离复验)。

## 12 月 29 日 Stride 升级复验

- 临时合并 `origin/develop` 的 `4da201d5` 与本地改动，构建、类型检查、AppModule 装配、55 条规则、1,634 项业务回归和 174 项网关测试通过。主动复聊、群任务等定向测试另行执行，覆盖范围有重叠。
- [旧名册升级](../../tests/supabase/stride-legacy-check.sql)用 17 个组、12 个仅带平台号和小组信息的合成账号，复验全部身份、归属、负责人和 6 开 6 关。名册不完整时事务回滚。旧未决动作保留原请求和尝试，错误请求号不能追加证据。
- [重启回放](../../tests/channels/gateway/wecom-full.ts)模拟重启期间到达的企业和小组回调，覆盖旧会话漏传外部号和新客户首条消息。HTTP 应答后强杀回调进程。重复投递后两个原地址各发送一次，原请求号与账本一致，重复己方回执只追加一份完成证据。双渠道联调另验停托不发、复托不补发，以及同一消息两种到达顺序。
- 使用本机 PostgreSQL、PostgREST、Redis 和模拟 Stride 对端。生产入口在停机期间能否保留或重试回调、上线后自然来信及真实送达情况仍须在发布窗口核对。

## 12 月 29 日单号托管复验

- Cake 前后端构建、静态检查和 55 条业务规则校验通过。Jest 完整分片共 585 套、10,102 项通过，另有 6 套、80 项跳过。另跑隔离网关 174 项、数据库及回复链 1,620 项、PeaShot 本地测试 160 项。各批覆盖范围有重叠，不能相加。
- [迁移夹具](../../tests/supabase/hosting-accounts-sample.sql)覆盖 17 组、6 个空组、12 个 Stride 号，逐号核对负责人及 7 开 5 关。保留已有个人绑定、历史和原尝试，重跑和回滚均核对。PC 在 1440×900、1920×1080 核对双输入框和按号明细。
- [隔离网关](../../tests/channels/gateway/wecom-local-stack.spec.ts)覆盖 5 个合成客户的 10 条早期记录、未知员工隔离与重放。两端模拟联调完成 3 次生成与审核、1 次桌面模拟点击和 2 次 Stride 模拟发送。此轮使用模型替身和模拟桌面。

### 共享测试库与官方存档

| 核查项 | 12 月 29 日实测结果 |
| --- | --- |
| 共享测试库 | 项目标识与测试连接一致，与生产不同。只推送 [20261229090000](../../supabase/migrations/20261229090000_hosting_accounts.sql)，原版本为 `20261228091000`。迁移后再次预演，无待迁版本。旧绑定和企业表已移除。 |
| 账号 | 17 个组的负责人保持不变，含 6 个空组。12 个 Stride 号逐号核对企业、员工、平台号、组、组织和负责人，7 开、5 关。Dashboard 显示 13 个账号。PeaShot 保留个人绑定、清空组号，托管关闭，旧存档凭据引用保持停用，不能领执行任务。全局 AI 开关未改。 |
| 历史 | 官方复查覆盖 7 位联系人，其中 5 位同意。12 条记录均早于初次绑定，迁移前后逐行摘要一致。租户可见视图和 `ChatSessionService.getChatHistory` 均读回 12 条。入站待处理、该号回复输入、发送动作及未决发送均为 0。 |
| 隔离回放 | 按真实会话分布、方向及相对时间重建 12 条脱敏事件。建联前后各重放一次，历史仍为 12 条，生成、审核及动作均为 0。v4 建联后复用一条来信的通用短句，赋予新事件编号及时间，首投后再投两次。仅新增 1 条历史、1 个回复输入、1 个回合、1 次审核、1 个任务与 1 次模拟点击。当时版本的桌面返回 `ui_observed`，动作保留 `unknown`，未计为送达。没有收到建联后的自然来信。 |
| 同号双来源 | Stride 实时名册与官方存档权限、客户联系可见范围有 4 个同企业同员工的交集。PeaShot 测试号不在该名册。共享库中 12 条原始消息号均未找到对应 Stride 回调。现有样本不能判定真实两端消息号是否相同。 |

**本次修复。** 当官方记录先到、Stride 回调使用相同上游消息号时，入站复用了存档主键。队列消费时按 Stride 连接和该存档主键查归属，数据库判定连接不符，丢掉了应回复的输入。[接收端](../../src/channels/gateway/ingress/channel-intake.service.ts)现在把 Stride 原始号保存在可信接收信息中。[管线](../../src/channels/gateway/ingress/pipeline.service.ts)按原号核实事件归属，回复输入仍指向唯一历史主键。无需额外迁移。

在本机隔离环境分别回放两种到达顺序。原始号相同时每组只存 1 条，原始号不同时每组保留 2 条，每组都只生成、审核并模拟派单 1 次。[双进程联调](../../tests/channels/gateway/wecom-full.ts)已固定两种到达顺序的同号回归。修复后 60 项定向测试、174 项隔离网关测试、源码与测试类型检查、后端构建通过。两批测试有重叠。

以下保留原方案的历史验收记录。当前迁移与验收结果以上述复验和最新清单为准。

## 四类证据（原方案验证记录）

| 类别 | 实际证据及边界 |
| --- | --- |
| 本地自动化 | Cake `ci:check` 通过，583 套通过、6 套跳过，10,067 项通过、80 项跳过。Web 构建通过，业务规则 7 个主题 55 条通过。两组指定 Jest 分别 158 通过、14 跳过和 780 通过、4 跳过。另跑真实临时 PostgreSQL、PostgREST、Redis 的 Gateway 19 套 151 项。原 Stride、鉴权、消息及账本回归 102 套、1,613 项通过。PeaShot `pnpm verify` 通过，含类型、构建、153 项单测、11 项链路及离线演示，`realDesktop=false`。另用已安装的 Roll Core 客户端连接临时端口，默认只读实例检查及受管启停 2 项通过，未调用实际桌面。不同入口有重叠，不相加 |
| 本地自动化中的 Auth | [独立数据库脚本](../../tests/supabase/hosting-isolated.sh)新建内部网络、临时 PostgreSQL 17.11、GoTrue v2.177.0 与 PostgREST v12.2.12。由 GoTrue 自行迁移 `auth.users`、`auth.identities`、`auth.sessions`。本地补齐 Supabase 角色及 JWT 辅助函数，顺序执行 219 份 Cake 迁移。通过 GoTrue 管理接口创建虚构手机号用户，密码登录成功，核对手机身份、会话、Cake 成员和仅个人绑定。用该登录令牌通过 PostgREST 调用 `current_dashboard_account()`，服务角色用同一成员 ID 读取列表和渠道目录。注销后复用原登录令牌返回空。未发短信，未使用现有账号 |
| 模拟对端 | [双进程](../../tests/channels/gateway/wecom-full.ts)走 Cake AppModule、Gateway、Bull、生成、审核、动作账本、TLS WSS 与独立 PeaShot 进程。存档、客户资料、登录、模型、Stride HTTP 和桌面均为替身。主流程 3 次生成和审核、模拟桌面点击 1 次、Stride 测试端 2 次，最后 16 条历史、5 份输入、3 个回合、3 个动作、4 条证据。旧票拒绝、强制断线、同文歧义和 Stride 进程重启另测。PC 用实际前端，账号目录接口为测试响应，配置接口接隔离 HTTP。浏览器没有连到上述 GoTrue 实例。Roll 互通使用模拟受管宿主，Cake 本人开关和版本复核在双进程里另测 |
| 真机 | 本轮授权后只读检查了 Mac 企业微信 5.0.16，窗口可访问但不可见，未识别到单聊主窗，未确认当前员工。此前[真机记录](../../../peashot-agent/docs/archive/Cake与PeaShot真实全链路验收记录.md)确认过 5 条入库，含 1 条人工己方消息，自动回复 0 条。5.0.13 主窗当时未找到常驻的独立员工号、姓名与企业，也未见唯一具名发送按钮。没有本轮真机点击或收件证据 |
| 真实服务 | 已核实 Supabase 测试项目的 API 地址与测试库一致，区别于生产项目。测试库 HTTPS 接口 5 次只读 HEAD 均返回 200，未取业务行或写入。未访问生产、真实登录、官方存档、Stride、日常 Roll 工作区或付费模型。没有实际迁移存量、验证真实地址可得性、发送或收件。模拟端点击、服务端受理、收件人实际收到须分别记证 |

## 第 7.2 节逐项核对

下表结果限定在以上本地和模拟边界。涉及未接入的真实对端时，明确列出仍需确认的结果。

| 编号 | 验收结果与复验位置 |
| --- | --- |
| 01 | 同一组长的 A、C 走 Stride，B 个人绑定 PeaShot。七列主表两个标签，明细同表逐号展示。核对[双绑定事务](../../tests/supabase/hosting-dual.sql)、[PC](../../tests/channels/gateway/wecom-pc.mjs)及[入站](../../tests/channels/gateway/wecom-intake.spec.ts) |
| 02 | 只输入企业与员工 ID 可开户及改绑，无 Stride 目录请求。官方连接下建立单号归属，组长可不负责小组。本人取票、不同成员拒绝和只读探测通过。隔离 Roll Core 仅能调用本机提供的固定方向开关，重复调用和连接确认失效受限。Roll SSO 自动识别留待后续 |
| 03 | 按号停托和解绑定，B 切换后重用稳定号，切回对应组并清空个人绑定。原票失效，A、C 仍保留授权。见[关系测试](../../tests/channels/gateway/wecom-relations.sql)及[双绑定事务](../../tests/supabase/hosting-dual.sql) |
| 04 | 未绑、空组、同渠道唯一性、组织越权、交接与撤销、仅改一侧、两侧失败全回滚。独立数据库会话同时用旧值争同一绑定，仅一方成功。人为误配样例不自动跨渠道查重、合并或改路由 |
| 05 | [桌面授权](../../tests/channels/gateway/wecom-desktop.spec.ts)和双进程验证本人、员工、单聊、连续记录、原稿、单次提交与回传。v3 无写入，v4 仅一次模拟点击。断线不补点，双份同文无法归因时保持未知，唯一原尝试经核对后幂等结算 |
| 06 | Chromium 1440×900 和 1920×1080 通过。七列、同行展开收起、五列只读表、空组、无绑定、双渠道标签、四种开户、双字段成对、角色切换、预览及交接、绑定保存与取消、固定提醒。检查分页与组织操作、登记、SOP、同步、密码、停用、恢复、删除和权限。账号管理无启停和切换，Cake 托管开关仍只管 Stride |
| 07 | Stride 首次接入时完整平台编号初始化业务对，后续 PeaShot 复用，原生两列为空。Stride 地址变化时业务对保持，按本次核实地址投递。见[隔离库](../../tests/channels/gateway/wecom-local-stack.spec.ts) |
| 08 | PeaShot 先接入生成 `wc_`、`wx_`，切回 Stride 按相同业务对另存两个平台地址。企业级发送使用平台发件号和原生联系人，小组级使用原生会话。切回后只允许当前本人桌面，历史末尾须重新取得本次授权期的连续证据 |
| 09 | [地址查询](../../tests/channels/gateway/stride-addresses.spec.ts)及隔离库模拟仅有 PeaShot 历史。查到地址后核对发送参数，查不到、映射不符或发件归属不符时不发。尚未在真实 Stride 验证首次回调前查址和实发 |
| 10 | 分组织、发件号、官方客户隔离。己方员工字段不当客户。缺号、来源异常或历史多对不自动回复，不能按时间挑一条。见[迁移核对](../../tests/supabase/hosting-recheck.sql)及入站、隔离库测试 |
| 11 | 从合成 PostgreSQL 数据读回原记忆、已有预约、暂停和屏蔽，从 Redis 读回岗位、收资字段与剩余 TTL。检查历史、回合和证据数量，重放不重新生成和投递。未调用真实预约系统，未验证线上存量数据质量 |
| 12 | 复聊和群任务都按下表分阶段验证，覆盖 B 已在 PeaShot、入队后失效、生成后失效、停托、撤权及 A、C 继续。PeaShot 普通来信仍走单聊 |
| 13 | 完整迁移前植入旧组、空组、个人、消息、记忆、回复和未知动作。升级后核对旧关系与状态，解绑重放迁移不复活，事务回退恢复原 2 条消息和 1 次未决尝试。没有演练共享库降级 |
| 14 | [入站](../../tests/channels/gateway/wecom-intake.spec.ts)、[存档游标](../../tests/channels/gateway/archive-redis.spec.ts)和隔离库覆盖同企混页、全跳过页、校验失败、双来源不同消息 ID 与到达顺序、重放及相同文本的新消息。A、C 仅 Stride，B 仅官方存档，未绑定 E 跳过。关托管仍存来信和己方历史，解绑空档两边均跳过。旧来源不能更新记忆或安排回复，旧投递凭证仍可独立核实 |

### 复聊和群任务的三个时点

两条流程共用[按号读取 Stride 当前授权](../../src/biz/hosting-config/services/stride-senders.service.ts)，核实稳定号和平台号、组织、小组、渠道、启停与授权。查询异常不能给发送放行。

| 时点 | 主动复聊 | 群任务 |
| --- | --- | --- |
| 创建 | [排程](../../src/agent/reengagement/follow-up-scheduler.service.ts)在安排客户任务前筛号，B 不入队 | [PLAN](../../src/biz/group-task/queue/group-task.processor.ts)选群后先过滤，再分组和建任务 |
| 内容 | [消费](../../src/agent/reengagement/follow-up.processor.ts)包括延迟和恢复路径，预占及模型调用前重查。无效号不预占、不生成 | PREPARE 从有效目标重选代表群，只给有效目标建 SEND。全被剔除时不调模型 |
| 投递 | 地址核实前后再查。确定未发才释放本次预占，已尝试或未知保留原账。不改派、补发或记成功 | SEND 限速等待后、标记尝试前再查，[发送器](../../src/biz/group-task/services/notification-sender.service.ts)各条文案、卡片和后续消息重查。跳过不计成功 |

复验用例见[复聊排程](../../tests/agent/reengagement/follow-up-scheduler.service.spec.ts)、[复聊消费](../../tests/agent/reengagement/follow-up.processor.spec.ts)、[群队列](../../tests/biz/group-task/queue/group-task.processor.spec.ts)及[群发送器](../../tests/biz/group-task/services/notification-sender.service.spec.ts)。

## 迁移、核对与回退

只在已授权的独立库操作。本轮未读取共享库迁移版本。先核对实际版本和备份，暂停目标范围的旧写入及新派单，保留身份、组交接、归属时间线、队列、存档游标、动作与证据。沿用原表名，按版本补缺。

| 顺序 | 文件与作用 |
| --- | --- |
| 前置 | [20261222090000](../../supabase/migrations/20261222090000_wecom_channels.sql) 和 [20261223090000](../../supabase/migrations/20261223090000_wecom_relations.sql) 是本地已有渠道、企业及账号基础。已应用的版本无需重放 |
| 新增 1 | [20261228090000](../../supabase/migrations/20261228090000_hosting_bindings.sql) 建 `hosting_bindings`，迁移小组和已证实的 PeaShot 个人归属。新增 `chat_messages.stride_chat_id`、`stride_im_contact_id`、历史匹配和地址索引，补可核实的租户与原生地址。联动目录、版本、路由、授权、许可和当前存档末尾 |
| 新增 2 | [20261228091000](../../supabase/migrations/20261228091000_dashboard_bindings.sql) 切换开户、导入、负责人交接、成员读取、目录登记和单号解除。原开户事务和绑定事务分别在数据库校验权限、组织、原值及同渠道唯一性 |
| 新增 3 | [20261229090000](../../supabase/migrations/20261229090000_hosting_accounts.sql) 把小组和个人关系迁回成员与账号，删除两张旧表，旧停用凭据不自动启用。 |
| 新增 4 | [20261229100000](../../supabase/migrations/20261229100000_stride_continuity.sql) 核实旧 Stride 名册并接续已有账号的开关与归属 |
| 新增 5 | [20261229110000](../../supabase/migrations/20261229110000_desktop_receipts.sql) 核对连续分段、许可与桌面回执，并按原尝试结算 |

1. 开放编辑前运行[只读核对](../../scripts/peashot/hosting-audit.sql)。对照负责人、空组、个人绑定、开关、未核实员工和目录缺口。成员表持有小组，单号保存负责人及开关。缺少已核实的账号或归属时停止自动回复。
2. 对照消息总数、未定租户、缺客户 ID、同一客户多对编号、PeaShot 异常原生列、旧记忆和回合。缺证据时停在待核实状态。用 10,000 行合成客户消息检查三字段查询，提交后执行计划为 `Index Only Scan using chat_messages_wecom_identity`。正式数据量与计划仍待对应环境验证。
3. 核对 `executing`、`unknown` 的账号、请求、尝试号、输入、许可和回执。已发许可、点击后断开、同文多条都不能补发。人工独立核实原尝试且只有一个匹配的己方回流，才可使用[原确认接口](wecom-channels.md)和原恢复器。证据不足保持未知。
4. 隔离测试在保存点内重放并回退，见[旧样本](../../tests/supabase/hosting-upgrade.sql)和[回退断言](../../tests/supabase/hosting-isolated.sh)。已提交且有后续业务写入时，先停相应号、撤票、断开、冻结旧写入并保全新关系与原账本。旧版本无法读取新关系的号保持停托，修复后逐号复核。禁止覆盖后续编辑、删除关系、清空进度或复用旧授权来恢复。

## 绑定、切换与投递

- 管理员用 `GET /dashboard/accounts` 分页读取成员，`POST /dashboard/accounts` 开户。原小组保存 `POST /dashboard/hosting-bindings/members/:id` 可一并交 `peaShotBinding`。仅个人用同路径的 `/peashot`，带组织、`corpId`、`employeeUserId` 与原 `previousBotId`。解除时显式传两个空值和原号。省略一侧保留原值，两侧合交失败均不提交。
- 组长最多负责一个小组和一个 PeaShot 号。两项均可为空。直接提交企业 CorpID 和员工 UserID。新号或换绑后为停托，等待新成员授权执行连接。旧成员不能继续派单。已有其他渠道的账号拒绝直接改绑。
- Stride 小组开关和组内单号一起保存。移出时同步名册，按原版本核对负责人和归属。必要时以 `imBotId / tenantId / groupId / revision` 调用 `POST /config/wecom/release-stride`，只解除已离组的原归属。该操作不把账号自动切换到 PeaShot。
- 一个企微号只能选择一种发送渠道。变更前先停派、核清原动作。管理页面不提供跨渠道切换或补发。
- Gateway 先按来源及有效归属筛选，再去重。按 `tenant_id + im_bot_id + external_user_id` 取唯一可信历史，成对复用 `chat_id / im_contact_id`，保留原记忆键。新来信通过托管、接管、屏蔽与 AI 检查才生成和审核。实际发前核对目标账号的渠道、版本、启停及授权。无 Stride 原生地址时由[地址服务](../../src/channels/adapters/wecom-stride/stride-addresses.service.ts)查证，接口对照 [Stride 地址转换](https://s.apifox.cn/34adc635-40ac-4161-8abb-8cd1eea9f445/315430851e0)、[反向核对](https://s.apifox.cn/34adc635-40ac-4161-8abb-8cd1eea9f445/315430852e0)与[会话查询](https://s.apifox.cn/34adc635-40ac-4161-8abb-8cd1eea9f445/315430965e0)。

## 本机隔离复验

Node.js 24、pnpm 10.34.5，两仓同级且已安装依赖。使用本机 Docker，提前准备 PostgreSQL 17.11 alpine、GoTrue v2.177.0、PostgREST v12.2.12、Redis 6 alpine 镜像。仅 PC 用例需要 Playwright 与 Chromium，`TEST_PLAYWRIGHT_DIR` 指向本机包含 playwright 的 node_modules。下列命令从 Cake 根目录运行，不加载真实服务凭据。隔离脚本自建并回收环境，桌面场景使用同级 PeaShot 已构建的模拟进程。

```sh
pnpm exec tsc --noEmit --incremental false
pnpm run build
pnpm run test:di-smoke
bash tests/supabase/hosting-isolated.sh
pnpm exec jest --watchman=false --runInBand tests/infra/server/dashboard-access tests/biz/center-dashboard/hosting-bindings.spec.ts tests/channels/gateway
pnpm exec jest --watchman=false --runInBand tests/agent/reengagement tests/biz/group-task
TEST_WECOM_TWO_PROCESSES=1 bash tests/channels/gateway/wecom-local.sh
pnpm run build:web
pnpm run business-rules:validate
for mode in pc e2e interrupt ambiguous stride-restart regression
do
  bash tests/channels/gateway/wecom-full.sh "$mode" || exit 1
done
pnpm run ci:check
git diff --check
```

## 受管连接验收

在获准的环境内核实本人登录、员工身份、账号绑定和完整的企业存档授权。先核对[官方读取配置](../../src/channels/adapters/wecom-peashot/official-read.md)与整页追平状态，再按[WSS 与对账](wecom-channels.md#wss-与对账)验证 v3 只读身份。v4 执行需独立授权，启用前核对未决尝试及回退安排。不得跨环境复用票据或用管理员身份代替本人。
