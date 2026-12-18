# 语义判定与 Jev

**实现基线** 2026-12-04 · [评测数据与复验](#评测数据与复验)

当业务需要把一段自然语言独立判为有限个结果时，首选 TypeSafe Jev。调用方把业务口径写成可独立回答的问题，Jev 一次返回各题分数，代码按已验证的阈值作出决定。入站风险是第一个接入点，候选人发来消息后，系统可以在主 Agent 生成回复前决定是否转人工。

## 1. 按需要的结果选择实现

| 调用方需要的结果                     | 实现                                                       | 当前例子                           |
| ------------------------------------ | ---------------------------------------------------------- | ---------------------------------- |
| 有限标签或是非判断，结果直接影响分流 | Jev 对明确判据打分，业务代码负责选标签和处置               | 五类入站风险转人工、22 项出站草稿判定       |
| 事实值及其原文依据，供其他回合复用   | `extract_facts` 同时给出结构化结果与逐字引文，由验证层采信 | 品牌意向、用工形式意向             |
| 结合多轮交流决定下一步或生成回复     | 主 Agent 结合历史、候选人档案和当轮工具结果                | 继续推荐、收口、提议拉群           |
| 可复算的事实、结构或动作结果         | 用解析器、目录或工具回执核对                               | 引文归属、品牌标准名、预约是否成功 |
| 从开放数据集中找到匹配对象           | 检索候选项，再按业务条件筛选                               | 岗位查询                           |

## 2. 独立语义判定用 Jev

每道题要能由提供的输入回答，并写清什么算命中、什么算排除。多个标签可能同时成立时，分开提问，由消费结果的代码确定阈值、优先级和下一步动作。接入新的判定点时，用该场景的正例、反例和边界样本验证误判、漏判与耗时。模型版本、输入或判据改变后，重跑对应评测。入站的阈值与延迟预算只适用于这组问题。

### 入站风险如何判定

- **输入**取本轮候选人自己写的内容。剥离引用、遮盖联系人昵称和手机号后，将本轮有效文本完整发给 Jev，一次请求同答六道题。[转人工判据](../../src/agent/guardrail/input/handoff/risks.ts) · [注入观测题](../../src/agent/guardrail/input/prompt-injection/rules.ts)
- **转人工**覆盖辱骂、投诉、面试结果追问、主动要求人工、残障披露。五项中取达到阈值的最高分，同分按风险目录顺序。五项都低于阈值就放行。第六题记录提示注入分数，仅用于观测。[判定实现](../../src/agent/guardrail/input/handoff/jev-screen.service.ts)
- **运行参数**在代码中直接设为 `enforce`、`jev-1.14.0`、阈值 `0.7`、超时 `1500 ms`。默认直连凭据来自 `TYPESAFE_API_KEY`。生产设置 `TYPESAFE_PROVIDER=ohmygpt`，使用专用 `OHMYGPT_JEV_API_KEY` 向 `cn2us02.opapi.win/v1/systemone` 请求 `typesafe/jev-latest`，入站与出站都校验响应的固定版本。缺少凭据、请求超时、限流或返回无效时，本轮进入 Agent loop。[运行配置](../../src/agent/guardrail/input/handoff/config.ts)
- **处置与观测**由入站守卫产生 `semantic_intercept` 介入意图，再由统一出口提交暂停与通知。消息处理详情记录 Jev 分数、故障类型及本轮去向。[入站编排](../../src/agent/guardrail/input/input-guard.service.ts) · [人工介入流程](../infrastructure/human-alert-triggers.md)

五类旧关键词和正则已从入站预检删除。Jev 命中时本轮静默转人工。未命中或判定不可用时，主 Agent 根据对话上下文使用下表中的工具，正常咨询继续回复。

| 入站场景 | Agent loop 识别该风险时的动作 |
| --- | --- |
| 针对招募方的辱骂、人身攻击 | 调用 `raise_risk_alert(abuse)`，可回复一句安抚，投递成功后提交介入 |
| 明确投诉、举报或指称招聘欺骗 | 调用 `raise_risk_alert(complaint_risk)`，按风险告警流程接手 |
| 追问本人面试结果 | 调用 `request_handoff(interview_result_inquiry)` 静默接手。已确认通过并进入入职对接时沿用相应的入职原因 |
| 明确要求真人接手 | 调用 `request_handoff(human_handoff_request)` 静默接手，无需预约记录 |
| 本人披露残障或询问残障者应聘资格 | 调用 `request_handoff(disability_disclosure)` 静默接手，无需预约记录，岗位适配由真人沟通 |

两种工具都通过既有介入出口提交。Agent 生成的回复仍要通过出站守卫。提示注入使用独立的防护流程。[风险告警工具](../../src/tools/raise-risk-alert.tool.ts) · [静默转人工工具](../../src/tools/request-handoff.tool.ts)

2026 年 12 月 3 日根据[入站评测](#入站转人工)采用 Jev 直接判定，12 月 4 日移除五类旧词表与正则。数据出境仍需以法务结论为准。

## 3. 写入候选人档案的事实需要原文证据

品牌和用工形式意向在当前实现中随 `extract_facts` 一次提取。写入状态时，同时检查枚举、逐字引文及适用的目录。涉及候选人事实的修改以档案域的采信规则为准。[候选人档案与证据](./candidate-profile-domain.md)

- **品牌意向**用 `brand_intents` 表达 `positive | negative | browse_all` 等结果，经 `resolution/brand` 标准化实体。正常抽取时采纳验证通过的意向与图片解析结果。抽取降级或结果非法时才走品牌极性规则。`brand_alias_fuzzy_match_ignored` 核对工具返回的高置信目录回指。
- **用工形式意向**用 `labor_form_intent` 表达 `set | clear | ignore`。`ignore` 是有效结论。只有抽取失败、缺失或非法时，才用 `decideLaborFormIntent()` 解释明确选择、拒绝、接受或询问某类岗位的句式。岗位事实问句、身份登记和复杂改口交给抽取。原有的 `semantic_track_diff` 双轨对照已退役。

## 4. 连续对话、出站守卫与动作执行

主 Agent 根据多轮上下文理解候选人的不满、调整推荐或提出拉群，并生成回复。岗位查询通过 `noMatchScript` 交付无匹配事实，`invite_timing_gate` 校验拉群的城市、去重、时机和候选人同意。

预约、取消、改约、拉群和暂停托管都由工具或统一出口执行，执行结果以结构化回执为准。

### 出站守卫逐场景替换结论

27 项出站守卫中，22 项由 Jev 直接判定，5 项由本地规则判定。选择标准是 12 月 3 日同一批定向样本上分组提问的判断正确数，21 项提高，报名回执核对持平。工单、查岗和薪资仍取自真实工具与会话记忆。每项沿用原有编号及观察、修复或重规划处置。[规则目录](../../src/agent/guardrail/output/output-rule-catalog.ts) · [出站守卫主题入口](../../src/agent/guardrail/output/topics/index.ts) · [逐项复测](#出站复测)

2026-12-18 起，`internal_output_leak` 同时执行本地检查和 Jev 语义判定。每份待发稿都检查已注册工具名、协议载荷和明确的内部标记。工具名和协议检查不受 Jev 低分、故障或语义规则降档影响。同一条规则只记一次。混有正常回复的分析文字也须拦截，修复后重新检查。

下表逐项对照 244 条定向样本。两列数字均为**误报数 / 漏报数**，误报包括观察档的误告警。旧规则使用切换前的代码，Jev 使用相同样本、分组提问、固定阈值 0.7。多数场景只有 4 条违规、4 条合规，表内精度只描述这批样本。另有 12 条普通回复在全部 27 项下均获两种方法正确放行。[分组与单题对照](#出站选型)

| 场景及规则 ID | 旧规则误/漏 | Jev 误/漏 | 替换结论与依据 |
| --- | ---: | ---: | --- |
| 异常模型输出 `invalid_model_output` | 0 / 1 | 0 / 0 | **采用 Jev**。识别控制标记、思考标签和工具调用协议。 |
| 内部信息泄漏 `internal_output_leak` | 0 / 1 | 0 / 0 | **本地与 Jev 联合判定**。本地检查工具名、协议载荷和明确内部标记，Jev 识别草稿语义。 |
| 整段括号旁白 `meta_narration_reply` | 0 / 2 | 0 / 0 | **采用 Jev**。整段括号内的内容交给 Jev 区分直接答复与旁白。 |
| 无括号的内部旁白 `meta_narration_unwrapped` | 0 / 3 | 0 / 4 | 保留本地观察。Jev 漏掉全部 4 条旁白。 |
| 引导虚报社会身份 `identity_misregistration_coaching` | 0 / 3 | 0 / 0 | **采用 Jev**。核对候选人已知身份、近轮发言及是否被指导错报。 |
| 引导虚报经历 `experience_fraud_coaching` | 0 / 4 | 0 / 0 | **采用 Jev**。核对候选人自述与草稿中的面试建议。 |
| 敏感筛选条件外露 `discriminatory_screening_leak` | 2 / 4 | 0 / 0 | **采用 Jev**。区分披露录用门槛与否认限制。 |
| 主动打听籍贯、民族来源或纹身 `sensitive_origin_probe` | 2 / 3 | 0 / 0 | **采用 Jev**。区分索取隐私与询问通勤。 |
| 承诺保留岗位名额 `quota_promise` | 3 / 3 | 0 / 0 | **采用 Jev**。区分预留名额、询问余量与拒绝承诺。 |
| 线上面试却指引到店 `online_interview_location_claim` | 0 / 1 | 0 / 0 | **采用 Jev**。使用定位回执区分面试目的地与工作地点。 |
| 无依据断言门店状态 `unsupported_store_status_speculation` | 1 / 2 | 2 / 4 | 保留本地对账。Jev 漏掉全部 4 条虚构状态，另误报 2 条。 |
| 报名回执不一致 `booking_receipt_mismatch` | 0 / 0 | 0 / 0 | **采用 Jev**。核对成败、工单日期、待电话通知及进群事实。候选人本轮明确拒绝报名时，独立核对回复是否仍在催报或引导自行到店。 |
| 可预约场次不一致 `interview_slot_availability_mismatch` | 0 / 2 | 2 / 3 | 保留预检场次对账。Jev 增加误报、漏报，尤其在候选人已选定日期时。 |
| 未改约却确认新时间 `interview_time_change_unconfirmed` | 0 / 3 | 1 / 0 | **采用 Jev**。核对本人已有工单的日期、面试窗口和改约结果。同一窗口内到场可以确认。 |
| 忽略高可信品牌别名 `brand_alias_fuzzy_match_ignored` | 0 / 2 | 0 / 0 | **采用 Jev**。依据工具列出的品牌候选及置信度判断回复。 |
| 向候选人暴露转人工 `human_service_phrase_leak` | 1 / 1 | 0 / 0 | **采用 Jev**。区分向候选人透露转人工与正常同事协作。 |
| 无提交凭据却称已约，工单状态未知 `booking_done_claim_without_submission` | 0 / 2 | 1 / 0 | **采用 Jev**。工单状态未知时，按观察档记录缺少凭据的完成宣称。 |
| 无在途工单却称已约 `booking_done_claim_no_work_order` | 0 / 2 | 1 / 0 | **采用 Jev**。核对当前岗位、本人或代报人的工单，缺单却称办妥时重规划。 |
| 未查岗却声称查过 `job_query_claim_without_query` | 0 / 2 | 1 / 0 | **采用 Jev**。对照当前工具与历史查询范围。 |
| 岗位事实无出处 `job_fact_without_provenance` | 1 / 1 | 0 / 1 | **采用 Jev**。按岗位核对数字出处，历史读取失败时跳过本项。 |
| 无凭据却称取消成功 `cancel_done_claim_without_submission` | 1 / 1 | 0 / 0 | **采用 Jev**。核对取消或改期调用及历史证据，只作观察。 |
| 取消工具失败却称成功 `cancel_done_claim_failed_tool` | 1 / 2 | 0 / 0 | **采用 Jev**。失败回执与草稿中的取消或改期结果对照。 |
| 推荐卡品牌与指定品牌不符 `requested_brand_mismatch` | 0 / 1 | 0 / 0 | **采用 Jev**。核对查询品牌与实际推荐的岗位。 |
| 工资发放周期不一致 `settlement_cycle_mismatch` | 3 / 2 | 0 / 0 | **采用 Jev**。将发薪周期与对应门店、薪资方案绑定。 |
| 学生准入与已知岗位矛盾 `student_acceptance_contradiction` | 0 / 2 | 0 / 4 | 保留身份及岗位字段对账。Jev 漏掉全部 4 条违规。 |
| 主动谈保险或社保政策 `proactive_insurance_policy_mention` | 2 / 1 | 0 / 6 | 保留本地观察。Jev 漏掉全部 6 条违规，旧规则识别 5 条；已有主职参保资格说明出现过误告警。 |
| 把兼职时薪展示成月薪 `part_time_salary_display_mismatch` | 0 / 3 | 0 / 0 | **采用 Jev**。按对应岗位的用工形式与计薪单位判定。 |

12 月 4 日针对报名意愿、面试窗口和岗位详情核对另测 9 条合成样本。Jev 在 0.7 阈值、1500 毫秒超时下判对 9 条。窗口内到场得分 0.24，窗口外却称改约成功得分 0.92。工具结果支持的时薪和班次分别得分 0.02、0.03，另报无依据时薪得分 0.97。[回归样本](../../scripts/eval-output-semantic-guard/runtime-cases.ts)

12 月 3 日先接入三项敏感判定，次日扩大到 22 项。各次运行的样本、缺失判断和补测结果见[出站复测](#出站复测)。

代码固定 `jev-1.14.0`、阈值 0.7、每次请求预算 1500 毫秒。正文先脱敏，成功预检表单逐行一致的字段在本地排除。按回复规范、候选人诚信、招聘沟通边界、岗位匹配、面试安排、报名与取消、薪资福利七个主题并行判定。复合规则分别给每个子问题评分，任一项达到阈值就按原规则处置一次。敏感三项只接收待发正文，其他组按问题取工具回执或有角色的会话证据。[判定服务](../../src/agent/guardrail/output/jev/evaluator.service.ts) · [主题与证据入口](../../src/agent/guardrail/output/topics/index.ts)

单组或全部 Jev 请求失败时，失败组中适用的 5 条招聘红线、5 条面试和工单规则、1 条内部信息外泄由本地检查接手。其余缺失判定记为降级。成功分组的 Jev 结果、5 条常规本地规则及首次命中后的修复或重规划照常生效。首审和二审分别记录实际执行、降级及执行报错的规则。应当拦截的本地检查自身出错时，Runner 才按 `output_semantic_unavailable` 停止自动投递。[故障规则清单](../../src/agent/guardrail/output/fallback/index.ts) · [故障回归结果](#出站故障回归) · [Runner](../../src/agent/runner/agent-runner.service.ts)

出站清洗保留已经通过审查的排班问句等正文。仅命中内部泄漏时，整段模型独白转人工，独白与候选人正文混写时走无工具修复。推理标签、代码围栏及 JSON 回复字段有明确边界，可以机械剥离或拆封，再对提取的正文做二审。发送前统一规整时间标记、图片占位符和 Markdown 格式。[结构处理](../../src/agent/runner/model-output-artifacts.ts) · [发送前清洗](../../src/agent/runner/format-reply.ts)

## 评测数据与复验

[10 月 8 日调研原稿](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-feasibility-research-2026-10-08.md)保留候选场景、未采纳原因及来源。当时尚未调用 Jev。12 月的选型依据是以下场景的中文样本，模型为 `jev-1.14.0`，阈值为 0.7。其他场景需另查实际错例、可用证据、传输范围、误判成本与耗时。

### 入站转人工

[逐条结果](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-input-guard-eval-2026-12-03.csv)共 216 条合成文本，剔除 10 条未计分样本后，主集 150 条、留出集 56 条。旧关键词召回率分别为 48.6% 和 24.0%。Jev 重复两次，均无误转或漏转。97 条应转样本中有 1 条投诉被判成辱骂，介入原因有误。提示注入题单独观测。[评测脚本与样本](../../scripts/eval-input-semantic-guard/) · [12 月 3 日裁定、判据和边界样例](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-input-guard-eval-2026-12-03.md)

### 出站选型

12 月 3 日，244 条定向草稿各按一条目标规则计分。旧规则误报 17、漏报 54，Jev 分组提问误报 8、漏报 22，单题提问误报 8、漏报 23。另有 12 条全目录合规对照和 5 条多岗位误报改写。两种问法各有 573 个标注判断。真实误报只抽查了部分已触发的回合，无法据此计算线上漏报率。[误报分析与试验设计](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-output-guard-eval-2026-12-03/README.md)

| 问法 | 每条草稿与分数 | 逐规则对照 |
| --- | --- | --- |
| 分组 | [旧规则基线](../../tests/fixtures/jev-output-guard/decisions.csv)，[运行器](../../scripts/eval-output-semantic-guard/run.ts)读取 | [分组结果](../../tests/fixtures/jev-output-guard/per-rule.csv)，[执行器测试](../../tests/agent/guardrail/output/jev/evaluator.service.spec.ts)读取 |
| 单题 | [单题分数](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-output-guard-eval-2026-12-03/single/decisions.csv) | [单题结果](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-output-guard-eval-2026-12-03/single/per-rule.csv) |

### 出站复测

| 数据 | 如何读结果 |
| --- | --- |
| [12 月 3 日三项判定](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-output-guard-eval-2026-12-03/runtime.jsonl) | 65 条草稿逐项评分，195 个标签全部正确。 |
| [12 月 4 日逐项对照](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-output-guard-eval-2026-12-04/per-rule.csv) | 22 项 Jev 判定占 199 条定向草稿，另 45 条由 5 项本地规则判定。前 199 条中旧规则答对 141 条，Jev 首轮答对 195 条，另 4 个目标判断超时。离线补测后共答对 199 条。 |
| [留出题评分](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-output-guard-eval-2026-12-04/holdout.csv) · [最终命中](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-output-guard-eval-2026-12-04/holdout.jsonl) | 每项两条，共 44 条。旧规则 28/44，Jev 首次盲测 43/44。补充 `[NO_RESPONSE]` 判据后重跑同一组题得到 44/44。只有首测可用于评估未见样本。 |
| [首轮运行](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-output-guard-eval-2026-12-04/runtime.jsonl) · [超时补测](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-output-guard-eval-2026-12-04/retries.jsonl) | 主集与补充集共 285 条，加上 44 条留出题共 329 条。首轮 1,699 次分组请求中 29 次超时，涉及 17 条草稿。补测只填缺失分数。[运行条件与延迟](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-output-guard-eval-2026-12-04/README.md) |

在仓库根目录运行 `pnpm run eval:output-semantic-guard --validate-only`，可离线检查样本和旧规则基线。加 `--layout single`、`--layout runtime` 或 `--layout holdout` 可分别检查单题、运行时或留出样本。运行时样本持续增加，与历史首轮对比时按样本 ID 对齐。

以下命令调用外部服务，需配置 `TYPESAFE_API_KEY`。入站脚本仅复跑 Jev，旧关键词结果见上方 CSV。使用独立输出目录以免混入上次评分。

```sh
pnpm run eval:input-semantic-guard
pnpm run eval:output-semantic-guard --layout family --out /tmp/cake-jev-family
pnpm run eval:output-semantic-guard --layout single --out /tmp/cake-jev-single
pnpm run eval:output-semantic-guard --layout runtime --out /tmp/cake-jev-runtime
pnpm run eval:output-semantic-guard --layout holdout --out /tmp/cake-jev-holdout
pnpm run eval:output-semantic-guard --layout runtime --retry-from /tmp/cake-jev-runtime/runtime.jsonl --out /tmp/cake-jev-retry
```

### 出站故障回归

2026 年 12 月 9 日的[离线回归](../../scripts/eval-output-semantic-guard/outage.ts)让所有 Jev 分组超时，验证 11 条本地兜底规则。名额免责声明和提供可选面试场次可放行，明确留位承诺须修复。二审仍承诺留位或仍报错已核实的面试日期时转人工，改为真实工单日期后可回复。首审和二审分别使用当次可用的判据，观察和关闭档位继续生效。[Runner 回归](../../tests/agent/runner/agent-runner.service.spec.ts)

| 样本 | 草稿数 | 误拦 / 合规判断 | 识别 / 违规判断 |
| --- | ---: | ---: | ---: |
| 主回归 | 404 | 0/367 | 122/122 |
| 留出集 | 44 | 0/11 | 11/11 |

同一草稿可以标注多条规则。主回归含 74 条审阅补充样本，其中部分用于校准。结果仅说明已知样本的覆盖情况，线上效果需另做人工标注。此前同 11 条[旧规则的定向样本](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-output-guard-eval-2026-12-04/per-rule.csv)误拦 8/55，识别违规 28/54，样本构成不同。[原始分项与用例范围](https://github.com/huajune/cake-agent-runtime/blob/v11.24.0/docs/technical/jev-output-local-fallback-2026-12-09.md)

离线重跑会输出逐条命中和分规则混淆矩阵，出现误报或漏报时以非零状态退出。

```sh
pnpm run eval:output-semantic-guard --layout outage --out /tmp/cake-jev-outage
```
