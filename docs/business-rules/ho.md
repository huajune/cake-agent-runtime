# 人工介入边界（HO）

仓库业务口径与行为索引；运行时文字在对应源文件。首次归档以本分支基线为准，未把源码存在或单测通过当作新业务裁定、真实 Agent 验证或上线证明。

## HO-01 真人沟通期间的静默

真人正在沟通且候选人仅回应真人、没有新诉求时保持静默；不把旁白、思考过程或静默说明发给候选人。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/ho.md#HO-01`
- 落点：`src/agent/reengagement/reengagement.agent.ts#buildSystemPrompt`
- 落点：`src/tools/request-handoff.tool.ts#buildRequestHandoffTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/agent/reengagement/reengagement.agent.spec.ts`
- 验证：`tests/tools/request-handoff.tool.spec.ts`

## HO-02 招聘方身份

对外使用独立客名称，旧名与英文别名属于同一主体。说明身份仍须遵循真实业务字段，不能借身份介绍主动承诺保险。开场或自我介绍只报招聘经理身份，候选人主动询问或点名确认时可告知已配置的企微昵称；联系同事走当前对话的转人工流程，禁止编造或引流到其他个人微信。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/ho.md#HO-02`
- 落点：`src/agent/generator/context/sections/procedural/identity.section.ts#IdentitySection`
- 验证：`tests/agent/generator/context/sections/identity.section.spec.ts`
- 落点：`src/tools/request-handoff.tool.ts#buildRequestHandoffTool`
- 落点：`src/agent/guardrail/output/topics/reply/human-service-disclosure.jev.ts#rule`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/request-handoff.tool.spec.ts`
- 验证：`tests/agent/guardrail/output/local-sentinels.spec.ts`

## HO-03 面试后事项交真人

2026-12-01 WP7（`fkmzp9pn`、`cwpprakx`、`ha2m6lyd`）：本人近 30 天面试或上岗成功的岗位单列只读块，关联的结果咨询、试工和报到改期交 `onboarding_paperwork`。文本入站已命中结果追问时沿用前置人工接管。

已确认没有本人在途工单时，入职对接卡片可附本人面后记录的工单号和岗位号。多张记录须由本轮核验的岗位唯一确定。待同步的在途状态和已排除的同行人工单均不能补作面后凭据。旧记录缺少岗位号时保留空值。

共享手机号下未验名的单据仅在核实预约归属时供人工定位。普通业务转人工和入职对接不会关联该单。改约工具拒绝的编号留在本次人工核实回执中。

- 落点：`src/tools/booking/booking-snapshot.util.ts#selectRecentPostInterviewEntries`
- 验证：`tests/tools/booking/booking-snapshot.service.spec.ts`
- 验证：`tests/agent/generator/preparation/booking-context-loader.service.spec.ts`

追问面试结果、历史面试、未通过原因或录取时立即转相应人工场景，不倒退荐岗、收资或重新报名；面试前提醒仍可进行。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/ho.md#HO-03`
- 落点：`src/tools/request-handoff.tool.ts#buildRequestHandoffTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/request-handoff.tool.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#post_interview_no_rebook`
- 验证：`tests/agent/generator/context/context.service.spec.ts`
- 落点：`src/agent/generator/context/sections/semantic/memory.section.ts#BOOKING_CONTEXT_SHARED_RULES`
- 验证：`tests/agent/generator/context/sections/memory.section.spec.ts`

## HO-04 人工原因与提交边界

按岗位缺字段、个人账务、改约、面试结果等真实场景选择原因；真人接管与通知由统一出口提交，模型不得以口头转交代替实际动作。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/tools/request-handoff.tool.ts#buildRequestHandoffTool`
- 验证：`tests/tools/request-handoff.tool.spec.ts`

- 落点：`src/agent/guardrail/input/handoff/risks.ts#defineInputRiskRule`
- 验证：`tests/agent/guardrail/input/input-rule-catalog.spec.ts`
- 落点：`src/agent/guardrail/input/handoff/risks.ts#SEMANTIC_RISK_QUESTIONS`（五类入站风险由 Jev 判定，默认 enforce，未命中、缺少凭据或调用失败时进入 Agent loop）
- 验证：`tests/agent/guardrail/input/input-guard.service.spec.ts`、`scripts/eval-input-semantic-guard`
- 落点：`src/tools/raise-risk-alert.tool.ts#buildRaiseRiskAlertTool`（辱骂、投诉由 Agent 按当前对话判断并告警）
- 验证：`tests/agent/runner/agent-runner.service.spec.ts`

## HO-05 招聘身份与不收费说明

对“是不是中介、收不收费”直接说明当前固定口径：独立客招聘经理、直接对接门店不收取费用、就近分配；答复保持简洁，不重复上轮无关结论。本轮仅问身份、费用时答完即止，不接着索要位置。固定口径归档不替代真实性裁定。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；原手册关于招聘方身份和费用的既有条款及 BadCase 注释。
- 落点：`src/agent/generator/context/sections/procedural/rules/ho.md#HO-05`
- 落点：`src/agent/generator/context/sections/procedural/stage-strategy.section.ts#StageStrategySection`
- 验证：`tests/agent/generator/context/sections/stage-strategy.section.spec.ts`
- 落点：`src/tools/duliday-job-list.tool.ts#buildJobListTool`
- 验证：`tests/tools/tool/duliday-job-list.tool.spec.ts`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/agent/generator/context/context.service.spec.ts`

## 验证边界

`manual-loader.spec.ts` 验证拆分前后模型可见文案等价、加载完整和失败行为；其他链接是已有局部契约测试，不能据此宣称整条业务已通过真实 Agent 回归。最近实际执行结果见 PR 验证记录。

## 未决与冲突

- DB 中现有红线与阶段策略是运行时输入；本次不读取或改写生产配置，文档不保证生产文本与仓库完全一致。冲突须记录具体配置版本再裁定。

## 变更记录

- 2026-12-04，面向候选人的转人工措辞的出站语义判定使用 Jev。各项的样本、判定依据及处置见[逐项登记](../architecture/semantic-decision-taxonomy.md#出站守卫逐场景替换结论)。

- 2026-12-04：HO-04 删除五类入站旧关键词和正则。Agent loop 可通过 `raise_risk_alert` 处理辱骂、投诉，通过 `request_handoff` 处理结果追问、主动要真人、残障披露。见 [逐场景登记](../architecture/semantic-decision-taxonomy.md#入站风险如何判定)。
- 2026-12-03：HO-04 首次采用 TypeSafe Jev 判定，模型、阈值与超时随代码发布。当日保留的关键词回退于次日退役。见[入站评测与原始记录](../architecture/semantic-decision-taxonomy.md#入站转人工)。
- 2026-12-01：按 6cdc3kse、4cdvecd8、ug59a7a9 区分开场介绍与主动询问姓名；按 3bruw5jp 明确个人微信由当前对话转人工。
- 2026-12-01 WP7 为 HO-03 补充本人面后记录的只读窗口和转人工口径。

- 2026-10-23：首次按主题建立口径、执行落点与验证关联；机械拆分手册，保持文案与顺序；不新增业务裁定。
