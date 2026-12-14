# Cake 共享协作规范

Claude Code、Codex、Antigravity 共用本文件。用中文先说明结论、影响和验证结果。只读任务先核对现状。实现任务按授权完成改动和验证，保留其他会话的修改、暂存区、stash 和工作树。

## 从任务出发

Cake 是 DuLiDay 的招聘 Agent。NestJS 后端在 `src/`，React Dashboard 在 `web/`。先查[开发指南](docs/guides/development-guide.md)和[文档索引](docs/README.md)，只展开当前任务需要的规范。

| 工作 | 入口与约束 |
| --- | --- |
| 开发、重构、评审 | [工程规范与自查](docs/guides/engineering-standards.md)覆盖分层、协议兼容、执行恢复和前端。涉及状态机或协议时先读完整契约段。 |
| 大表、统计 RPC、Dashboard、定时任务 | 先读[数据库红线](docs/knowledge-base/15-数据库工程实践.md#查询与后台任务红线)。禁止超时后全表兜底。迁移先测后产，生产迁移与代码发版同步。 |
| 业务规则与提示词 | 用 [maintain-business-rules](.agents/skills/maintain-business-rules/SKILL.md) 核对[七个主题](docs/business-rules/README.md)。运行时手册留在 `src/`，不引入数据库规则配置。Prompt 侧规则变化同批维护[规则台账](docs/prompt-rule-ledger.md)，代码接管后删掉重复教学，临时规则写退出条件。 |
| 对话、守卫、指标 | 单个回合或样本用 [analyze-chat-badcases](.agents/skills/analyze-chat-badcases/SKILL.md)，出站规则整体表现用 [analyze-guardrail](.agents/skills/analyze-guardrail/SKILL.md)。定时观测结论归[质量台账](docs/quality-metrics-ledger.md)。 |
| 交接、发布、周报 | 按需使用 [architect-review-handoff](.agents/skills/architect-review-handoff/SKILL.md)、[ship-release](.agents/skills/ship-release/SKILL.md)、[weekly-ops-report](.agents/skills/weekly-ops-report/SKILL.md)。 |

## 实现和验证

- `infra` 不依赖 `biz`、`channels`、`agent`。`resolution` 只做无状态判断，出向依赖例外见 [.eslintrc.js](.eslintrc.js)。`memory` 持有事实，工具拥有业务动作。主聊、群任务、复聊各自维护执行与去重边界。
- TypeScript 使用明确类型、依赖注入和 Logger。对外协议共用所属领域的定义与运行时校验。核查整条调用链和同类问题，保持线协议兼容，写明兼容分支退出条件。
- 开放语义判断遵循[语义判定规范](docs/architecture/semantic-decision-taxonomy.md)。不得新增关键词或正则来否决、覆盖候选人事实。修复时不得重复已完成的报名、拉群等动作。
- 使用 Node.js ≥22 和仓库指定的 pnpm。定向测试用 `pnpm exec jest --watchman=false --runInBand <测试路径>`，按范围补类型检查、业务校验和构建。提交前核对最终 diff、实际结果、未验证项。不要用格式化命令改动任务外文件。
- 维护技能以 `.agents/skills/` 为唯一来源，Claude 通过 `.claude/skills/` 链接使用。开发工具 MCP 与 `src/mcp` 运行时独立。保护密钥和候选人信息，生产默认只读。文档样例、历史授权、工具可用性均不授予生产写入、外发、合并或部署权限。

## Git 与发布

- 仅暂存当前任务涉及的文件或改动块。提交标题遵循 [Conventional Commits 中文描述检查](scripts/check-commit-msg.js)。不要自动暂存或覆盖他人工作。
- 日常 PR 默认正式待审、目标 `develop`，仅按用户明确要求创建草稿。按[模板](.github/pull_request_template.md)填写“运营说明”，按功能分组列实际影响，纯工程变更填“无”。
- 发布走 `develop → master`，回同步使用 merge commit，遵循[版本与发布指南](docs/workflows/version-release-guide.md)。只执行本次授权范围。
