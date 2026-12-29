# 本地开发与提交

[仓库首页](../../README.md) · [项目规范](../../AGENTS.md) · [运行时架构](../architecture/agent-runtime-architecture.md) · 更新于 2026-12-14

## 启动服务

在仓库根目录使用 Node.js 22 或更高版本。pnpm 版本取自 [package.json](../../package.json) 的 `packageManager`，前后端共用工作区和锁文件。

```bash
node --version
pnpm --version
pnpm install --frozen-lockfile
test -e .env.local || cp .env.example .env.local
```

先填写本地配置，再启动服务。核对[配置示例](../../.env.example)与[启动校验](../../src/infra/config/env.validation.ts)，不要提交本地凭据。

| 用途 | 本地检查 |
| --- | --- |
| 模型与守卫 | 为各 `AGENT_*_MODEL` 角色配置对应供应商。Jev 凭据和不可用时的处理见[语义判定](../architecture/semantic-decision-taxonomy.md)。 |
| 缓存与队列 | 缓存使用 `UPSTASH_REDIS_REST_URL` 和 `UPSTASH_REDIS_REST_TOKEN`。Bull 还需要 TCP 连接，依次检查 `UPSTASH_REDIS_TCP_URL`、`REDIS_URL`、`REDIS_HOST` 等连接参数。 |
| 数据与登录 | 本地指向测试 Supabase。应用连接与迁移连接分别配置。后台使用员工会话，专用自动化凭据不交给浏览器。[账号初始化](../../src/biz/center-dashboard/README.md#环境初始化) |
| 业务集成 | 按测试环境配置 Stride、DuLiDay 和所需的飞书能力。涉及发消息、工单或回写时，先确认目标环境与数据范围。 |

```bash
pnpm run start:dev
```

该命令先构建 `web/`，再启动 NestJS 文件监听。在另一个终端执行 `curl http://localhost:8585/agent/health` 检查服务。端口以本地 `PORT` 为准。开发 Dashboard 时另开终端运行 `pnpm run web:dev`。

## 选择验证方式

| 改动 | 从这里开始 |
| --- | --- |
| 单个行为 | `pnpm run test -- tests/agent/runner/agent-runner.service.spec.ts --watchman=false --runInBand`，按改动替换测试路径。 |
| 依赖注入和模块注册 | `pnpm run test:di-smoke` |
| Prompt、工具说明与业务规则 | 先读[维护流程](../../.agents/skills/maintain-business-rules/SKILL.md)，检查[规则台账](../prompt-rule-ledger.md)，执行 `pnpm run business-rules:validate` 和相关行为测试。 |
| 质量指标 | `pnpm run quality-ledger:validate` 校验[指标台账](../quality-metrics-ledger.md)，指标名来自[评估口径](../architecture/agent-quality-evaluation.md)。 |
| 数据库与查询 | 先读[查询与后台任务红线](../knowledge-base/15-数据库工程实践.md#查询与后台任务红线)。用 `pnpm run db:status:test` 核对测试库版本。迁移先在测试库验收，生产变更随对应代码版本发布。 |
| 开发工具与权限 | `pnpm run tooling:test` 在临时仓库和模拟 MCP 服务中验证，不需要业务凭据。 |
| PeaShot 企微桌面执行器 | [隔离网关与双进程联调](../../src/channels/README.md#本地联调-peashot)使用本机 Docker、虚构消息和模拟桌面，详见[本地复验](wecom-channels.md#本地复验)。 |
| 本地综合检查 | `pnpm run ci:static` 包括 lint、工具测试、类型、地理、词表、质量和业务规则校验。`pnpm run ci:check` 在此基础上执行构建和单测。 |

只读检查用 `lint:check`、`format:check`、`typecheck`。`lint` 和 `format` 会修改源文件。连接真实模型的评测、飞书回写和数据库迁移各自有外部影响，先核对脚本入口与目标。

[GitHub CI](../../.github/workflows/ci.yml) 对仅修改根目录的 README、AGENTS、CLAUDE 或文档导航和开发指南的 PR 检查空白差异。常规代码、业务规则、台账和混合变更执行完整检查，包括重复率、隔离 Redis 队列测试和模块装配。ESLint 已启用 Prettier 错误检查，无需重复扫描。

## 提交与评审

1. 从 `develop` 建功能分支。用 `git status --short`、`git diff` 和 `git diff --cached` 区分本次改动与其他工作。只暂存和提交本任务涉及的路径，保留其他会话的 stash 和工作树。
2. 使用带中文描述的 Conventional Commits。[提交前检查](../../.husky/pre-commit)只读暂存区中的 `src/**/*.ts`，用 ESLint 和内置的 Prettier 规则检查。部分暂存文件以暂存内容为准。[提交信息校验](../../.husky/commit-msg)检查标题。[推送前检查](../../.husky/pre-push)拦截直推受保护分支并检查提交差异，不在本机重复全量构建和测试。
3. 日常 PR 目标为 `develop`，按[模板](../../.github/pull_request_template.md)填写运营说明、风险与验证。纯工程改动的运营说明写「无」。检查结果和批准应对应最新提交，详见[评审与批准机制](../infrastructure/codex-review-approval.md)。
4. 正式发版通过 `develop → master` 的发布 PR。版本号、待发布元数据和变更日志由工作流维护。合并策略见[版本与发布指南](../workflows/version-release-guide.md)，上线和回滚见[部署指南](../workflows/deploy-guide.md)。

[共享规范](../../AGENTS.md)由三款工具共用。Claude Code 使用 `@AGENTS.md` 导入，项目权限在[仓库设置](../../.claude/settings.json)中。编辑不触发暂存或全仓格式化。变更协议、运行时或前端时按[工程规范](engineering-standards.md)自查。

## Claude Code 预览

[启动配置](../../.claude/launch.json)使用当前 Node 和 pnpm，后端端口 8080，前端 5175。常规开发使用 `backend` 和 `web`。

`backend-prod-preview` 不自动提取 `.env.production` 的服务密钥。此入口只使用本机私有目录下的 `~/.config/cake-agent-runtime/preview.json`，与下方 MCP 文件使用相同的目录、权限和 `workspace` 约束。额外字段 `url` 和 `key` 分别填写预览专用 Supabase 地址和受限凭据。未配置时预览拒绝启动。预览开关会关闭相关后台任务，数据库权限仍取决于授予预览账号的权限，不要复用生产管理员密钥。

## 本机 MCP

Claude Code 读取根目录 `.mcp.json`，Antigravity 的 `.agents/mcp_config.json` 链接到它，Codex 读取受信任项目的 `.codex/config.toml`。只给当前工作区配置 `feishu-mcp`、`supabase` 和 `upstash`，使用 Node 绝对路径启动[同一个入口](../../scripts/ai-tools/mcp.cjs)，两个参数依次为脚本绝对路径和服务名。三端配置均不存密钥，不随 Git 分发。Claude 本地只启用上述服务。

- 凭据存放在当前用户的 `~/.config/cake-agent-runtime/mcp.json`。目录权限 `0700`，文件 `0600`。`workspace` 必须是当前仓库真实绝对路径。按服务名分别维护 `appId/appSecret`、`project/authorization`、`email/apiKey`。仅限可信代码和本机使用，勿在对话、命令参数、日志或提交中粘贴凭据。
- 工作区只列出获准的查询工具，调用时再次校验。Supabase 固定项目并使用 `read_only=true`，Redis 只接受限定的读命令和数据库 ID。飞书不开放写入。客户端限制无法替代服务端密钥的最小权限管理。
- 凭据更新后重新建立会话。用 `claude mcp list`、`codex mcp list` 和 Antigravity 项目设置中的 MCP Tools 核对服务。旧会话可能仍持有之前的连接和工具列表。生产写入、飞书通知等操作走独立且有明确授权的流程。
