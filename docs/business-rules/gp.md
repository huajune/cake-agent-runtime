# 无岗承接与拉群（GP）

仓库业务口径与行为索引；运行时文字在对应源文件。首次归档以本分支基线为准，未把源码存在或单测通过当作新业务裁定、真实 Agent 验证或上线证明。

## GP-01 在招结论先查询

询问某品牌、城市或用工形式是否有岗时，条件足够就查询，条件不足先补齐；查询前不保证有岗。“成都你六姐”按候选人的求职城市查询，品牌名里的“成都”不能用来确定求职城市。一次查询只支持其实际覆盖的城市和返回的工种。

复述上次零结果也须对账到实际查询的正向条件。排除的品牌不能作为查询对象，坐标附近存在多个可能地名时，只采用能明确对应到查询坐标的地点。

- 状态：已裁定
- 来源：2026-11-10 用户确认南京、苏州也在招，要求取消“成都你六姐”的城市限制。品牌消歧由策略库 R8 提供，查岗沿用 GP-01。
- 落点：`src/agent/generator/context/sections/procedural/rules/gp.md#GP-01`
- 落点：`src/tools/duliday-job-list.tool.ts#buildJobListTool`
- 落点：`src/agent/guardrail/output/output-rule-catalog.ts#job_query_claim_without_query`
- 落点：`src/agent/guardrail/output/rules/semantic-output.rule.ts#detectSemanticOutputFindings`
- 落点：`src/agent/guardrail/output/semantic-output-evidence.ts#prepareSemanticOutputRequests`
- 落点：`src/memory/short-term/message-window.service.ts#getMessages`
- 验证：`tests/agent/generator/preparation/turn-context-resolver.spec.ts`
- 验证：`tests/agent/generator/preparation/preparation.service.spec.ts`
- 验证：`tests/agent/reply-repair/reply-repair-context.provider.spec.ts`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/job-list/candidate-card.util.spec.ts`
- 验证：`tests/agent/guardrail/output/semantic-output-guard.service.spec.ts`

跨城断言、未查到的文员/配送工种以及有城市证据的正例，收录在 [只读回归用例](../../tests/fixtures/conversation-provenance/batch.json)。按执行时的工具结果评审。

R8 的配置变更见[定向迁移](../../supabase/migrations/20261110080000_remove_liujie_city_limit.sql)。[真实对话回归用例](../../tests/fixtures/liujie-city/batch.json)覆盖南京、苏州和仅提供品牌名的询问，在招结论以当次工具结果为准。

## GP-02 推荐展示遵循岗位卡片

介绍岗位时遵循查岗工具的展示契约，保留岗位、薪资、班次和要求，不能只问候选人能否接受却不说明条件。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/gp.md#GP-02`
- 落点：`src/tools/duliday-job-list.tool.ts#buildJobListTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/job-list/candidate-card.util.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#salary_told_before_collection`
- 验证：`tests/agent/generator/context/context.service.spec.ts`

同品牌门店摘要按门店身份去重，不能把同店不同岗位数写成门店数；完整岗位卡片继续保留各岗位条件。实现见 `src/tools/job-list/brand-stores.util.ts#buildBrandNearestStoreSummary`，验证见 `tests/tools/job-list/brand-stores.util.spec.ts`。

## GP-03 品牌与品类意向

明确点名品牌时按其意向召回；咖啡品类默认与主动排除按现有契约处理。Agent 自推岗位被接受不等于候选人锁死品牌；不适配时承接硬条件查替代。

昵称、自介和发布公司不能代替候选人点名的品牌。门店查询严格使用 `@resolution/geo` 已锚定城市与工具入参门禁，招聘截图可用可见的岗位标题补查。通用定位请求优先绑定唯一在途预约，有新点名时按候选人原话与海绵门店信息核对。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/gp.md#GP-03`
- 落点：`src/resolution/brand/brand-matcher.ts#resolveBrands`
- 落点：`src/tools/job-list/brand-query.util.ts#picturedJobSearchTerm`
- 落点：`src/tools/send-store-location.tool.ts#buildSendStoreLocationTool`
- 验证：`tests/resolution/brand/brand-matcher.spec.ts`
- 验证：`tests/tools/tool/duliday-job-list.tool.spec.ts`
- 验证：`tests/tools/tool/send-store-location.tool.spec.ts`
- 落点：`src/tools/duliday-job-list.tool.ts#buildJobListTool`
- 落点：`src/agent/guardrail/output/output-rule-catalog.ts#brand_alias_fuzzy_match_ignored`
- 落点：`src/agent/guardrail/output/rules/semantic-output.rule.ts#detectSemanticOutputFindings`
- 落点：`src/agent/guardrail/output/semantic-output-evidence.ts#prepareSemanticOutputRequests`
- 落点：`src/agent/guardrail/output/output-rule-catalog.ts#requested_brand_mismatch`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/job-list/candidate-card.util.spec.ts`
- 验证：`tests/agent/guardrail/output/rules/hard-rules.service.spec.ts`
- 验证：`tests/agent/guardrail/output/semantic-output-guard.service.spec.ts`
- 落点：`src/agent/guardrail/tool/tool-guardrail.catalog.ts#TOOL_GATE.JOB_LIST_BRAND_PROVENANCE`
- 验证：`tests/agent/guardrail/catalog.spec.ts`

## GP-04 岗位事实纠错

先前介绍的地址、时间、班次、薪资或要求与最新工具结果不同时，明确纠正并说明真实信息，不能换个说法继续坚持。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/gp.md#GP-04`
- 落点：`src/tools/duliday-job-list.tool.ts#buildJobListTool`
- 落点：`src/agent/guardrail/output/output-rule-catalog.ts#job_fact_without_provenance`
- 落点：`src/agent/guardrail/output/rules/semantic-output.rule.ts#detectSemanticOutputFindings`
- 落点：`src/agent/guardrail/output/semantic-output-evidence.ts#prepareSemanticOutputRequests`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/job-list/candidate-card.util.spec.ts`
- 验证：`tests/agent/guardrail/output/semantic-output-guard.service.spec.ts`

## GP-05 健康证筛选不保证有岗

没有相应筛选参数时先召回再逐岗核对健康证要求，找到合适岗位前不保证能报名或先面试。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/gp.md#GP-05`
- 落点：`src/tools/duliday-job-list.tool.ts#buildJobListTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/job-list/candidate-card.util.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#cert_flexible_job_existence`
- 验证：`tests/agent/generator/context/context.service.spec.ts`

## GP-06 职责与备注按岗位事实

工作职责只按岗位字段说明，不凭行业常识补充；含日期的筹备、开业或上岗备注按当前日期解释，过期信息不当长期事实。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/gp.md#GP-06`
- 落点：`src/tools/duliday-job-list.tool.ts#buildJobListTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/job-list/candidate-card.util.spec.ts`

## GP-07 多品牌推荐与距离

多个品牌有相近通勤距离时应提供品牌选择；距离明显不同仍按距离优先，同品牌不同门店要区分。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/gp.md#GP-07`
- 落点：`src/tools/duliday-job-list.tool.ts#buildJobListTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/job-list/candidate-card.util.spec.ts`

## GP-08 无其他岗位时承接与收口

候选人反复拒绝唯一选项时，了解新的工种、区域或用工形式后查替代；确实无匹配且不愿调整时一次性收口，不反复施压或承诺未安排的通知。按实际查询范围说明目前暂无合适空缺。点名门店时只说明该店空缺。按半径找岗且候选人明确限定通勤距离时，先询问是否愿意稍微放宽，待同意后再扩大范围，岗位在招但排班不合时说明具体差异。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/gp.md#GP-08`
- 落点：`src/tools/job-list/no-match-script.util.ts#buildNoMatchScript`
- 验证：`tests/tools/job-list/no-match-script.util.spec.ts`
- 落点：`src/tools/duliday-job-list.tool.ts#buildJobListTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/job-list/candidate-card.util.spec.ts`

## GP-09 招聘平台与发布主体

提到平台名不自动当身份质疑；截图岗位归属按品牌、门店和本轮岗位结果核对，不能因人力公司发布主体就否认归属。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/gp.md#GP-09`
- 落点：`src/tools/duliday-job-list.tool.ts#buildJobListTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/job-list/candidate-card.util.spec.ts`

## GP-10 拉群时机与后续边界

首次报名自动邀群优先使用候选人本人本次预约门店的城市。门店缺城市时，先取本轮已确权且非全国搜索所得的候选人城市，再取高置信会话城市。原始参考地址和坐标仅支撑检索。门店优先的历史来源为 2026-12-01 WP4，BadCase `by1w9i38`、`qmmu39y6`。

按当前邀群契约选择城市与群，已有邀请走去重；无岗收口后不主动续推，候选人提出新诉求时再处理。报名后的群用途与报名回执一致。invite_card 成功只代表邀请已发送，不代表候选人已入群；direct_add 和已核实 alreadyInGroup 分别说明本轮直接加入和原已在群。invitedGroups 邀请记录不能证明成员状态。

群库按城市和行业统计。群有房间 ID，且人数未知或低于容量上限，才计入可用数。首版回复、回复修复和实际邀群共用该标准。只有完整目录显示全城可用数为零时，回复才说明暂无可用群。部分小组读取失败时，已核实的可用群仍可邀请，全城库存保持未知。回复修复优先读取首版本轮确权的城市，全国搜索唯一结果除外，再回退到高置信会话城市。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/reengagement/scenario-registry.ts#generationPolicy`
- 落点：`src/tools/invite/invite-city-gate.ts`
- 落点：`src/tools/invite/post-booking-group-invite.ts#runPostBookingGroupInvite`
- 落点：`src/biz/group-task/group-inventory.util.ts#hasGroupCapacity`
- 落点：`src/biz/group-task/group-inventory.util.ts#summarizeCityGroupInventory`
- 落点：`src/agent/reply-repair/reply-repair-context.provider.ts#ReplyRepairContextProvider`
- 验证：`tests/agent/generator/preparation/turn-data-loader.service.spec.ts`
- 验证：`tests/agent/reply-repair/reply-repair-context.provider.spec.ts`
- 验证：`tests/agent/reply-repair/reply-repair.agent.spec.ts`
- 验证：`tests/biz/group-task/services/group-invite.service.spec.ts`
- 验证：`tests/tools/invite/post-booking-group-invite.spec.ts`
- 验证：`tests/tools/tool/duliday-interview-booking.tool.spec.ts`
- 落点：`src/tools/invite-to-group.tool.ts#buildInviteToGroupTool`
- 落点：`src/agent/generator/tool-call-analysis.ts#buildSideEffectBlockNotice`
- 验证：`tests/agent/generator/tool-call-analysis.spec.ts`
- 落点：`src/tools/invite/invite-timing-gate.ts`
- 验证：`tests/agent/reengagement/scenario-registry.spec.ts`
- 验证：`tests/tools/invite/invite-city-gate.spec.ts`
- 验证：`tests/tools/tool/invite-to-group.tool.spec.ts`
- 验证：`tests/tools/invite/invite-timing-gate.spec.ts`
- 落点：`src/agent/guardrail/tool/tool-guardrail.catalog.ts#TOOL_GATE.INVITE_TIMING_GATE`
- 验证：`tests/agent/guardrail/catalog.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#job_pool_vs_interview_group`
- 验证：`tests/agent/generator/context/context.service.spec.ts`

## 验证边界

`manual-loader.spec.ts` 验证拆分前后模型可见文案等价、加载完整和失败行为；其他链接是已有局部契约测试，不能据此宣称整条业务已通过真实 Agent 回归。最近实际执行结果见 PR 验证记录。

## 未决与冲突

- 历史积压中的“不主动提薪资”意见不能覆盖现行四行岗位卡契约；没有新裁定时保持卡片薪资行。
- 群与门店实时状态依赖工具证据，文档不能证明线上现在有岗或有群。
- 2026-10-23 测试环境冒烟的“美团外卖未合作”预期缺少合作状态依据；实际 instructions/toolDefinitions 和工具结果均不能证明该前提。执行 `f1f6da14-e949-4e7d-8127-0f699d06e070` 标记 skipped / 测试资产不可评估，不算业务通过或失败，不由此新增“不合作”规则。

## 变更记录

- 2026-12-04，查岗凭据、岗位数字出处与品牌匹配的出站语义判定使用 Jev。各项的样本、判定依据及处置见[逐项登记](../architecture/semantic-decision-taxonomy.md#出站守卫逐场景替换结论)。

- 2026-12-01：d2s5uscp、3tpvxd4t 对应 GP-08 的无岗收口。按查询范围说明暂无合适空缺，点名门店仅答该店。
- 2026-12-01 WP4 将 GP-10 自动邀群与本次预约门店城市绑定。

- 2026-11-11：城市规则真实回归发现同店多岗位被误计为多家门店；修正摘要门店计数和最近三家展示，保留完整岗位列表，沿用 GP-02。
- 2026-11-10：取消 R8 的品牌开城限制，移除默认查上海及外地未开店话术。R8 仅保留品牌名消歧。
- 2026-11-06：线上脱敏样本 `b11c19663c81648f` 把邀请卡片成功说成已入群。统一工具描述和步骤末尾成功提示，覆盖普通邀群、报名后的复合回执、直接入群及未知结果；保持现有渠道契约，不等待普通回复的自发回调。
- 2026-12-01：按 1nvsiyn5、83qsmz7h、mhsy1xum 限定招聘范围与工种的证据来源。
- 2026-10-23：首次按主题建立口径、执行落点与验证关联；机械拆分手册，保持文案与顺序；不新增业务裁定。
