# 班次与出勤（SH）

仓库业务口径与行为索引；运行时文字在对应源文件。首次归档以本分支基线为准，未把源码存在或单测通过当作新业务裁定、真实 Agent 验证或上线证明。

## SH-01 排班类型与周频分别判断

固定、组合、灵活排班按本轮岗位数据解释；完整班次、每天工时与每周出勤分别核对，不把时间跨度当工作时长或把组合档位相加。

若固定班次明确分日轮换，或工时备注明确要求服从门店轮班，推荐与岗位卡都须按门店指派核对。品牌和营业窗口不足以判断门店是否轮班。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/sh.md#SH-01`
- 落点：`src/resolution/schedule/matcher.ts`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/resolution/schedule/matcher.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#combo_schedule_two_dimensions`
- 验证：`tests/agent/generator/context/context.service.spec.ts`

## SH-02 不改写班次

同轮回复须与工作时间字段一致；候选人提出新的时间窗时重新核对，不自行截短班次、承诺未列出的时段或把推断和工具结果并列。

只能上单一时段的候选人须能覆盖全部必需班次。可自选的完整班次保留窗口内匹配能力。举例说明可排时段时，也须在本岗排班区间内排满最低班长。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/sh.md#SH-02`
- 落点：`src/resolution/schedule/matcher.ts`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/resolution/schedule/matcher.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#time_unsuitable_clarify_first`
- 验证：`tests/agent/generator/context/context.service.spec.ts`

## SH-03 出勤冲突须解释

班次或周出勤约束导致无匹配时说明实际冲突，按约束重查后决定后续。收资前确认每周出勤要求，固定轮休不等于任意少上班。

岗位卡按原周期说明周、月最低出勤，按天数比较候选人上限。做几休几按轮换周期计算，按小时的要求不换算成天数；缺少周频时告知门店尚未明确。周末可出勤或想找周末岗位只记录意向，明确声明排他条件才按只能周末过滤。

2026-11-04 用户裁定：公开工期/班次字段只有真实拒绝项或数值门槛才属于筛选要求；必填、选项数量和字段标题不能单独证明硬门槛。模板先告知已配置的公开要求，仍保留所有真实回答选项。仅选择某个门店班次不等于排他性可工作时间，周末可在岗不等于只能周末。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/sh.md#SH-03`
- 来源：2026-12-01 WP3（74i5azf9、p43zzrtc、deg0nja5、rsq4e7rt、recvw6MBWFZAtS）及同日架构验收第四节。
- 落点：`src/tools/job-list/schedule-semantic.util.ts#resolveEffectiveWeeklyWorkDays`
- 验证：`tests/tools/job-list/search.util.spec.ts`
- 验证：`tests/resolution/turn-hints/producers/rule-track-preferences.spec.ts`
- 落点：`src/tools/duliday-job-list.tool.ts#buildJobListTool`
- 落点：`src/resolution/collection/disclosure-policy.ts#isPublicWorkConditionField`
- 落点：`src/tools/collection/collection-template.renderer.ts#renderCollectionTemplate`
- 落点：`src/tools/collection/verified-work-answers.ts#collectVerifiedWorkAnswers`
- 落点：`src/tools/duliday-interview-precheck.tool.ts#buildInterviewPrecheckTool`
- 验证：`tests/tools/collection/collection-template.renderer.spec.ts`
- 验证：`tests/tools/tool/duliday-interview-precheck.tool.spec.ts`
- 落点：`src/resolution/schedule/matcher.ts`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/job-list/candidate-card.util.spec.ts`
- 验证：`tests/resolution/schedule/matcher.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#schedule_constraint_precheck_first`
- 验证：`tests/agent/generator/context/context.service.spec.ts`

## SH-04 最短工期与阶段工期

只在候选人明确做不满最短工期时拒绝当前岗位；不主动盘问月数，不把试做或尚不确定当作拒绝依据，阶段岗位按起止时段判断。

首次推荐保留岗位卡已有的最短工期；没有配置时不自行补要求。报名标签明确筛退工期选项时如实保留答案，公开工期拒因可说明契约要求；不把“做到年后”外推成日历月数。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/sh.md#SH-04`
- 落点：`src/resolution/schedule/matcher.ts`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/resolution/schedule/matcher.spec.ts`
- 落点：`src/resolution/collection/disclosure-policy.ts#disclosureLevelOf`
- 落点：`src/tools/collection/collection-template.renderer.ts#renderCollectionTemplate`
- 验证：`tests/tools/collection/collection-template.renderer.spec.ts`
- 验证：`tests/tools/tool/duliday-interview-precheck.tool.spec.ts`

## SH-05 负向条件持续生效

候选人明确拒绝的职责、班次和距离须跨轮承接；当前岗位存在冲突时在继续收资前说明并取得知情确认，不隐瞒绕过。

轮末只提取本轮偏好增量：未变化字段填 null，回显已保存条件或合并后等价的班次 patch 不构成更新，不因缺少新证据触发丢弃告警或工具兜底。真实新增、修改和撤销仍须通过字段证据及班次原话核验；拒绝增量不能直接清空旧条件。

查岗可引用本轮 precheck 读取或验证过的本人公开工期/班次答案，无须重新拼接原话。引用只证明出处，字段语义与排他性由 Agent 结合问题理解；不自动把选中班次投影为个人限制。表单修正/清空后旧引用失效，代报他人及档案预填不提供本人出处。跨轮先 query 已有表单即可复用，不重问候选人；引用失败不得丢弃仍有效的条件绕过核验。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/sh.md#SH-05`
- 落点：`src/tools/duliday-job-list.tool.ts#buildJobListTool`
- 落点：`src/resolution/schedule/matcher.ts`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/job-list/candidate-card.util.spec.ts`
- 验证：`tests/resolution/schedule/matcher.spec.ts`
- 落点：`src/agent/guardrail/tool/tool-guardrail.catalog.ts#TOOL_GATE.JOB_LIST_SCHEDULE_CONSTRAINT_PROVENANCE`
- 落点：`src/tools/job-list/schedule-evidence.ts#verifyScheduleCitation`
- 落点：`src/tools/collection/verified-work-answers.ts#collectVerifiedWorkAnswers`
- 落点：`src/tools/duliday-interview-precheck.tool.ts#buildInterviewPrecheckTool`
- 落点：`src/resolution/schedule/types.ts#SCHEDULE_CONSTRAINT_GUIDANCE`
- 验证：`tests/tools/collection/verified-work-answers.spec.ts`
- 验证：`tests/tools/tool/duliday-job-list.tool.spec.ts`
- 验证：`tests/agent/guardrail/catalog.spec.ts`
- 落点：`src/memory/short-term/extraction.prompt.ts#SESSION_EXTRACTION_SYSTEM_PROMPT`
- 落点：`src/memory/short-term/extraction-evidence.ts#admitPreferenceEvidence`
- 验证：`tests/memory/fact-evidence.spec.ts`
- 验证：`tests/memory/short-term/session-state.service.spec.ts`
- 验证：`tests/memory/short-term/extraction.prompt.spec.ts`

## 验证边界

`manual-loader.spec.ts` 验证拆分前后模型可见文案等价、加载完整和失败行为；其他链接是已有局部契约测试，不能据此宣称整条业务已通过真实 Agent 回归。最近实际执行结果见 PR 验证记录。

## 未决与冲突

- 排班机制以现有 shift-matching 架构与测试为依据；岗位原始数据是否连上/轮班缺失时，继续使用当前缺字段处理，不推断补齐。
- 岗位 529230 的展示最短工期与标签筛选范围不一致，交独立数据核对会话与运营确认，本次不改海绵数据。

## 变更记录

- 2026-12-02：核对周末可出勤与周末双休、月出勤约数、零休息天和明确轮班备注。查岗回执在周末证据不足时指出需去掉的条件。

- 2026-12-01：WP3 统一周、月出勤换算与卡片展示，按门店轮班约束匹配，排他周末条件单独核验候选人证据。

- 2026-11-04：按用户反馈修复确认/合同咨询回合重复输出旧偏好的问题；统一增量填 null 口径，先识别等价旧条件，再校验真实更新的证据。班次告警列出同轮所有被拒字段、原因和长度，不再宣称其他字段已保存。证据准入与招聘口径保持。

- 2026-11-04：按用户修正及 audit 459023（trace `batch_6aea9566ce406a6aee2ccfb0_1793759532338`）区分公开要求与普通选择题，保留真实不合格回答；查岗复用已核验表单证据，补工期/班次边界回归。投诉回应按用户意见保持现状。

- 2026-10-23：首次按主题建立口径、执行落点与验证关联；机械拆分手册，保持文案与顺序；不新增业务裁定。
