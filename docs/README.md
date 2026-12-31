# Cake 文档中心

[系统概览](cake-agent-runtime-overview.md) · [开发环境](guides/development-guide.md) · [运营手册](product/agent-for-operations.md) · [招聘业务规则](business-rules/README.md) · [待办与验收](todo/README.md)

## 按任务查找

| 我想做什么 | 先看 | 需要细节时 |
| --- | --- | --- |
| 搞清一条消息为什么没回 | [企微消息时序](architecture/message-service-architecture.md) | [处理流水与观测](architecture/monitoring-system-architecture.md) · [人工介入](architecture/handoff-gate-and-intervention-pipeline.md) |
| 排查候选人资料丢失或串用 | [记忆与状态](architecture/memory-and-state.md) | [候选人档案和证据](architecture/candidate-profile-domain.md) · [读写与沉淀](architecture/memory-architecture.md) |
| 核实报名、改约、拉群有没有成功 | [收资与预约](knowledge-base/19-收资与预约事务状态机.md) | [动作记录与核实](architecture/runtime-capabilities.md#外部动作与恢复) · [重试边界](architecture/runtime-retry-boundaries.md) |
| 修改招聘规则或排查误拦 | [七个业务主题](business-rules/README.md) | [Prompt 规则台账](prompt-rule-ledger.md) · [语义判定与 Jev](architecture/semantic-decision-taxonomy.md) · [回复修复](architecture/guardrail-quality-system.md) |
| 把反馈变成回归用例 | [反馈、策展与验证](workflows/feedback-repair-test-validation-v2.md) | [测试套件操作](guides/test-suite-guide.md) · [记忆与追踪字段](workflows/badcase-trace-memory-evaluation.md) |
| 核对 Stride 和 PeaShot 托管、会话接续与回退 | [Stride 升级核对](guides/wecom-channels.md#从-v11243-升级-stride) · [双渠道隔离验收](guides/hosting-acceptance.md) | [打字延迟、存档复查与续发预签发](guides/wecom-channels.md#同号整轮与空闲轮换) · [渠道接入与 WSS](guides/wecom-channels.md) · [单号切换与消息去重提案（暂缓）](product/wecom-hosting-switch.md) |
| 管理账号、企微主体和查看权限 | [组织、成员和业务账号](product/organization-members-and-business-accounts.md) · [PeaShot 绑定冲突](product/organization-members-and-business-accounts.md#peashot-绑定冲突) | [租户数据归属](db/tenant-schema.md) · [账号初始化](../src/biz/center-dashboard/README.md#环境初始化) |
| 改查询、建表或排查慢任务 | [数据库工程实践](knowledge-base/15-数据库工程实践.md) | [表与 RPC](db/database-schema.md) · [Redis 键与队列](db/redis-schema.md) · [后台任务](infrastructure/bull-queue-guide.md#定时任务与租约) |
| 提交改动、发版或回滚 | [开发与检查](guides/development-guide.md) | [评审与批准](infrastructure/codex-review-approval.md) · [版本发布](workflows/version-release-guide.md) · [部署与回滚](workflows/deploy-guide.md) |

## 产品与运营

- **招聘对话**　[产品定义](product/product-definition.md) · [运营手册](product/agent-for-operations.md) · [敏感信息与处置](product/sensitive-info-guardrails-for-operations.md) · [人工告警](infrastructure/human-alert-triggers.md)
- **主动触达**　[邀请进群](product/invite-to-group.md) · [群任务与时间表](product/group-task.md#任务类型与调度表) · [复聊场景与停止条件](product/reengagement.md)
- **运营分析**　[报表指标](product/ops-data-spec-for-operations.md) · [事件与海绵集成](product/ops-data-and-sponge-integration.md) · [飞书通知](infrastructure/feishu-alert-system.md)

## 工程实现

| 主题 | 实现与约束 |
| --- | --- |
| 企微渠道 | [Finance v4 读取与禁网验证](../src/channels/adapters/wecom-peashot/official-read.md) · [企微渠道接入与回退](guides/wecom-channels.md) · [渠道模块](../src/channels/README.md) · [关系迁移](../supabase/migrations/20261223090000_wecom_relations.sql) · [独立进程联调](guides/wecom-channels.md#本地复验) |
| 主聊 | [Agent 运行时](architecture/agent-runtime-architecture.md) · [企微数据流](workflows/wecom-message-dataflow.md) · [生产与测试入口差异](workflows/agent-call-chain-comparison.md) |
| 岗位与收资 | [品牌](architecture/brand-resolution.md) · [地理](architecture/geo-resolution.md) · [班次](architecture/shift-matching.md) · [图片证据](architecture/visual-fact-pipeline.md) · [表单状态机](architecture/collection-form-machine.md) |
| 记忆 | [设计图解](architecture/memory-candidate-state-design.md) · [模块接口](../src/memory/README.md) · [候选人进度](../src/biz/candidate-progress/README.md) |
| 风险与质量 | [防护与权限](architecture/security-guardrails.md) · [评估口径](architecture/agent-quality-evaluation.md) · [质量指标台账](quality-metrics-ledger.md) · [测试套件架构](architecture/test-suite-architecture.md) · [BadCase 治理](workflows/badcase-governance-progress.md) |
| 调度与恢复 | [执行与恢复边界](architecture/runtime-capabilities.md) · [分段续发](../src/biz/reply-execution/README.md) · [Bull 队列](infrastructure/bull-queue-guide.md) · [分布式一致性](knowledge-base/18-分布式系统设计与一致性边界.md) |
| 独立任务 | [主聊与复聊为何分开](architecture/agent-runtime-architecture.md#31-inboundturnrequest) · [复聊流水线](architecture/reengagement-pipeline.md) · [群任务流水线](architecture/group-task-pipeline.md) · [调度与恢复](architecture/runtime-capabilities.md#群任务与复聊) |
| 设计与维护 | [业务分层](architecture/biz-layer-boundaries.md) · [知识库专题](knowledge-base/00-MOC-架构知识库总览.md) · [生产实践原则](principles/README.md) |

## 评测数据与历史记录

以下数据对应各自的版本、样本和时间窗。当前实现查上面的工程文档，待签收事项查[项目待办](todo/README.md)。

- **Jev**　[入站与出站评测、原始数据和复验命令](architecture/semantic-decision-taxonomy.md#评测数据与复验)
- **存储与恢复**　[迁移与回滚](db/database-schema.md#验收与回滚) · [隔离库复验](db/database-schema.md#隔离库验证) · [普通回复压测](architecture/message-service-architecture.md#普通回复峰值压测) · [动作验收样本](architecture/runtime-capabilities.md#历史验收样本) · [记忆存储快照](data/memory-storage-2026-10-23/README.md)
- **版本**　[更新日志](../CHANGELOG.md) · [发版底账及模板](releases/README.md) · [按年份查记录](releases/2026/)
- **阶段复盘**　[2026 年 5 至 11 月的招聘能力、设计返工与投入证据](product/half-year-work-retrospective-2026-11-16.md)

## 维护约定

- 让每项事实有一个维护位置。现状放在产品或工程文档，其他页面链接到对应章节。说明行为时链接实现或测试，避免复制整份字段表、路由表和配置清单。
- 招聘规则按[维护流程](../.agents/skills/maintain-business-rules/SKILL.md)更新，运行时手册保留在 `src/`。改动 Prompt 同步规则台账。阶段指标按评估口径记录到质量台账。
- 待办写清负责人和验收条件。完成后把仍有效的结论并回对应文档，删除过程稿，原稿可从 Git 历史追溯。保留实验口径、决策和发版底账。评测结论写入主题文档，历史原始数据链接到对应 Git 版本，脚本和测试直接读取的样本放在 `tests/fixtures/`。
- 新文档用小写连字符命名，放在对应主题下。新增、合并或删除时同步维护本页或主题索引，检查相对链接和标题锚点。

[仓库首页](../README.md) · [项目协作规范](../AGENTS.md) · [工程规范与自查](guides/engineering-standards.md) · 导航更新于 2026-12-14
