# 地理与城市（GEO）

仓库业务口径与行为索引；运行时文字在对应源文件。首次归档以本分支基线为准，未把源码存在或单测通过当作新业务裁定、真实 Agent 验证或上线证明。

## GEO-01 位置召回与城市消歧

位置分享直接使用经纬度；文字地点先解析位置，已确认城市必须带入。通用地名按工具的歧义结果澄清，不重复问已确认的城市。连发消息中同一地点的确认只问一次。候选人在确认发出前的重复描述不能当作肯定答复，有新地址或新条件时继续处理。
全国单城命中仍需核实三个汉字以内的非规范短地名。只在输入与返回的城市或全国唯一区县匹配时按行政区处理。来源为 2026-12-01 WP4，BadCase `zyx5vp51`。
已核验的城市锚点与本次短地名匹配时可直接定位。全国区县简称共用同一词干，浦东、沈北可识别，滨海需确认。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/geo.md#GEO-01`
- 落点：`src/tools/geocode.tool.ts#buildGeocodeTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/tool/geocode.tool.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#distance_number_grounding`
- 验证：`tests/agent/generator/context/context.service.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#location_reference_needs_grounding`

## GEO-02 工作地址与面试地址

明确具体岗位后发送对应定位。进行中的线下面试默认使用面试地址；线上或形式未知不发送面试定位，工作门店地址不能替代面试地址。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/geo.md#GEO-02`
- 落点：`src/tools/send-store-location.tool.ts#buildSendStoreLocationTool`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/tool/send-store-location.tool.spec.ts`
- 落点：`src/agent/generator/context/sections/procedural/final-check.section.ts#store_location_send_consistency`
- 验证：`tests/agent/generator/context/context.service.spec.ts`

## GEO-03 城市改变先核实

候选人坚持另一个城市时停止旧城市流程，确认实际位置后重新查岗，不能当作笔误继续收资。
全国搜索与已知城市、备注中明确省市冲突时，先求证。一次搜索不能将转写成异地的地名写为新城市。来源为 2026-12-01 WP4，BadCase `dutl5apx`、`zyx5vp51`。
候选人亲口给出的带城市地址优先于旧会话和联系人备注。省级备注只核对所在省。
候选人与真人经理或助手已明确同一家门店时按该店继续推进，仅在换店、查附近岗位或位置与当前门店冲突时再核实位置。来源为 2026-12-01 WP2（`qf5lz36d`）。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；2026-12-01 WP2（`qf5lz36d`）；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/agent/generator/context/sections/procedural/rules/geo.md#GEO-03`
- 落点：`src/tools/geocode.tool.ts#buildGeocodeTool`
- 落点：`src/tools/geocode/address-provenance.util.ts#evaluateGeocodeAddressProvenance`
- 验证：`tests/agent/generator/context/manual-loader.spec.ts`
- 验证：`tests/tools/tool/geocode.tool.spec.ts`
- 验证：`tests/tools/geocode/address-provenance.util.spec.ts`

## GEO-04 城市来源与定位可信度

候选人明确位置与工具解析证据可用于查岗和邀群；昵称/备注城市只用于求证，冲突位置先澄清；机制实现保留在地理解析域。
仅出现在品牌专名内的城市不能作为位置证据。只有弱来源时首轮中性询问区域。来源为 2026-12-01 WP4，BadCase `eswsfqxn`。

本轮本人预约的门店城市按预约来源供邀群核对。代报与未核验的同号工单只供人工核实，候选人的定位确权仍由地理账本维护。

地理编码的城市入参和邀群共用城市出处门。仅凭本人预约门店限定地理查询时，查岗可用返回的坐标，门店城市仍只保存在预约记录里。定位分享后连续查询同城及异城地点，城市账本保留定位分享的原始证据。全国搜索唯一命中可供查岗，后续本人同城定位可以提升会话城市的置信度。

邀群遇到未核实的城市时，按本批次每张图片的消息 ID 检查保存状态。已有描述的图片沿用原记录，只对缺描述的地图提示补录。

- 状态：现行基线
- 来源：`docs/prompt-rule-ledger.md`；下列当前实现及其原始裁定/BadCase 注释（未补造裁定人或日期）。
- 落点：`src/tools/geocode.tool.ts#buildGeocodeTool`
- 落点：`src/tools/invite/invite-city-gate.ts#buildCityGateInput`
- 落点：`src/resolution/geo/city-adjudicator.ts#adjudicateCityClaims`
- 验证：`tests/tools/invite/group-invite-pipeline.spec.ts`
- 验证：`tests/memory/short-term/session-state.service.spec.ts`
- 落点：`src/tools/invite/post-booking-group-invite.ts#runPostBookingGroupInvite`
- 验证：`tests/tools/tool/geocode.tool.spec.ts`
- 验证：`tests/tools/invite/invite-city-gate.spec.ts`
- 验证：`tests/tools/tool/invite-to-group.tool.spec.ts`
- 验证：`tests/tools/invite/post-booking-group-invite.spec.ts`
- 落点：`src/resolution/geo/geo-text-scan.ts#scanGeoSignalsFromText`
- 验证：`tests/resolution/geo/geo-text-scan.spec.ts`
- 落点：`src/agent/guardrail/tool/tool-guardrail.catalog.ts#TOOL_GATE.INVITE_CITY_PROVENANCE`
- 验证：`tests/agent/guardrail/catalog.spec.ts`

## 验证边界

`manual-loader.spec.ts` 验证拆分前后模型可见文案等价、加载完整和失败行为；其他链接是已有局部契约测试，不能据此宣称整条业务已通过真实 Agent 回归。最近实际执行结果见 PR 验证记录。

## 未决与冲突

- 地名、城市来源与字段信任等级由地理解析域维护；本主题不新增词表或把昵称城市升级为已确认位置。

## 变更记录

- 2026-12-02：同步 WP2 已明确门店继续推进与跨城确认边界到 GEO-03。

- 2026-12-01 WP4 补充短地名、全国定位冲突及品牌内置地名的处理，关联 GEO-01、GEO-03、GEO-04。

- 2026-10-23：首次按主题建立口径、执行落点与验证关联；机械拆分手册，保持文案与顺序；不新增业务裁定。
