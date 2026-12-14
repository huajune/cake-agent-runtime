# Cake Agent Runtime

更新于 2026-12-14

DuLiDay 的招聘 AI Agent 运行时。系统通过企业微信承接候选人对话，完成岗位咨询、面试预约、进群、人工介入和主动复聊，并提供监控、质量评测及运营 Dashboard。

## 核心能力

| 领域 | 职责 |
| --- | --- |
| [Agent 编排](docs/architecture/agent-runtime-architecture.md) | 准备上下文、生成回复、调用工具并按投递结果收尾 |
| [多模型容错](docs/knowledge-base/01-多模型三层容错架构.md) | 管理模型注册、角色路由、重试和降级 |
| [两层记忆](docs/architecture/memory-architecture.md) | 保存短期消息与会话状态，维护组织内候选人与托管账号的长期档案 |
| [对话防护](docs/architecture/security-guardrails.md) | 分流入站风险、约束提示词和工具调用、审查回复 |
| [消息处理](docs/architecture/message-service-architecture.md) | 企微消息去重、聚合、分段投递与恢复 |
| [测试与评审](docs/guides/test-suite-guide.md) | 运行场景测试与多轮回放，逐条评审并回写飞书 |
| [运营后台](docs/product/agent-for-operations.md) | 查看监控和转化数据，管理托管、群任务与复聊 |

```text
企业微信消息
  → 消息接入与聚合
  → Agent Runner
      → 入站预检，通过后准备上下文
      → Generator Agent + Tools
      → Guardrails / Repair
  → 确定回复、转人工或跳过，按结局投递或提交介入
  → 按实际投递结果更新记忆
  → 监控、告警与评测
```

完整介绍见 [文档中心](./docs/README.md) 和 [系统概览](./docs/cake-agent-runtime-overview.md)。

## 技术栈

| 领域 | 技术 |
| --- | --- |
| 后端 | NestJS 10、TypeScript、Vercel AI SDK |
| 模型 | Qwen（阿里云 DashScope）、DeepSeek（官方 API） |
| 数据 | Supabase/PostgreSQL、Upstash Redis、Bull |
| 前端 | React 18、Vite |
| 集成 | 企业微信、飞书、DuLiDay/Stride、TypeSafe Jev |
| 工程 | pnpm workspace、Jest、ESLint、Prettier、Git hooks |

## 快速开始

### 环境要求

- Node.js `>= 22`
- pnpm `10.x`（仓库声明版本：`10.34.5`）
- Git

```bash
git clone https://github.com/huajune/cake-agent-runtime.git
cd cake-agent-runtime

pnpm install --frozen-lockfile
test -e .env.local || cp .env.example .env.local
# 编辑 .env.local，填入本地环境所需配置

pnpm run start:dev
```

`start:dev` 会先构建 `web/`，再以 watch 模式启动 NestJS。默认端口是 `8585`。

配置示例见 [.env.example](./.env.example)，启动校验和排障入口见[开发指南](docs/guides/development-guide.md)。本地需要配置以下服务。

- 模型 Provider 密钥和 `AGENT_*_MODEL` 角色映射
- Redis REST 缓存与 Bull TCP 连接、测试 Supabase 和 DuLiDay/Stride 连接信息
- Supabase Auth 手机号密码登录，自动化接口可另配服务端 `CAKE_MACHINE_API_TOKEN`
- 飞书应用、表格和告警配置
- 可选的复聊、测试套件和外部集成配置

不要提交 `.env.local`、`.env.production` 或任何真实密钥。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `pnpm run start:dev` | 构建前端并启动后端 watch 模式 |
| `pnpm run web:dev` | 单独启动 Vite 开发服务器 |
| `pnpm run build` | 构建后端 |
| `pnpm run build:web` | 构建前端到 `public/web/` |
| `pnpm run build:ci` | 构建前后端 |
| `pnpm run typecheck` | TypeScript 类型检查 |
| `pnpm run lint:check` | ESLint 只读检查 |
| `pnpm run format:check` | Prettier 只读检查 |
| `pnpm run test` | 运行 Jest 测试 |
| `pnpm run test:ci` | 运行 CI 测试并生成覆盖率 |
| `pnpm run tooling:test` | 离线验证 Git 钩子与 MCP 权限 |
| `pnpm run ci:static` | 检查代码、工具、类型、词表、台账和业务规则 |
| `pnpm run ci:check` | 执行静态检查、构建和单元测试 |
| `pnpm run test:di-smoke` | 运行依赖注入 smoke test |

需要自动修复时再运行 `pnpm run lint` 或 `pnpm run format`。

## 项目结构

```text
cake-agent-runtime/
├── src/
│   ├── agent/
│   │   ├── runner/             # 回合编排、结果状态与收尾
│   │   ├── generator/          # Agent、Preparation、Context 与 Prompt Sections
│   │   ├── guardrail/          # input / tool / output 三层守卫
│   │   ├── reply-repair/       # 受控回复修复
│   │   └── reengagement/       # 主动复聊调度、生成和触达底账
│   ├── channels/               # 同进程渠道网关与适配器
│   │   ├── gateway/            # 准入、会话过滤、队列、路由和投递
│   │   └── adapters/wecom-stride/  # 企微第三方托管接入
│   ├── biz/                    # 业务模块、监控、策略、测试套件、群任务
│   ├── memory/                 # 两层记忆与生命周期
│   ├── providers/              # 模型注册、重试降级和角色路由
│   ├── llm/                    # 统一 LLM 执行入口
│   ├── tools/                  # 内置工具及工具契约
│   ├── resolution/             # 品牌、地理等确定性解析
│   ├── observability/          # Trace、运行记录与事故上报
│   ├── notification/           # 告警通知与渲染
│   ├── evaluation/             # 测试对话解析
│   ├── infra/                  # HTTP、Redis、Supabase、队列、飞书、服务入口
│   └── mcp/                    # 预留的 MCP 客户端
├── web/                        # React Dashboard
├── tests/                      # 单元、集成和回归测试
├── supabase/                   # 数据库迁移
├── docs/                       # 当前文档与历史归档
├── scripts/                    # 运维、数据和发布脚本
├── public/web/                 # 可重新生成的前端构建产物
└── .release/                   # 发布自动化状态
```

## API 快速验证

健康检查是公开接口：

```bash
curl http://localhost:8585/agent/health
```

员工使用个人手机号和密码登录 `/web/login`。专用管理员用 `cakeadmin` 和密码登录，负责权限管理和全局 AI 回复开关。后台按当前账号的组织授权。下面的接口示例使用总部员工会话的短期访问令牌。首次开户见 [后台账号初始化](src/biz/center-dashboard/README.md#环境初始化)。

```bash
curl \
  -H "Authorization: Bearer $DASHBOARD_ACCESS_TOKEN" \
  http://localhost:8585/agent/models
```

调试 Agent：

```bash
curl -X POST http://localhost:8585/agent/debug-chat \
  -H "Authorization: Bearer $DASHBOARD_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "message": "你好，我想找附近的兼职",
    "sessionId": "debug-001",
    "scenario": "candidate-consultation",
    "userId": "debug-user"
  }'
```

主要入口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/agent/health` | Redis、Supabase 和运行时健康状态 |
| `GET` | `/agent/models` | 已注册模型 |
| `POST` | `/agent/debug-chat` | 生成与出站审查调试，不经过企微入站预检和投递 |
| `POST` | `/message` | 企业微信消息接入 |
| `POST` | `/message/send` | 单条消息发送 |
| `POST` | `/message/broadcast` | 批量消息发送 |
| `GET` | `/analytics/dashboard/overview` | Dashboard 总览 |
| `POST` | `/test-suite/batches` | 创建测试批次 |

详细接口以对应 Controller 和 [文档中心](./docs/README.md) 为准。

## 开发与提交

Claude Code、Codex 和 Antigravity 共用 [AGENTS.md](./AGENTS.md)。[开发指南](docs/guides/development-guide.md)说明提交检查和本机 MCP 配置。推荐从 `develop` 创建功能分支，通过 Pull Request 合并。

```bash
git checkout develop
git pull --ff-only origin develop
git checkout -b feature/your-change

pnpm run ci:check
git add -- path/to/changed-file
git diff --cached
git commit -m "feat: 描述改动"
git push origin feature/your-change
```

暂存时将示例路径替换为本次任务的文件。文件包含其他会话的修改时，使用 `git add -p` 按块选择。提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/)，描述包含中文。

发版是 PR 驱动的两段式流程：日常改动进入 `develop`，正式版本通过 `develop → master` release PR 发布。不要手工修改版本号或 `.release/pending-release.json`。详见：

- [版本与发布指南](./docs/workflows/version-release-guide.md)
- [发版底账](./docs/releases/README.md)
- [构建与部署指南](./docs/workflows/deploy-guide.md)

## 文档导航

[文档中心](./docs/README.md) · [开发指南](./docs/guides/development-guide.md) · [监控与排障](./docs/architecture/monitoring-system-architecture.md) · [架构知识库](./docs/knowledge-base/00-MOC-架构知识库总览.md)

未完成的验收见[待办](./docs/todo/README.md)。历史版本查[变更日志](./CHANGELOG.md)与[发版底账](./docs/releases/README.md)。

## 常见问题

### 端口被占用

如果开发服务提示端口被占用，可用以下命令查看占用进程。

```bash
lsof -i :8585
```

也可以在 `.env.local` 中调整 `PORT`。

### 依赖或构建异常

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run build:ci
```

### Redis、Supabase 或模型不可用

先访问 `/agent/health`，再检查 `.env.local` 中对应连接配置。模型调用问题可通过 `/agent/debug-chat` 查看完整 steps、guardrail 和 trace。

## License

ISC

问题反馈请提交到 [GitHub Issues](https://github.com/huajune/cake-agent-runtime/issues)。
