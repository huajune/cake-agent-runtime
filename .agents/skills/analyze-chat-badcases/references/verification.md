# 测试执行与授权回写

先核对[授权与检查点](../SKILL.md#授权与检查点)。示例路径以仓库根目录为准，参考文件位于本目录。

## Step 7. 核对导入范围

按授权与风险决定是否直接进入 Step 8：

- 当前授权覆盖正式写入且质量检查通过时，执行导入并核对结果。
- 只分析/只诊断/仅本地/仅草稿：不导入，并在结果中明确说明。
- 批量删除/禁用、稳定 ID 语义覆盖、未脱敏隐私、证据不足或范围越界：暂停并请求确认。

草稿调整只改变草稿。导入前重新核对用例、目标与用户授权范围。

## Step 8. 导入 test-suite

test-suite 模块已有 HTTP 接口。端点速查见 `test-suite-api.md`。调用前 Read 对应 DTO 文件确认契约。

导入前先确保：

- 本次请求已满足 Step 7 的授权条件，且没有需要暂停的高风险变更
- `测试集 / 验证集` 只包含本轮策展后的正式资产
- 不要假设 `BadCase / GoodCase` 会自动同步到正式数据集
- 不要使用 `data/badcase/badcase.json` + `scripts/import-badcase-to-feishu.ts` 生成或导入验证集；该脚本是旧的测试集导入工具，只会写 `testSuite` 表，不能代表验证集资产已生成
- 如果本轮有 `conversationCases`，导入前必须逐条自检 `validationId / validationTitle / 关键观察 turn / 是否有 chatId / 动态事实边界`；仅在高风险或证据不足时要求用户逐条确认

导入时使用：

- `POST /test-suite/datasets/scenario/import-curated`：把 `scenarioCases` 幂等 upsert 到 `测试集`
- `POST /test-suite/datasets/conversation/import-curated`：把 `conversationCases` 幂等 upsert 到 `验证集`

注意：

- 同一 `caseId / validationId` 会更新原记录，不会重复创建
- 如果内容发生变化，系统会把旧的 `测试状态 / 批次 / 分数` 等执行结果清回 `待测试`
- 如果 payload 完全一致，导入应保持幂等，不重复重置
- 导入时会自动同步 `资产关联` 表，不需要手工维护来源关系

## Step 9. 跑测试

先读 `test-suite-api.md`、`test-execution-fixtures.md` 和 `observability-troubleshooting.md`，再按批次类型执行：

- 定向独立 scenario 子集：`POST /test-suite/batch/submit` 返回 HTTP 202 和 `data.batchId`；轮询 `GET /test-suite/batches/:id/executions` 直到执行记录都非 pending，再逐条评审。提交不代表业务通过。此接口仅并行执行，`parallel:false` 会拒绝；依赖前序状态的多轮用例使用 conversation queue。旧 `/batch` 同步接口保留兼容，长批次可能遇到网关 504，不要据此重提整批。
- 飞书整表 quick-create 或 conversation queue：按返回的 batch/source ID 轮询进度

输出：

- 通过率
- 未通过用例清单 + 失败原因
- 若通过率不理想，回 Step 5 继续迭代

仅在授权覆盖生产 Dashboard 同步时执行以下步骤。等已有批次的主回复、调用、守卫与评审结果稳定后同步，避免重复运行模型。

1. 先在测试环境通过评审 API 完成评审写入。通过、失败、跳过/资产不可评估要有明确 `review_status / review_comment / failure_reason`；不要只凭 HTTP `success` 判业务通过，也不要只修改生产库导致测试环境和生产评审状态分叉。
2. 收集本轮需要展示的目标 `batchId`，排除临时 smoke、误建批次和与本轮无关的历史批次。
3. 运行 `node scripts/sync-test-suite-batches-to-prod.js <batchId...>`。不要用 `pnpm --` 透传参数。脚本只把现有 `test_batches / test_executions / test_conversation_snapshots` upsert 到生产库，不触发批次执行、不调用模型、不发送候选人消息。
4. 同步输出中 `warnings` 必须为空，且 `production.executionCount` 必须等于这些批次在测试环境的执行记录总数；否则不能宣称同步成功。
5. 用 `.env.production` 的 `CAKE_MACHINE_API_TOKEN` 查询生产端 `GET /test-suite/batches/:id` 和 `GET /test-suite/batches/:id/executions`，全量核对批次名称、状态、总数、通过/失败/待评审（含 skipped）分布，以及至少一条执行详情中的实际回复、工具调用和评审备注。
6. 对用户报告两套口径：Dashboard 的 `pass_rate`（通常以总 case 数为分母）以及剔除 skipped/资产不可评估后的可评估通过率，避免两者看起来矛盾。

未授权、凭据缺失、批次未稳定或隐私未处理时不执行同步，如实说明原因。

生产同步与正式资产导入是两件事：同步批次是为了在 Dashboard 看本次执行证据；`POST /datasets/*/import-curated` 是把通过授权与质量闸门的 case 写入飞书正式 `测试集 / 验证集`。不要因为完成了其中一个就声称另一个也已完成。

创建测试批次时，`batchName` 只写可读的业务标题，不要带工作流标签：

- 推荐：`2026-04-24 用例测试` / `2026-04-24 场景补跑 bc-xxx` / `2026-04-24 回归验证`
- 避免：`反馈验证 SOP 2026-04-24 用例测试`
- `反馈验证 SOP` 只是操作流程名，不是批次标题的一部分

人工评审前确认 API 是否联动飞书，核对该副作用的授权。对已授权的写入分别对账。

- `reviewerSource` 按实际评审者填写，依据 [ReviewerSource](../../../../src/biz/test-suite/enums/test.enum.ts)。Codex 和 Claude 分别使用 `codex`、`claude`。无匹配来源时如实记录工具名和限制，不冒用其他模型身份。
- 场景测试执行 `PATCH /test-suite/executions/:id/review` 后，应自动把 `测试集` 的 `测试状态 / 最近测试时间 / 测试批次 / 错误原因 / 评审摘要` 回写到飞书
- 回归验证执行 `PATCH /test-suite/conversations/turns/:executionId/review` 后，应自动把 `验证集` 的 `测试状态 / 最近测试时间 / 测试批次 / 相似度分数 / 最低分 / 评估摘要` 回写到飞书
- 回归验证批次统计必须按验证样本聚合 turn 级评审：任一 turn 人审失败则整条验证样本失败，任一 turn 待评审则整条验证样本待评审；不要只用平均相似度判断整条样本通过
- `pass_rate` 在回归验证里代表平均相似度，不等同于通过率；对用户报告时同时给出 `通过样本数 / 失败样本数 / 待评审样本数`
- 批量评审/批量执行后必须做全量对账，不要只抽样：`测试集` 记录数和本地 `test_executions` 去重 case 数一致，`验证集` 记录数和本地 `test_conversation_snapshots` 一致，且没有 `待测试` 残留
- 如果发现本地已完成但飞书仍是 `待测试`，先按本地批次结果补写飞书，再回写源 `BadCase` 状态；不要基于未对齐的飞书状态更新样本池
- 如果飞书字段已更新但线上页面没变，不要误判为回写失败；`https://cake.duliday.com/web/test-suite` 读的是生产 test-suite 数据库，不是飞书表
- 使用仓库支持的 Node 版本，Jest 显式加 `--watchman=false`。

评审弹窗展示信息时，优先使用 test-suite 当前执行记录里已经稳定保存的上下文：

- 用户消息 / 历史上下文 / 预期输出 / 实际输出 / 工具调用 / 人工评审状态与备注
- 只有当正式资产能稳定关联到源 `chatId / messageId` 时，才再深挖 `message_processing_records`
- 不要默认把生产消息处理流水整段塞进评审弹窗；否则容易混入不属于测试执行的数据噪音

`https://cake.duliday.com/web/test-suite` 的数据源是生产库里的 `test_batches / test_executions / test_conversation_snapshots`，不是飞书表本身。不要用飞书字段已更新来替代上面的生产同步与 API 对账。

## Step 10. 回写反馈样本池状态

当前授权涵盖源样本回写时，核对本轮涉及的 `BadCase / GoodCase` 记录与正式资产。

回写源样本池前必须先确认正式测试资产已全量对齐：

- `测试集` 中本轮 `来源BadCaseID` 对应记录不应再停留在 `待测试`
- `验证集` 中本轮 `来源BadCaseID` 对应记录不应再停留在 `待测试`
- 只有 `测试集=通过` 且 `验证集=通过` 的源样本才能写 `已解决`
- 如果场景测试已通过但回归验证失败或低于阈值，源 `BadCase` 写 `待验证`，并在 `修复说明` 中写明失败批次和需要人工复核

BadCase 状态只保留 5 个运营可判断状态：

- 刚收集、尚未分析：`待分析`
- 已确认要修、正在修代码 / prompt / 工具、或修完待测：`处理中`
- 测试已跑但还需人工确认，或场景测试已通过但回归验证失败：`待验证`
- 定向测试/回归验证已通过，或已确认无需继续处理：`已解决`
- 现状无法修（依赖外部数据/系统能力缺口，如岗位数据无承载字段、平台侧无接口），与运营对齐后搁置：`暂搁置`（2026-08-04 用户与运营裁定新增，首例 oo83ez03/recvpYfDLkx4Fz）

`暂搁置` 使用规则：

- 只用于「归因已清楚、但当前系统条件下无法根治」的问题；纯粹还没分析、或等产品拍板的问题不算，仍分别停在 `待分析` / `处理中`
- 写入时必须在 `修复说明` 追加：搁置原因（缺什么能力/字段）、已落的兜底（如有）、解除条件（什么变化后重开）
- 巡检和积压盘点时 `暂搁置` 不计入未解决积压，但每次全量盘点要单独列出清单，防止永久遗忘；解除条件满足时改回 `处理中` 重新走修复链路

**双门禁不看单批次**：scenario（测试集）与 conversation（验证集）两侧最近一次证据都为 `passed` 才允许写 `已解决`；任一侧失败写 `待验证`，任一侧待评审写 `处理中`，只有一侧通过仍是 `待验证`，不得关闭。

证据的真相源是生产库的 `test_executions / test_conversation_snapshots`（按 `source_trace.badcaseRecordIds` 反查），不是飞书表。走 `POST /test-suite/executions/:id/write-back` 时 `BadcaseEvidenceResolverService` 会自动现查现算，不需要人工拼台账。

**飞书表当前只有 22 列**（2026-07-29 清理后）：
`问题主键 / 问题ID / 标题 / 根因层 / 来源 / chatId / 候选人微信昵称 / 招募经理姓名 / 咨询时间 / 分类 / 聊天记录 / 用户消息 / 首次发现时间 / 最近复现时间 / 复现次数 / 备注 / 用例名称 / 优先级 / 状态 / 修复说明 / 最近验证批次 / 截图`

那次清理删掉了 GPT 误建的治理列（`测试证据JSON / 证据结论 / 证据更新时间 / 状态更新时间 / 解决时间 / 处理结论 / 待确认方 / 当前责任人 / 期望处理方式 / 测试CaseID / 测试执行ID / 测试批次ID / 验证CaseID / 验证执行ID / 验证批次ID / 评审来源 / 上线时间 / 观察截止时间`）。**不要因为下面提到过它们就自行重建**——删除是用户裁定；确需重启治理台账时唯一入口是 `POST /feishu/sync/badcase-governance/schema {apply:true}`（幂等），且必须先经用户拍板。回写逻辑对这些列做的是"存在才写"，缺列不报错。

历史状态合并规则：

- `待修复 / 修复中 / 待测试` 统一并入 `处理中`
- `已过时` 统一并入 `已解决`

回写字段优先级（只列当前真实存在的列）：

- `状态`：按上面的状态流转写入
- `根因层`：`prompt / stage / tool / data / memory / workflow / policy / unknown`
- `修复说明`：面向人的结论——根因一句话 + 改了什么/PR 号 + 验证批次或核验窗口 + 残余风险。已上线但还不能关闭的，在这里写明"已上线待观察 + 观察截止日"；需要运营或产品拍板的，写明"待确认方：运营/产品"
- `最近验证批次`：机器可追踪的批次 ID 放这里，不要堆进 `修复说明`
- `最近复现时间`：本轮最终验证或复跑时间
- `复现次数`：只有本轮确实统计过复现次数时再写，不要编造

如果历史记录的证据链过粗，先运行 `node scripts/backfill-badcase-evidence.js` 做 dry-run；确认盘点范围后才加 `--apply`。回填按历史批次从旧到新合并，并遵循相同双门禁，不能为了清账伪造缺失的一侧证据。

## Step 10A. 治理进展文档累计更新

仅在飞书 Wiki 更新已获授权且证据已回写时，向 `BadCase 治理进展同步` 追加本轮变化。

- 追加位置固定在 `三、主要治理批次` 末尾、`四、近两周状态清账说明` 之前
- 沿用现有格式：`月 日 时:分：BadCase 治理更新` 三级标题，下面用项目符号列出问题类型、BadCase ID、标题、状态、批次和证据结论
- 同一批状态回写只追加一个治理事件，不要每条 BadCase 各建一个小节
- 每个事件写入稳定 `治理事件ID`；写前扫描文档，命中相同事件 ID 时跳过，保证重试幂等
- 追加的同时会把「一、整体进展」的剩余数与更新时间、「五、当前剩余问题」的剩余数与三态分布刷新成实时值。这两处是静态数字，不跟着改就会逐日变假（7-28 写的 55 到 7-30 已经是 60）
- 历史证据批量回填必须关闭文档同步，避免把清账脚本展开成大量伪“新进展”
- 文档同步失败不能回滚已经成功的 BadCase 状态，但必须在日志与最终报告中明确暴露

**生产已配置完毕（2026-07-29 起）**：运行容器已加载
`FEISHU_BADCASE_GOVERNANCE_WIKI_TOKEN` 与
`BADCASE_GOVERNANCE_DOC_SYNC_ENABLED=true`。要复核可调用
`POST /feishu/sync/badcase-governance/document-check`（只读，返回
title/blockCount/insertionIndex）。不要把它当成“尚未启用”而跳过本步，也不要在文档、
日志或代码中记录 token 值。

**只能有一个写入口。** 三条路径按场景选一条，同一批变更绝不能既走接口又手写——事件 ID 命名不同不会互相去重，会追加出重复小节：

| 场景                                 | 入口                                                            | 事件 ID                                        |
| ------------------------------------ | --------------------------------------------------------------- | ---------------------------------------------- |
| 测试执行评审回写                     | `POST /test-suite/executions/:id/write-back`（自动触发）        | `bcg-<内容哈希>`                               |
| 每日巡检等直接改飞书表的链路         | `POST /feishu/sync/badcase-governance/document-append`          | 调用方传稳定值，如 `bcg-daily-triage-20260730` |
| 文档被人手改过、只想把数字拉回真实值 | `POST /feishu/sync/badcase-governance/document-refresh-summary` | 不产生事件                                     |

启用前先调用 `POST /feishu/sync/badcase-governance/document-check` 做只读检查。生产配置 `FEISHU_BADCASE_GOVERNANCE_WIKI_TOKEN`，确认机器人具备 Docx 编辑权限后再设置 `BADCASE_GOVERNANCE_DOC_SYNC_ENABLED=true`。关闭开关时只生成 dry-run 日志，不写文档。

## Step 11.（可选）广播

仅当用户授权通知且明确接收方与内容时发送。否则只交付草稿。

通过已有飞书告警服务发送时检查响应，避免重复通知。
