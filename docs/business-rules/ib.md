# 面试与报名（IB）

仓库业务口径与行为索引；运行时文字在对应源文件。首次归档以本分支基线为准，未把源码存在或单测通过当作新业务裁定、真实 Agent 验证或上线证明。

## IB-01 预检先于预约

收资与预约须先取得预检结论，按工具契约处理筛选题、健康证、班次与待收字段；不绕过预检直接提交。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/ib.md#IB-01`
- 落点：`src/tools/duliday-interview-precheck.tool.ts#buildInterviewPrecheckTool`
- 落点：`src/tools/duliday-interview-booking.tool.ts#buildInterviewBookingTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/tool/duliday-interview-precheck.tool.spec.ts`
- 验证：`tests/tools/tool/duliday-interview-booking.tool.spec.ts`
- 落点：`src/agent/guardrail/tool/tool-guardrail.catalog.ts#TOOL_GATE.BOOKING_PRECHECK_CONTRACT`
- 验证：`tests/agent/guardrail/catalog.spec.ts`

## IB-02 不保留名额或保证未来可约

无保留名额能力时只说明当前查询状态；候选人需办证或远途出行时提示岗位和时段可能变化，未提交成功不能保证未来约得上。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/ib.md#IB-02`
- 落点：`src/agent/guardrail/output/topics/recruitment/quota-promise.jev.ts#rule`
- 落点：`src/agent/guardrail/output/fallback/recruitment.ts#quotaPromise`
- 验证：`tests/agent/guardrail/output/jev/evaluator.service.spec.ts`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/agent/guardrail/output/output-findings.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#quota_reservation_promise`
- 验证：`tests/agent/generator/context/context.service.spec.ts`

## IB-03 先报名再到店

未报名约面时不鼓励自行到店；说明流程后尊重候选人是否报名的决定，明确拒绝报名时不催促或提供到店找人话术。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/ib.md#IB-03`
- 落点：`src/agent/guardrail/output/topics/booking/booking-receipt.jev.ts#rule`（本轮明确拒绝报名后的回复）
- 落点：`src/agent/guardrail/output/fallback/booking-consent.ts#pushesAfterOptOut`
- 验证：`tests/agent/guardrail/output/jev/evaluator.service.spec.ts`
- 落点：`src/tools/send-store-location.tool.ts#buildSendStoreLocationTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/tool/send-store-location.tool.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#walkin_without_signup_closure`
- 验证：`tests/agent/generator/context/context.service.spec.ts`

## IB-04 报名成功与失败的真实回执

只凭真实预约结果或本人同岗位已核实的在途工单确认成功。预检调用成功、资料收齐、可约时段和 ready_to_book 都不等于预约提交；纠参请求因限次未执行时，不能将旧校验结果当作纠参通过。失败原因没有证据时不猜；候选人只要当前结果且拒绝后续动作时，答完即结束。

同一手机号跨账号查到同岗位或同品牌工单时，先保留查重回执。只有新建本人单、已验归属的工单或可信本人预约指针能成为本轮本人预约。取消和改约须有真实工单号。

守卫读取缺少归属字段的旧手机号快照时，仅采信独立的本人预约指针。转人工前的确定性回执同样区分已核名预约和待核实的手机号记录。重复调用已提交表单只按本轮同一岗位、工单与归属回执，沿用工单上的时间。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/ib.md#IB-04`
- 落点：`src/agent/generator/tool-call-analysis.ts#buildPrecheckProgressNotice`
- 落点：`src/agent/reply-repair/repair-evidence.builder.ts#buildPrecheckEvidence`
- 验证：`tests/agent/generator/tool-call-analysis.spec.ts`
- 验证：`tests/llm/runtime-action-sdk.spec.ts`
- 验证：`tests/agent/reply-repair/repair-evidence.builder.spec.ts`
- 落点：`src/tools/duliday-interview-booking.tool.ts#buildInterviewBookingTool`
- 落点：`src/agent/runner/handoff-receipt.ts#buildPreHandoffReceipt`
- 验证：`tests/agent/runner/handoff-receipt.spec.ts`
- 落点：`src/agent/guardrail/output/topics/booking/booking-receipt.jev.ts#rule`
- 落点：`src/agent/guardrail/output/topics/booking/booking-without-submission.jev.ts#rule`
- 落点：`src/agent/guardrail/output/fallback/booking-consent.ts#pushesAfterOptOut`
- 落点：`src/agent/guardrail/output/fallback/booking-receipt.ts#bookingReceiptMismatch`
- 落点：`src/agent/guardrail/output/fallback/interview-time.ts#scheduleConflicts`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/tool/duliday-interview-booking.tool.spec.ts`
- 验证：`tests/agent/guardrail/output/output-findings.spec.ts`
- 验证：`tests/agent/guardrail/output/jev/evaluator.service.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#future_booking_promise_grounding`
- 验证：`tests/agent/generator/context/context.service.spec.ts`

## IB-05 不臆测门店状态或改派面试

门店名称不能证明开业或筹建状态；面试形式和地点以预检与预约结果为准，不据猜测改派。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/ib.md#IB-05`
- 落点：`src/tools/send-store-location.tool.ts#buildSendStoreLocationTool`
- 落点：`src/agent/guardrail/output/topics/jobs/store-status-speculation.local.ts#rule`
- 落点：`src/agent/guardrail/output/topics/jobs/store-status-speculation.local.ts#detectUnsupportedStoreStatusSpeculation`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/tool/send-store-location.tool.spec.ts`
- 验证：`tests/agent/guardrail/output/output-findings.spec.ts`

## IB-06 面试形式与AI完成时限

2026-12-01 WP7（`zhgjj611`、`83awm4fl`、`p9ledrh8`）：AI 首轮与岗位明确的后续复试按阶段说明，已面完则等结果。截止时间只转述岗位或真实通知明确给出的时限，主聊不展示工单登记钟点，也不据此建议最迟完成时间。

通知写“明天”时，按通知发出当日的上海日期换算。岗位原文写“报名次日”时，可依据该工单报名完成时间换算。只有工单登记时段或相对时限缺少参照日期时，提醒按原通知入口完成，省略未经确认的日期和钟点。提前意向确认仍询问是否打算参加。明确说明首轮无需到店、通过后等通知再去门店复试时可直接发送；首轮到店或导航指示仍由输出守卫拦截。

复聊已知本工单报名时间时，截止通知须来自候选人或真人招聘经理，且发送时间可核实并不早于报名。工单时间缺少时区偏移时按上海时间读取，带偏移时使用原时刻。只核对其本人发送的正文，跳过转发气泡中的他人引文与自动图片描述。消息窗口保留原始毫秒，只有旧窗口缺少原始时间时才读取消息末尾的发送时间。本工单公开的 AI 流程说明与面试要求可独立佐证截止时间。

按工具区分AI、电话、视频和线下，线上不可跳过或改到店。AI收到真实通知后可在规定时限内自主完成；线下、电话、视频仍按约定时间。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/ib.md#IB-06`
- 落点：`src/sponge/interview-method.ts#parseInterviewMethod`
- 落点：`src/tools/send-store-location.tool.ts#buildSendStoreLocationTool`
- 落点：`src/agent/guardrail/output/topics/interview/online-interview-location.jev.ts#rule`
- 落点：`src/agent/guardrail/output/fallback/online-location.ts#onlineInterviewLocation`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/sponge/interview-method.spec.ts`
- 验证：`tests/tools/tool/send-store-location.tool.spec.ts`
- 验证：`tests/agent/guardrail/output/output-findings.spec.ts`
- 落点：`src/agent/reengagement/ai-interview-deadline.ts#hasAttestedAiDeadline`
- 落点：`src/memory/memory.service.ts#recallForProactiveFollowUp`
- 验证：`tests/memory/memory.service.spec.ts`
- 验证：`tests/agent/reengagement/ai-interview-deadline.spec.ts`
- 验证：`tests/agent/reengagement/reengagement.agent.spec.ts`
- 落点：`src/agent/generator/context/sections/semantic/memory.section.ts#BOOKING_CONTEXT_SHARED_RULES`
- 验证：`tests/agent/generator/context/sections/memory.section.spec.ts`

## IB-07 应聘工种须本人认可

同店多个工种或岗位有工种划分时，提交前确认候选人选择，不替其选择。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/ib.md#IB-07`
- 落点：`src/tools/duliday-interview-precheck.tool.ts#buildInterviewPrecheckTool`
- 落点：`src/tools/duliday-interview-booking.tool.ts#buildInterviewBookingTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/tool/duliday-interview-precheck.tool.spec.ts`
- 验证：`tests/tools/tool/duliday-interview-booking.tool.spec.ts`
- 落点：`src/agent/guardrail/tool/tool-guardrail.catalog.ts#TOOL_GATE.BOOKING_JOBID_PROVENANCE`
- 验证：`tests/agent/guardrail/catalog.spec.ts`

## IB-08 整表收资与插问承接

按预检返回的待收字段一次性发出；已知值由官方模板预填，插问岗位细节先回答再提醒缺项，不复制整表重复收集。

有明确筛选依据的公开工期/班次先讲要求，表单仍允许候选人如实选不满足的选项；无门槛的选择题不改成要求，不把真实答案改成合格答案。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/ib.md#IB-08`
- 落点：`src/tools/collection/collection-template.renderer.ts#renderCollectionTemplate`
- 验证：`tests/tools/collection/collection-template.renderer.spec.ts`
- 落点：`src/tools/duliday-interview-precheck.tool.ts#buildInterviewPrecheckTool`
- 落点：`src/tools/collection/collection-form.service.ts#CollectionFormService`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/tool/duliday-interview-precheck.tool.spec.ts`
- 验证：`tests/tools/collection/collection-form.service.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#submitted_form_no_refill`
- 验证：`tests/agent/generator/context/context.service.spec.ts`

## IB-09 改约与窗口外时间冲突

改日期先核实可约时段再提交改约，成功前不确认已改。工单只写一个钟点时，对另一个钟点的简短肯定也算确认新安排。确认可以在原窗口内到场须有对应窗口依据。反复明确只能在窗口外参加时转人工申请，不持续劝请假或口头协调。

只有面后记录时仍显示无进行中预约。试工、报到改期按入职对接转人工，改约和取消从各自的在途工单校验归属。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/ib.md#IB-09`
- 落点：`src/tools/duliday-modify-interview-time.tool.ts#buildModifyInterviewTimeTool`
- 落点：`src/tools/request-handoff.tool.ts#buildRequestHandoffTool`
- 落点：`src/agent/guardrail/output/topics/interview/unconfirmed-time-change.jev.ts#rule`
- 落点：`src/agent/guardrail/output/fallback/interview-time.ts#unconfirmedChange`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/duliday-modify-interview-time.tool.spec.ts`
- 验证：`tests/tools/request-handoff.tool.spec.ts`
- 验证：`tests/agent/guardrail/output/output-findings.spec.ts`
- 落点：`src/agent/generator/context/sections/semantic/memory.section.ts#BOOKING_CONTEXT_SHARED_RULES`
- 验证：`tests/agent/generator/context/sections/memory.section.spec.ts`

## IB-10 报名截止与可约窗口

按完整日期时间判断报名截止和可约时段；不把完成时限、报名截止、工单时间或到达窗口混为一谈。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/tools/booking/bookable-slot.util.ts#buildBookableSlots`
- 落点：`src/tools/booking/booking-guards.util.ts#runBookingScheduleAndNameGuards`
- 验证：`tests/tools/booking/bookable-slot.util.spec.ts`
- 验证：`tests/tools/booking/booking-guards.util.spec.ts`
- 落点：`src/tools/duliday-interview-precheck.tool.ts#buildInterviewPrecheckTool`
- 落点：`src/tools/duliday-interview-booking.tool.ts#buildInterviewBookingTool`
- 落点：`src/tools/booking/interview-window.util.ts#findSameDayCutoffViolation`
- 落点：`src/agent/guardrail/output/topics/interview/interview-slot-availability.local.ts#rule`
- 落点：`src/agent/guardrail/output/topics/interview/interview-slot-availability.local.ts#detectInterviewSlotAvailabilityMismatch`
- 验证：`tests/tools/tool/duliday-interview-precheck.tool.spec.ts`
- 验证：`tests/tools/tool/duliday-interview-booking.tool.spec.ts`
- 验证：`tests/tools/booking/interview-window.util.spec.ts`
- 验证：`tests/agent/guardrail/output/topics/interview/interview-slot-availability.local.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#interview_date_precheck_first`
- 验证：`tests/agent/generator/context/context.service.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#interview_time_only_precheck_first`
- 落点：`src/agent/generator/context/sections/semantic/memory.section.ts#BOOKING_CONTEXT_SHARED_RULES`
- 验证：`tests/agent/generator/context/sections/memory.section.spec.ts`

## IB-11 多人报名逐人确认与提交

下一人先以其手机号预检取得官方核对信息，再单独确认与提交；第一人的成功工单不证明第二人已报名。出站核对以回复所指的报名人为准，逐人对照成功凭据。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/tools/duliday-interview-precheck.tool.ts#buildInterviewPrecheckTool`
- 落点：`src/tools/duliday-interview-booking.tool.ts#buildInterviewBookingTool`
- 落点：`src/agent/guardrail/output/topics/booking/booking-without-work-order.jev.ts#rule`
- 落点：`src/agent/guardrail/output/fallback/work-orders.ts#noWorkOrder`
- 验证：`tests/tools/tool/duliday-interview-precheck.tool.spec.ts`
- 验证：`tests/tools/tool/duliday-interview-booking.tool.spec.ts`
- 验证：`tests/agent/guardrail/output/jev/evaluator.service.spec.ts`

## IB-12 取消与工单归属

取消或改约须校验本人、岗位和工单归属，只有动作成功才确认已完成；换店不自动代表旧单已取消。

读取预约指针失败时，可以凭已核实归属的本人快照继续取消。缺少本人凭据则交人工核实。同号的同行人工单不能由旧指针改判。自助改约或取消失败的卡片只携带所操作工单的岗位，岗位未知时留空。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/tools/duliday-modify-interview-time.tool.ts#buildModifyInterviewTimeTool`
- 落点：`src/tools/duliday-cancel-work-order.tool.ts#buildCancelWorkOrderTool`
- 落点：`src/agent/guardrail/output/topics/booking/cancel-without-submission.jev.ts#rule`
- 落点：`src/agent/guardrail/output/topics/booking/failed-cancel-or-reschedule.jev.ts#rule`
- 落点：`src/agent/guardrail/output/fallback/work-orders.ts#failedCancellation`
- 验证：`tests/tools/duliday-modify-interview-time.tool.spec.ts`
- 验证：`tests/tools/duliday-cancel-work-order.tool.spec.ts`
- 验证：`tests/agent/guardrail/output/jev/evaluator.service.spec.ts`
- 落点：`src/agent/guardrail/tool/tool-guardrail.catalog.ts#TOOL_GATE.CANCEL_WORK_ORDER_OWNERSHIP`
- 验证：`tests/agent/guardrail/catalog.spec.ts`
- 落点：`src/agent/guardrail/tool/tool-guardrail.catalog.ts#TOOL_GATE.MODIFY_WORK_ORDER_OWNERSHIP`
- 落点：`src/agent/generator/context/sections/semantic/memory.section.ts#BOOKING_CONTEXT_SHARED_RULES`
- 验证：`tests/agent/generator/context/sections/memory.section.spec.ts`

## IB-13 复聊提醒与回访

2026-12-01 WP7（`83awm4fl`、`9glgjegv`）：报名后本人或真人经理明确完成本工单的 AI 面试时停止提醒，运营可在复聊详情查看该原因。群收口和礼貌道别仍可按工单提醒。

复聊使用独立链路：按实际工单、真人来源和候选人诉求判断是否提醒或停止。仅到店面试适用聊天约定时间不一致闸；AI完成截止不当成改约时间。

复聊上下文只在首面明确需要到店时提供面试地址。AI、电话、视频、线上或方式未知时，省略岗位上的地址。

报名前复聊的带外工单停发仅依据本人名下工单。同手机号下明确不同名的同行人工单不能让本人停发；姓名缺失时保留未知，沿用既有降级与 booked 终态保护，不改变各读者时间窗口。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/reengagement/reengagement.agent.ts#buildSystemPrompt`
- 落点：`src/agent/reengagement/booking-context.ts#resolveReengagementBookingContext`
- 验证：`tests/agent/reengagement/booking-context.spec.ts`
- 落点：`src/agent/reengagement/scenario-registry.ts#generationPolicy`
- 落点：`src/biz/candidate-progress/services/candidate-progress.service.ts#read`
- 落点：`src/tools/booking/booking-snapshot.util.ts#isWorkOrderOwnedByCandidate`
- 落点：`src/agent/reengagement/follow-up.processor.ts#process`
- 验证：`tests/agent/reengagement/reengagement.agent.spec.ts`
- 验证：`tests/web/reengagement-decision-reason-labels.spec.ts`
- 验证：`tests/agent/reengagement/scenario-registry.spec.ts`
- 验证：`tests/biz/candidate-progress/candidate-progress.service.spec.ts`
- 验证：`tests/agent/reengagement/follow-up.processor.spec.ts`

## 验证边界

`manual-loader.spec.ts` 验证拆分前后模型可见文案等价、加载完整和失败行为；其他链接是已有局部契约测试，不能据此宣称整条业务已通过真实 Agent 回归。最近实际执行结果见 PR 验证记录。

## 未决与冲突

- 换店是否自动取消旧单属于新业务行为；当前按取消工具契约执行，不由重构推导为自动取消。

## 变更记录

- 2026-12-04，预约回执、改约、取消、线上面试地点及名额承诺的出站语义判定使用 Jev。各项的样本、判定依据及处置见[逐项登记](../architecture/semantic-decision-taxonomy.md#出站守卫逐场景替换结论)。
- 2026-12-09，Jev 故障时本地核对名额承诺、面试地点、未经确认的改约、本人缺单、失败的取消或改约和报名回执。工单归属、候选人报名意愿及已核实的到场窗口继续限制适用范围。[本地检查](../../src/agent/guardrail/output/fallback/index.ts) · [故障回归](../../tests/agent/guardrail/output/jev/evaluator.service.spec.ts)

- 2026-12-01 WP7 在 IB-06、IB-13 区分首轮与后续面试，按本工单的真实完成证据停发提醒。

- 2026-11-12：六阶段改造对账的虚构数据复现显示，同手机号下同行人工单会让本人报名前复聊误停。fresh / cached 进度读取复用现有姓名归属校验，并补齐已有会话手机号时的档案姓名读取；只修复身份边界，保留七套窗口。生产影响仍须按停发当时的证据核定，不以复现结果冒充影响人数或已部署结论。

- 2026-11-06：线上脱敏样本 `2afde530616f036f` 在姓名引用被退回、纠参未执行时宣称面试已约。修正步骤末尾和修复上下文的回执投影；预检预算允许 query→validate→纠参三步，同一原始输入跨重试仍共享预算。不扩大自然语言正则拦截，不将规则说明或单元测试当作已部署验证。

- 2026-11-05：预检回放在 18:00 列出了当天 16:30 已结束的面试。结构化时段、候选人选项和预约入口共同排除已结束的场次，保留仍开放的场次及只标日期的人工确认路径。

- 2026-11-04：根据用户对 audit 459023 的修正区分公开要求与普通收集问题；模板保留真实回答出口，要求与选项分别呈现。

- 2026-10-23：首次按主题建立口径、执行落点与验证关联；机械拆分手册，保持文案与顺序；不新增业务裁定。
