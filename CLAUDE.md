# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Cake Agent Runtime — DuLiDay（独立客）旗下的招聘专用 AI Agent 运行时，通过企业微信渠道为餐饮连锁企业提供智能招聘对话服务。后端 NestJS，前端 `web/`（React 18 + Vite 的运营 Dashboard），随主服务一起构建部署。

## Development Commands

```bash
pnpm run install:all       # 安装根 + web 依赖
pnpm run start:dev         # 开发（先 build web，再 nest --watch）
pnpm run web:dev           # 仅前端 Dashboard 热更新
pnpm run build             # 构建后端；build:ci 含 web

# 质量检查（CI 跑的是 ci:check 全家桶）
pnpm run lint:check        # ESLint（--max-warnings=0）
pnpm run typecheck         # tsc --noEmit
pnpm run test              # Jest；tests/ 目录镜像 src/ 结构

# 单测文件
pnpm run test -- tests/agent/runner/agent-runner.service.spec.ts --watchman=false
```

⚠️ **跑测试的坑**：Claude Code 的 Bash 工具默认 node 已是 v24（本项目要求 ≥22），直接跑即可；**不要在命令前加 `export PATH=…` 或 `nvm use`**——`$PATH` 展开会触发 shell 安全检查并强制弹权限确认，导致 commit/push 无法自动放行。jest 不加 `--watchman=false` 会静默 0 测试无输出。

⚠️ 本地运行也必须提供可用 Redis：Service 缓存需配置 `UPSTASH_REDIS_REST_URL/TOKEN`，
Bull 队列需配置 `UPSTASH_REDIS_TCP_URL`（或使用 `REDIS_URL` / `REDIS_HOST` 等现有 TCP 兜底）；
无 Redis 时应用无法启动。

### Database Migrations（Supabase CLI，测试/生产隔离）

```bash
pnpm run db:new <name>       # 新建迁移（supabase/migrations/YYYYMMDDHHMMSS_*.sql）
pnpm run db:push:test        # 应用到 TEST（gaovfitvetoojkvtalxy）
pnpm run db:push:prod        # 应用到 PROD（resexopnhpthuoxfwydx）
pnpm run db:status:test      # / db:status:prod 查看迁移状态
```

**流程：先测试后生产**。SQL 用 `IF NOT EXISTS` / `ON CONFLICT` 保证幂等；但**修改既有索引/函数定义时不要依赖 IF NOT EXISTS**（只查名字不查定义，会静默跳过），用 `DROP IF EXISTS + CREATE`。**生产 push 必须与代码发版同步**——只发代码不推迁移（或反之）是本仓库反复出现过的事故源。上线新表后用一条真实写入验证落库，别只看部署成功。

### Database Query Safety（硬规则）

修改 Dashboard、统计 RPC、清理/聚合 cron 或大表查询前，必须先读
[数据库工程实践·查询与后台任务红线](./docs/knowledge-base/15-数据库工程实践.md#查询与后台任务红线)。最低要求：

- 禁止在定时预热中扫描 `all`/全历史明细，尤其禁止展开 JSONB/TOAST；长范围只读预聚合，或由用户按需触发并缓存。
- 主查询超时、RPC 缺失或熔断时，禁止回退到更重的全表/分页裸扫；返回旧缓存、空统计并告警。
- 重 cron 必须有整轮互斥、硬时间窗/行数上限和超时；聚合断更只补缺失 bucket，不得全窗重算。
- 重试必须指数退避；熔断按操作隔离，其他查询成功不得清零当前失败操作的计数。
- 合入前必须用生产量级数据验证 `EXPLAIN (ANALYZE, BUFFERS)`，并持续观测连接数、总执行时间和调用频率；只看单次接口变快不算通过。

## Architecture

### Layering Rule

依赖业务数据（用户、消息等）→ `biz/`；可独立于业务存在 → `infra/`。
**`infra/` 禁止 import `biz/`、`channels/`、`agent/`。**
**`resolution/` 至多依赖 `sponge/` 与 `infra/utils/date.util`**（前者仅 brand 使用，后者仅规则轨解释业务日期；geo 取零出向依赖），可被 memory/agent/tools/guardrail/infra 依赖，禁止反向 import。规则由 `.eslintrc.js` 的 `no-restricted-imports` 强制。

```
src/
├── infra/              # 基础设施：config / redis / supabase / feishu / alert / http / server-response
│   └── utils/          #   零依赖纯函数抽屉：date / string / object / fetch-timeout
├── providers/          # 多模型三层：registry(注册) → reliable(重试/降级) → router(角色路由)
├── llm/                # LLM 执行器（llm-executor：底层 generateText 封装、重试）
├── resolution/candidate/ # 候选人字段解析、形态、值等价与身份归属；CandidateFactProducer 唯一居所
├── resolution/notary/    # citation / 对话绑定 / Assistant 回声的共享机械公证原语；无状态所有权
├── resolution/turn-hints/ # 本轮临时线索的准入、字段策略、reducer 与规则 producer；不依赖 collection
├── resolution/signal/    # 跨工序信号注册与解析：markers / self-report / dialogue / visual
│                         #   写入者只登记信号；候选人自陈选择、对话问答、视觉 sheet 各归其位
├── resolution/labor-form/ # 用工形式三态意向、层级匹配与展示规整
├── resolution/brand/   # 品牌解析域：目录索引/匹配/极性/品类展开/同音回指/公司名规范化
│                       #   纯确定性代码零 LLM；resolve() 输出标准品牌+极性+置信度；只依赖 sponge 品牌目录
├── resolution/geo/     # 地理解析域（唯一真相源）：行政区层级/县级市映射/白名单三轮扫描/地标别名/歧义策略/冲突检测
│                       #   纯确定性零 LLM 零出向依赖；高德集成留 infra/geocoding，海绵行政区适配留 tools 层
├── tools/              # Agent 动作层：模型可见契约 + 确定性实现；collection/ 自持收资状态机与 Redis 单据
├── memory/             # 两层记忆：short-term（滚动 7d 消息窗口 + 7d session 状态）/ long-term（候选人×bot 关系档）
│                       #   lifecycle 编排 + 闲置 7d delayed consolidation + 自用 Redis/Supabase stores；episode 仅是计算边界
├── agent/              # Agent 编排
│   ├── runner/         #   回合入口 agent-runner + outcome/人工介入提交 + turn-finalizer(记忆收尾)
│   ├── generator/      #   preparation(召回/上下文准备) + generator(LLM 调用) + context/(Prompt Section 体系)
│   ├── guardrail/      #   input(handoff/转人工、prompt-injection/注入观测) / output(事实读取、主题判定、处置) / tool(catalog)
│   ├── reply-repair/   #   无工具改写 + 修复上下文/证据包 + repair regression；由 Runner 编排一次修复
│   └── reengagement/   #   二次触发：anchor → follow-up-scheduler → processor → reengagement.agent
├── observability/      # AsyncLocalStorage 请求上下文 + AgentTracer → CompositeObserver
│                       #   → PersistingObserver 落 agent_execution_events（与 message_processing_records 同 traceId 可 join）
├── mcp/                # MCP 客户端（预留未接线：模块已挂载，但无调用方 connect、无 MCP 服务器配置，生产不加载 MCP 工具）
├── sponge/             # 海绵（外部岗位/工单数据服务）
├── analytics/          # 指标/趋势/规则计算
├── notification/       # 告警通知（渠道 + 渲染器）
├── evaluation/         # 仅剩对话文本解析（ConversationParserService，供 test-suite 导入/对话测试）
│                       #   LLM 判官在 test-suite Claude 评审与定时任务，见 docs/architecture/agent-quality-evaluation.md §2
├── biz/                # 业务域：monitoring(观测落库+查询) / hosting-config / strategy(persona+红线+阶段目标)
│                       #   user / message / ops-events / conversion-analytics / candidate-blacklist
│                       #   group-task / handoff-events / intervention / test-suite / feishu-sync / huajune
├── channels/wecom/     # 企微渠道
│   └── message/        #   ingress(回调入口) → application(过滤/管道/回复工作流) → runtime(去重/debounce 合并)
│                       #   → delivery(拟人化投递) + telemetry(观测采集)
└── enums/ types/       # 共享枚举与类型

.agents/skills/         # 共享维护 skills 唯一源文件目录（Antigravity/Codex 原生直读，.claude/skills 软链指向此处）
web/                    # React Dashboard（视图：dashboard / message-processing / reengagement / test-suite /
                        #   conversion-analysis / strategy / hosting / users / chat-records / system 等）
supabase/migrations/    # 120+ 迁移；baseline 是 20260310000000
```

### Message Flow

```
企微用户消息 → 托管平台回调 POST /message (ingress，@Public 放行)
  → application：接收 → 过滤规则 → 存历史 → 立即返回 200
  → runtime：每条消息注册 delay=静默窗口 的 Bull job（debounce），
             Worker 触发时距最后一条消息静默足够久才处理（simple-merge，90s 租约锁+心跳续期）
  → agent/runner：runInboundTurn（记忆召回 → prompt 组装 → 多步工具调用 → 出站审查/一次修复 → outcome）
  → Replay 定局 → delivery 分段（\n\n + ~）+ 打字延迟拟人化发送 / 独立提交人工介入
  → turn-finalizer 按投递结局收尾记忆
```

出站入口读取会话与工具事实，按七个主题运行守卫。每个场景的判据、处置与反馈放在 `output/topics/` 的同一文件中，`output-rule-catalog.ts` 从这些定义派生。22 项 `*.jev.ts` 按主题组包，39 个子问题独立评分。Jev 故障只接管缺失分组，其中 11 项有本地守卫，其他缺失项记录降级，首审、二审均写入覆盖信息。无括号旁白、门店状态猜测、可约场次、学生准入和主动谈保险五项使用 `*.local.ts`。出站守卫审查前精确去重。Runner 提取模型回复正文并规整投递格式。Output 单次审查只返回 pass / observe / repair / replan；
旧 revise 与 block 都映射为 repair，原严格拒发规则保留 `allowFailOpen: false`，不再用 recoverability 表达运行时权限。Runner 根据守卫派生的 repairMode 最多
修复一次：rewrite 走机械清理或无工具 `ReplyRepairAgent`；replan 用同参数重进 Generator，首版
已有已提交副作用时禁止重进并降级 rewrite。重生成若由真实工具明确短路为 `handoff/skipped`，优先保留工具终态，不伪造二审；纯无工具空产物仍按修复失败处理。其余产物二审并做适用的回归检查，档案落
`guardrail_review_records`。`reply-repair/` 拥有 `RepairEvidenceBuilder` / `RepairEvidencePacket`
和回归闸，Builder 由 `AgentModule` 注册；GuardrailModule 不导出修复证据。
Runner 用 `resolution: { outcome: reply | handoff | skipped, reasonCode? }` 表达最终处置，保留真实首审/二审；
Trace 使用 `finalOutcome`，advisory 只审查、不产生最终处置。出站无法安全放行时转人工；元叙述旁白为
`skipped`，保留已有工具意图、不新增介入；纯推理/工具残文直接转人工。Input 审查仅为 `pass | handoff`；风险命中时不进入 Agent，Runner 同样返回 handoff，以 `guardrail.phase=inbound`、`guardrail.source=input_guardrail` 标明来源。既有 `conversation_risk` 意图仍由统一出口暂停/通知，不新增 `general_handoff`；Runner 终态统一为 reply / handoff / skipped。
Catalog 仅管理可独立识别与治理的规则：Input、Tool、Output 各持一份子目录，
`guardrail/catalog.ts` 仅聚合这三份目录。Input 与 Output 执行器直接引用规则定义；Tool 目录
用于审计登记，执行仍在工具域。Output 检测器经 `createOutputRuleFinding` 引用目录默认动作；
未知 ID 拒绝，动态反馈仅限显式 per-hit 规则。Output 源码/调度与目录双向校验，不能用两个
同源 ID 列表互相比对替代执行覆盖测试。修复回归、Runner 恢复分支与确定性清洗直接阅读各自
实现和行为测试；理由码、恢复判据与清洗步骤留在所属实现中。

`TurnFinalizer` 只负责 `runTurnEnd` 记忆收尾；人工介入由 Replay 定局后的
`TurnOutcomeInterventionService.commit()` 独立提交。报名、拉群等已提交业务动作不能在修复中重做。

运行时动作账本、输入回合与 observe/execute 切换只服务主聊。群定时任务沿用 Bull/Redis 去重和飞书通知；复聊沿用自己的触达槽、频控和记录。共用渠道发送能力不能引入主聊动作存储或 cutover 依赖。

复聊（reengagement）是独立链路：**不复用主 generator**，走专用 ReengagementAgent（所有场景一次性结构化 LLM 调用，无工具无多步；blockReason fail-closed + 复读/姓名确定性兜底），全生命周期落 `reengagement_touch_records`。

## Configuration

三层配置，完整清单见 `.env.example`；本地开发 `cp .env.example .env.local`。

1. **必填环境变量**（密钥/URL，无默认值）：Qwen 和 DeepSeek 的 API key（`DASHSCOPE_API_KEY`、`DEEPSEEK_API_KEY`）、角色路由模型 `AGENT_CHAT_MODEL` / `AGENT_EXTRACT_MODEL` / `AGENT_VISION_MODEL` / `AGENT_EVALUATE_MODEL`、后台使用 Supabase 员工会话，自动化接口可单独配置 `CAKE_MACHINE_API_TOKEN`、Upstash Redis、`DULIDAY_API_TOKEN`、Stride 托管平台、飞书告警/多维表格、Supabase URL + `SUPABASE_SERVICE_ROLE_KEY`、`SUPABASE_DB_URL_TEST/PROD`（迁移用）。
2. **可选环境变量**（代码有默认值）：`PORT`(8585)、消息历史上限/TTL、打字延迟等。
3. **托管配置（DB 动态）**：消息聚合窗口 `initialMergeWindowMs` 等在 `hosting_config` 表，Dashboard 可改，不走环境变量；守卫开关在 `system_config`。

入站五类风险由 Jev 判定，命中即静默转人工。未命中或服务不可用时，Agent loop 可调用风险告警或静默转人工工具。运行档位、模型、阈值与超时随代码发布，`TYPESAFE_PROVIDER=ohmygpt` 使用大陆优化入口及 `OHMYGPT_JEV_API_KEY`，直连使用 `TYPESAFE_API_KEY`。两者都校验实际模型版本。[运行配置](src/agent/guardrail/input/handoff/config.ts) · [语义判定与 Jev](docs/architecture/semantic-decision-taxonomy.md)

⚠️ `.env.local`（本地，Supabase 指 TEST 库）与 `.env.production`（生产镜像，Supabase 指 PROD 库）键名一致但**数据源不同，不可无脑同步**；跑读写生产的一次性脚本必须用 `.env.production`。

## Code Standards

- TypeScript 严格模式：禁 `any`（不确定用 `unknown` + 收窄）；禁 `console.log`（用 NestJS `Logger`）；禁手动 `new Service()`（走 DI）；禁硬编码密钥（走 ConfigService）。
- Service 结构顺序：logger → config 属性 → constructor(DI) → public 方法 → private helpers；单一职责，超过 ~500 行考虑拆分。
- 命名：文件 kebab-case；类/接口 PascalCase；变量/函数 camelCase；常量 UPPER_SNAKE_CASE。
- 完整错误处理；统一响应由 ResponseInterceptor / HttpExceptionFilter 处理，第三方回调用 `@RawResponse` 绕过包装。
- **协议与技术改造必读**：[协议契约与重构收口规范](.claude/agents/code-standards.md#protocol-contracts-and-refactor-completion)。封闭值域使用所属领域的枚举/常量定义，类型和运行时校验共用来源；修复须覆盖本次改造的同类问题、保持线协议兼容，并明确兼容分支的退出条件。
- 提交前按 [协议改造自查清单](.claude/agents/code-quality-guardian.md#step-3-self-validate) 核对最终代码与证据；执行验收依据真实接口契约，不能凭固定观察时长、零流量或自行增加的回调要求放行/阻断。

## Prompt 内容防腐纪律（改手册/工具 description/DB 策略/守卫规则时必读）

- **业务主题入口**：[docs/business-rules](./docs/business-rules/README.md) 覆盖七个主题，手册正文保留在 `src/.../procedural/rules/`。Claude/Codex 共用 [maintain-business-rules](./.agents/skills/maintain-business-rules/SKILL.md)；不新增数据库规则配置。主题摘要维护业务口径与关联，本台账维护 prompt 居所与放置纪律。
- **规则台账是必经登记处**：任何 prompt 侧规则的增/改/删，必须同批更新 [docs/prompt-rule-ledger.md](./docs/prompt-rule-ledger.md)（摘要/来源/日期/时效性），放置位置先过台账文首的判定树——同一约束只准住一处。
- **职责迁移必须回收**：代码/状态机接管某行为的 PR，必须同批删除 prompt 侧对应教学（先例：收资状态机上线后 precheck 描述 13.5K→729）。
- **临时规则必须标 TTL**：季节性/开城状态/活动期口径必须写明过期条件，过期即删（标本：暑假工 2026 暑期规则）。

## Git & Release Convention

> **分支约定**：默认分支 `develop`，长期主线 `master`，**不存在 `main`**。PR 一律目标 `develop`；`develop` → `master` 走 release 流程。CLI 提示的 "Main branch: main" 不准确，以本说明为准。

Conventional Commits + 标准 semver：`feat:` → minor，`fix:`/其余 → patch。develop 合入 master 后 GitHub Actions 自动更新版本、生成 CHANGELOG、打 tag。发版链路有多个 bot PR（元数据/发布/固化/回同步），配置了 `RELEASE_BOT_TOKEN` 自动放行；**回同步 PR 必须 merge commit（勿 squash）**，否则下轮 release 必冲突。

仓库常有多个 AI 会话并发改码：**commit 时用 pathspec 限定自己的文件**；发现 stash / 工作树有他人改动勿动，先确认。

**PR 正文必须带 `## 运营说明`**（模板首段）：按需求/功能分组、加粗组名带 ✅/⏳ 状态、2~4 条大白话 bullet；它会原样进 CHANGELOG「运营说明」段和飞书发版卡片，`新功能/问题修复` 只是技术明细。纯工程 PR 写「- 无」。没人写时卡片会回落到技术摘要并明示缺失。

## Testing & Debugging

```bash
curl http://localhost:8585/agent/health       # 健康检查（已注册 Provider）
curl -H "Authorization: Bearer $DASHBOARD_ACCESS_TOKEN" http://localhost:8585/agent/models
curl -X POST http://localhost:8585/agent/debug-chat \
  -H "Content-Type: application/json" -H "Authorization: Bearer $DASHBOARD_ACCESS_TOKEN" \
  -d '{"message":"你好","conversationId":"debug-001"}'

tail -f logs/combined-$(date +%Y-%m-%d).log   # 日志
```

从 `message_processing_records.message_id` 定位处理流水。按同一 `message_id` 读 `message_processing_turn_snapshots.request.agentRequest` 看 Cake 准备的提示词，在 `message_processing_invocations` 再按调用 `id` 点查供应商原文。执行事件和守卫档案用对应的 `trace_id` 查询。复聊触达按 `session_id`、`touch_key` 或 `anchor_event_id` 查。Dashboard 前端位于 `web/`。[排障表与关联键](.agents/skills/analyze-chat-badcases/references/observability-troubleshooting.md#2-表的职责与关联方式)

## Advanced Documentation

- **[.claude/agents/README.md](./.claude/agents/README.md)** — 规范文档中心：code-standards / architecture-principles / frontend-standards / commit-guidelines / documentation-standards / code-quality-guardian
- **docs/** — 架构（architecture/）、生产实践原则（principles/：分工哲学 P1~P11、示教纪律等经验宪法）、产品方案（product/）、数据库（db/）、技术调研（technical/）
- **[docs/quality-metrics-ledger.md](./docs/quality-metrics-ledger.md)** — 定时观测任务量化结论的唯一落点；阶段/指标名白名单来自 docs/architecture/agent-quality-evaluation.md §1，`pnpm run quality-ledger:validate` 校验（挂 ci:check）
- **src/memory/README.md**、**src/agent/guardrail/tool/README.md** — 子系统内文档
