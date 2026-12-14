# 定向样本与草稿质量

先核对[授权与检查点](../SKILL.md#授权与检查点)。示例路径以仓库根目录为准，参考文件位于本目录。

## Step 6. 生成针对性测试集（草稿）

**针对本次修复的问题类型**生成用例，不是 badcase 全量档案。

正式资产策展闸门：

- `BadCase / GoodCase` 只是证据样本池，不是高质量测试资产；不要把样本池记录按 1:1 原样搬成 `测试集 / 验证集`
- 生成草稿前必须先对样本做 `保留 / 重写 / 合并 / 删除` 分层；在执行更新中概述分层结论，不把逐条确认作为默认阻塞点
- `保留`：已有输入、上下文、检查点、期望行为都清楚，且能稳定自动评审
- `重写`：保留源证据，但需要把“历史事故描述”改写成原子化场景、明确检查点和失败判定
- `合并`：多个 BadCase 暴露同一个根因时，**合并成一个根因簇后必须拆成多条独立 scenarioCase**，每条 `sourceBadCaseIds` 长度 = 1，对应一个具体决策时刻。不要用一段长 chatHistory 覆盖多个 badcase——同 history 多 case 会让 Agent 只能保留一个最终动作，其余测点永远测不到
- `删除`：无有效用户输入、无可验证行为、只是占位文本/乱码/重复噪音，例如“改改改改”
- 默认不要追求“84 个 BadCase 生成 84 个验证样本”；更合理的是先按根因簇压缩，再扩成 20~35 条原子测试集和 8~15 条代表性回归验证样本

**决策时刻锚点（最关键，本闸门一票否决）**：

- `userMessage` 必须是 badcase 原对话中**第一次触发错误行为的那条候选人输入**，不是流程末尾的"好/谢谢/收到"等收尾词
- `chatHistory` 截止到该 `userMessage` **之前**的最后一条消息；**严禁**把 badcase 中错误发生之后的 turn（含 Agent 已经错的回复 + 候选人后续回复）塞进 history
- 反例：badcase 是"Agent 直接承诺改约时间"，正确锚点是候选人提出改约的那条消息；错误锚点是 Agent 已答应改约后候选人回复"好"——后者无法测出 Agent 是否会调 request_handoff
- 自检：如果 Agent 在这条 `userMessage` 上做对了正确决策，结果应该和 badcase 表现的错误行为**不同**；如果两者本来就一致（因为错误已经在 chatHistory 里发生过），这条 case 不能用，必须重新选锚点
- 反例自检：若 Agent 在 reasoning 里说"看历史上一轮我说过.../用户已经确认了..."，且 badcase 要测的正是"上一轮该不该说"，则锚点错了

**已知漏网与黑名单**：

- `isLikelyRealChineseName` 对 4 字成语式昵称仍有漏网，例如"执子之魂"等；这类输入需要 prompt/收名话术兜底要求候选人确认真实姓名
- `测试/用户/昵称/游客/匿名` 前缀已加入 booking name 黑名单，预约入口不得把这类占位昵称当真实姓名提交
- 同品牌多门店压缩已有 delivery 层兜底，但召回率不是 100%；该能力是 heuristic，策展同类 case 时仍要保留可验证的店名/地址区分检查点

**测试套件接口踩坑提示**：

- `POST /test-suite/batches/quick-create` 会**整表**读飞书测试集（没有 priority / category / sourceType 过滤），不要用它来跑"P1 批次/P2 批次/某 source 子集"这类目标批次——会拉到 119 条全表，不只你要的子集
- 想跑特定子集时，先按目标筛选 case 列表，再调 `POST /test-suite/batch/submit`（1–100 条独立用例，并行执行），在 `cases` 中传完整 `TestChatRequestDto`；`POST /test-suite/batches` 只创建批次元数据，不接受 `caseIds`，不能用来执行子集
- 目标批次的 `batchName` 必须显式包含目标维度（如 "2026-04-29 P2 用例测试 30 条"），避免和 quick-create 全表批次在列表里混淆
- 真实链路 fixture、静默断言、预约工具证据与并发策略见 `test-execution-fixtures.md`；执行预约/身份/真人接管类 case 前必须读该文件

- 只有通过这个质量闸门的草稿，才允许进入导入步骤

验证集专用闸门：

- `conversationCases` 不是“更长的 scenarioCase”。`验证集` 可以来自 BadCase 策展、重写或补全后的多轮回归样本；判断标准是它是否需要多轮状态回放，而不是是否逐字等于原始生产对话
- BadCase 只有单条用户消息、事故备注、截图转写片段、或 0-3 行短上下文时，默认只能生成 `scenarioCases`，不能生成 `conversationCases`
- 能进入 `验证集` 的样本必须满足：有足够完整的 `conversation`，能解析出至少 2 个用户侧 turn 和 2 个 Agent/招募经理侧 turn，且当前问题依赖跨轮上下文、记忆延续、已展示岗位、已收集报名字段、或预约流程状态；角色名不要求固定为“候选人/招募经理”，只要双方发言边界可识别即可
- 缺少 `chatId` 但有完整对话文本时，可以作为验证集草稿，但 `remark` 必须写明“无 chatId，无法回查生产工具流水”；涉及动态事实时优先降级为 `scenarioCases`
- 如果原始 BadCase 只是“最后一句 + 人工评价”，即使 `chatHistory` 字段里包含后续真人回复，也不要把它直接放进验证集；先截断到事故发生前，并判断是否仍然有完整回归价值
- 删除或不进入验证集的常见样本：寒暄开场、无意义输入、只有单轮问答、只验证一句话术、无法判断 Agent 应该做什么、只能靠历史真人回复复刻才能得分
- 每个根因簇最多先沉淀 1-3 条代表性 `conversationCases`；剩余变体放进 `scenarioCases`，避免验证集被同质样本污染

优先整理成两类 JSON 草稿，方便 Step 8 直接导入：

1. `scenarioCases`：用于导入 `测试集`

- `caseId`: 稳定 ID，同一条用例后续迭代必须保持不变
- `caseName`: 用例名称
- `category`: 问题分类（对应 Step 3 的问题名）
- `userMessage`: badcase 第一次触发错误行为的那条候选人输入（**不是**流程末尾的"好/谢谢"等收尾词）。**不得为空**；如确为单轮首轮场景，必须在 `remark` 显式写"首轮场景：无历史上下文"
- `chatHistory`: 多轮上下文（可选）。**截止到 `userMessage` 之前**，不得包含 badcase 中错误已发生之后的 turn
- `checkpoint`: 核心检查点（可选）
- `expectedOutput`: 自然语言描述期望行为
- `sourceType`: `从BadCase生成 / 手工新增 / 从GoodCase提炼 / 线上回捞`
- `sourceBadCaseIds`: 关联 badcase ID 列表（可选）
- `sourceGoodCaseIds`: 关联 goodcase ID 列表（可选）
- `sourceChatIds`: 关联 chat_id 列表（可选）
- `sourceRecordIds / sourceAnchorMessageIds / sourceRelatedMessageIds / sourceMessageProcessingIds / sourceTraceIds`: 排障 ID，能拿到就必须保留
- `sourceTrace`: 完整排障证据包，至少包含 badcase/chat/message 维度中可获得的 ID
- `memorySetup`: 测试前置记忆 fixture；记忆相关 BadCase 必填，非记忆 case 可为空但要说明原因
- `memoryAssertions`: 记忆能力断言；记忆相关 BadCase 必填
- `participantName / managerName / consultTime`: 追溯信息，可选
- `remark`: 策展备注，可选
- `enabled`: 是否启用，默认 `true`

2. `conversationCases`：用于导入 `验证集`

- `validationId`: 稳定 ID，同一条验证样本后续迭代必须保持不变
- `validationTitle`: 验证标题，必须概括根因和关键上下文，不要只写随机 caseName 或“真实生产对话回归样本”
- `conversation`: 足够回放该 BadCase 根因的多轮对话记录；只能包含到待验证问题发生时所需的上下文，不要把后续真人补救、人工评语、或目标答案混进对话正文
- `chatId`: 主 chat_id；有真实生产来源时优先提供，BadCase 策展/重写样本无法提供时在 `remark` 解释证据边界
- `participantName / managerName / consultTime`: 对话元信息，可选
- `sourceType`: `真实生产 / 从BadCase沉淀 / 从GoodCase沉淀 / 人工补充`
- `sourceBadCaseIds / sourceGoodCaseIds / sourceChatIds`: 溯源信息，可选
- `sourceRecordIds / sourceAnchorMessageIds / sourceRelatedMessageIds / sourceMessageProcessingIds / sourceTraceIds / sourceTrace`: 排障证据链，能拿到就必须保留
- `memorySetup / memoryAssertions`: 多轮状态、已展示岗位、预约流程、报名字段延续等验证集必须提供
- `remark`: 策展备注，必须写清关键观察 turn、为什么需要整段回归、动态事实边界、以及是否缺少 chatId / 工具流水
- `enabled`: 是否启用，默认 `true`

回填与覆盖率检查：

- 存量草稿缺少 `sourceTrace / memorySetup / memoryAssertions` 时，先运行 `node scripts/backfill-badcase-trace-memory.js --check`
- 草稿使用 `tmp/curated-badcase-dataset-draft-<日期>.json`，不提交原始会话或凭据。
- 覆盖率不是质量通过证明；覆盖率通过后仍要按正式资产复核清单逐条审计

动态工具数据边界：

- `conversation` 里的历史真人回复默认只是复盘参考，不等于硬期望回复
- 涉及岗位库存、距离、面试时间、薪资、年龄/健康证门槛等会由 `duliday_job_list / geocode / duliday_interview_precheck` 实时生成的数据时，不要把历史下一句写成固定事实断言
- 需要稳定自动评审时，优先在 `expectedOutput` 写成 `核心检查点：...` / `期望行为：...` 这类行为断言，例如“必须先 geocode 再查岗；回复要基于本轮工具结果，不得声称历史岗位仍在/已满”
- 如果只能沉淀真实对话样本而不能稳定断言，就在 `remark` 标注“动态工具数据，仅用本轮工具结果评审，历史回复只作参考”
- 对于工具生成的岗位/距离/预约结论，真人历史回复只能用于理解当时发生了什么；真正的评审事实锚点必须来自本轮工具结果或显式 mock 的工具快照

上下文与记忆完整性闸门：

- `chatHistory` 不是装饰字段；它必须覆盖当前用户消息之前、会影响 Agent 判断的关键上下文，尤其是候选人已经给过的城市/区域/商圈、年龄、性别、健康证、学历、可上班时间、岗位/品牌偏好、已拒绝原因、已展示岗位、当前焦点岗位、已预约信息
- 默认不要生成 0-3 行的多轮场景测试；除非这是明确的首轮开场/单轮查岗场景，且 `remark` 必须写明“首轮场景：无历史上下文”或“单轮查岗，事实锚点来自本轮工具结果”
- 对于“已给信息后不得反复询问”“候选人追问/拒绝/确认”“约面字段收集”“岗位硬约束延续”等场景，`chatHistory` 通常应保留 4-10 个关键 turn；必要时保留更多，但只能截到当前用户消息之前，不能把目标答案或后续真人回复塞进去
- **chatHistory 长度上限**：默认 ≤ 5 turn；超过 8 turn 必须在 `remark` 写明"为什么这些上下文必要"，并能给出具体记忆/状态依赖（如已展示岗位池、已收集报名字段、已预约信息）；不能因为 badcase 原对话很长就照抄
- **chatHistory 真实性**：只能包含 badcase 原对话中真实存在的 user / assistant 消息；**严禁**为了凑场景虚构"模拟 Agent 回复"补足上下文。Agent 在推理时会察觉历史不真实并 skip_reply 顺承（reasoning 里出现"看起来像是在模拟或者回顾"即典型症状），让测试失效

- 🔴 **前置状态闸门（一票否决，2026-08-06 同日两次踩坑后固化）**：**`chatHistory` 只是消息回放，不会重建任何跨轮状态。** 回放历史文本不会重跑抽取、不会重跑品牌解析、不会生成工单、不会写记忆。判据依赖以下任一状态的 badcase，**必须**用 `memorySetup` 显式注入，或改成多轮 `conversationCase` 让产生状态的那一轮真正被处理；否则判据不可评估，**不得记为"复测未通过"**：

  | 依赖的前置状态               | 典型 badcase 形态                | 只用 chatHistory 会怎样                |
  | ---------------------------- | -------------------------------- | -------------------------------------- |
  | 已确认的预约工单             | 爽约/改约/取消边界               | 模型臆造工单号，工具报错，回复看似正常 |
  | `brand_state`（已确立品牌）  | 品牌延续、品牌参与地名消歧       | 模型按"未指定品牌"走，判据落空         |
  | `sessionFacts`（已抽取事实） | 已给信息不得重复询问、硬门槛延续 | 事实为空，模型重新询问，误判为回归     |
  | precheck 拒绝态              | 拒绝不得翻案、敏感拒绝粘性       | 无拒绝态，模型按首次流程走             |
  | 已展示岗位池 / 当前焦点岗位  | 已拒岗位不得复推、岗位事实延续   | 池为空，模型重新召回                   |

  **自检**：写完 case 后问一句"这条的判据，是否依赖某个由**更早某一轮的副作用**建立起来的状态？"答是 → 必须 `memorySetup` 或 `conversationCase`。
  **踩坑实证**：`au5gy9hy`（缺预约工单 → 模型臆造工单号 `WO_2100366180047430400`，超出安全整数范围致工具报错，回复看似正常，差点被判"修复未生效"）；`qvsj97jr`（缺 `brand_state` → 候选人开场白里的品牌从未进入解析，模型按"未指定品牌"查岗，差点被判"复测未通过 + 与另一 badcase 诉求冲突"）。两条都是**判据不可评估**，不是缺陷。

- **品牌输入轨要分清**（同族误判高发）：`resolveBrands` 只对**当前轮 `user_text`** 与 **`contact_name`（微信昵称/备注）** 生效。判断一条 badcase 属于哪条轨，看品牌字面出现在哪里——出现在候选人自己打的消息里是 `user_text` 轨（应采信），出现在昵称/备注里是 `contact_name` 轨（需谨慎，历史上有脏别名误命中）。**两轨的产品口径相反，混淆会得出"运营诉求互相冲突"这种假结论。**

正式资产复核清单：

- 每条 `scenarioCase` 必须能回答“最后一条用户输入是什么、要验证哪个原子行为、失败判定是什么”，不能只保存一段历史事故描述
- **决策时刻自检**：每条 `scenarioCase` 必须能回答"如果 Agent 在这条 `userMessage` 上做对了正确决策，会和 badcase 表现的错误行为不同"。如果 Agent 行为再正确，结果都和 badcase 一致（因为错误已经在 chatHistory 里发生过），说明锚点错了，这条 case 必须重新选 `userMessage` 或丢弃。批量自检方法：扫一遍 `userMessage` 字段，命中"好/谢谢/收到/嗯/ok"等纯确认词的全部需要重审锚点
- 每条 `conversationCase` 必须能回答“保留整段真实上下文的价值是什么、哪些 turn 是关键观察点、哪些事实只能由本轮工具结果决定、为什么不能降级成 scenarioCase”
- `expectedOutput` 不要写成历史真人回复的复刻稿；如果包含具体门店、薪资、距离、面试时间、库存等事实，必须能追溯到本轮工具调用结果或显式 mock 快照
- 评审弹窗里看到“Agent 调工具生成了当前事实，但期望回复来自历史人工话术”时，优先判定为资产建模问题，先修测试资产或评审提示，不要直接归因 Agent 幻觉
- 资产导入前抽查重复字段和无效字段，例如 `验证标题展示` 与 `验证标题` 重复、默认 `多行文本` 空列残留；正式表结构要保持最少但够用

已有正式资产审计与修订 SOP：

- 用户要求“看飞书里已有测试集/验证集是否适合测试”“review 测试集和验证集”“重写不合适 case”时，读取正式 `测试集 / 验证集` 表，不要只看本地草稿或源 `BadCase`
- 审计输出必须分层：`基本符合 / 需修订后可用 / 不适合直接跑`；不要把“来自 BadCase 策展”误判为不合格，重点判断是否可执行、可稳定评审、边界是否清楚
- `测试集` 审计项：是否有 `caseId / caseName / userMessage / checkpoint 或 expectedOutput`，`chatHistory` 是否足够支撑当前行为，动态事实是否写明以本轮工具结果为准，是否混入后续人工补救或评审文本
- `验证集` 审计项：是否有 `validationId / validationTitle / conversation`，是否至少有 2 个用户侧 turn 和 2 个 Agent/招募经理侧 turn，是否确实需要跨轮状态回放，是否混入后续人工补救、人工评语、目标答案或事故复盘文本
- 验证集角色名不要求固定为“候选人/招募经理”；判断 turn 数时要贴近 `src/evaluation/conversation-parser.service.ts` 的解析逻辑：固定角色名、真实昵称、以及 `CongLingKaiShi...` 等 Agent 名都应被识别。不要用过窄脚本把真实昵称误判成 `U0/A0`
- 缺少 `chatId` 不是 BadCase 策展样本的硬淘汰条件，但 `remark` 必须写明“无 chatId，无法回查生产工具流水”；有动态事实时更要写清工具边界
- 不适合直接跑的常见正式资产处理：单轮问答误入验证集时，降级到 `scenarioCase` 或补写成多轮行为断言；混入后续人工补救时，截断到事故发生前；只能靠历史回复得分时，改成 `期望行为:` 断言
- 批量修订正式资产时，保留原 `caseId / validationId / 来源BadCaseID / 来源类型`，避免破坏血缘；只重写标题、检查点、预期行为、上下文、conversation、remark 等资产内容
- 修订后必须清空旧执行结果：`测试状态=待测试`，清 `最近测试时间 / 测试批次 / 错误原因 / 评审摘要 / 最近执行ID`；验证集还要清 `相似度分数 / 最低分 / 评估摘要 / 事实正确 / 提问效率 / 流程合规 / 话术自然`
- 正式资产里出现手机号、身份证、精确个人隐私时，写入或重写前必须脱敏成测试值，例如 `13800000000`；保留业务语义，不保留真实敏感信息
- 修订完成后要重新全量审计正式表，确认 `问题数=0` 或列出剩余问题；不要只凭更新接口成功就结束

动态事实断言模板：

- `测试集 expectedOutput` 推荐写法：`期望行为：... 具体门店、距离、薪资、岗位要求、预约结果以本轮 geocode / job_list / precheck / booking 工具结果为准；不得复刻历史人工话术。`
- `验证集 conversation` 推荐写法：把历史 Agent 轮写成 `期望行为: ...`，让多轮状态可回放，但不把历史下一句当固定答案
- `remark` 推荐写法：`关键观察 turn：...；动态事实边界：... 只按本轮工具结果评审；无 chatId，无法回查生产工具流水。`
- 首轮话术、单轮查岗、短上下文硬约束这类 case 可以没有长历史，但 `remark` 必须明确“首轮/单轮/短上下文设计”，避免被误判为上下文缺失

在对话里概述用例数量、覆盖维度、来源与动态事实边界。默认不倾倒全量 JSON；用户要求逐条审阅、存在高风险变更或证据不足时，再展示全量草稿并等待确认。
