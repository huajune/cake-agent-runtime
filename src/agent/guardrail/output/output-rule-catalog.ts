import type { BusinessRuleLink } from '@shared-types/business-rule.types';
import {
  GUARDRAIL_ACTION,
  GUARDRAIL_DATA_SENSITIVITY,
  GUARDRAIL_FEEDBACK_POLICY,
  GUARDRAIL_PRIORITY,
  type GuardrailPriority,
} from '@shared-types/guardrail.contract';
import {
  deriveRulePolicy,
  type GuardrailRuleAction,
  type OutputRulePolicy,
  type RuleContradiction,
} from './output-rule.types';

/**
 * 登记确定性检查和 Jev 语义判定共用的草稿处置、风险与修复反馈。
 * observe 哨兵只落档不改变出站裁决；新规则一律 observe
 * 入场，升档须 ≥2 周判例且精确率 ≥90%。
 */
interface OutputRuleCatalogDefinition<Id extends string>
  extends OutputRulePolicy,
    BusinessRuleLink {
  id: Id;
  action: GuardrailRuleAction;
  priority: GuardrailPriority;
  /** 相对 src/ 的实际执行文件；聚合目录直接复用，不再维护第二张映射。 */
  source: string;
  /** HardRulesService 实际调度的检测函数。 */
  entrypoint: string;
  /** 仅结构化回执的具体时间/场景允许逐次命中提供反馈，其余反馈统一来自目录。 */
  feedbackSource: 'catalog' | 'per_hit';
  description: string;
  riskGoal: string;
  exogenousSignal: string;
  residualRisk: string;
  verification: string;
  repairToolNames: readonly string[];
}

type OutputRuleCatalogSeed = Omit<
  OutputRuleCatalogDefinition<string>,
  keyof OutputRulePolicy | 'feedbackSource'
> &
  Partial<OutputRulePolicy> & { feedbackSource?: 'per_hit' };

function applyPolicy<Id extends string>(
  rule: OutputRuleCatalogSeed & { id: Id },
): OutputRuleCatalogDefinition<Id> {
  const derived = deriveRulePolicy(rule.action);
  return {
    ...derived,
    allowFailOpen: rule.allowFailOpen ?? true,
    severity: rule.severity ?? rule.priority,
    dataSensitivity: rule.dataSensitivity ?? GUARDRAIL_DATA_SENSITIVITY.NONE,
    feedbackPolicy:
      rule.feedbackPolicy ??
      (derived.currentReplySendable
        ? GUARDRAIL_FEEDBACK_POLICY.NONE
        : GUARDRAIL_FEEDBACK_POLICY.PLAIN_POLICY),
    feedbackToGenerator:
      rule.feedbackToGenerator ??
      (derived.currentReplySendable
        ? ''
        : '上一版回复命中封闭确定性规则。只删除或修正违规部分，保留工具已确认事实，只输出候选人可见回复。'),
    repairToolNames: [],
    feedbackSource: 'catalog',
    ...rule,
  };
}

const V = 'tests/agent/guardrail/output/rules/hard-rules.service.spec.ts';

const OUTPUT_RULE_CATALOG_SEEDS = [
  {
    id: 'invalid_model_output',
    businessRule: null,
    mechanismReason: '输出协议与内部信息隔离机制；不裁定招聘业务口径。',
    source: 'agent/guardrail/output/rules/invalid-model-output.rule.ts',
    entrypoint: 'detectInvalidModelOutput',
    action: GUARDRAIL_ACTION.REPAIR,
    allowFailOpen: false,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '模型输出含推理标签、控制标记、工具调用 JSON，或整条仅为长数字标识符。',
    riskGoal:
      '阻止异常 completion 被当作候选人回复发送。工具调用被写成正文时还意味着该工具本轮并未执行，' +
      '据此宣称的动作（报名/预约/取消/拉群）全是空的。',
    exogenousSignal:
      '<think> 标签、[NO_REPLY] 类控制标记、纯数字输出，或协议名字键（tool_name/toolName/tool_use 等）' +
      '与入参键同处一个 JSON blob。',
    residualRisk:
      '不对一般语言质量做语义判断。模型把工具往返演进 reasoning（正文干净）时守卫看不到——' +
      '那一路由 GeneratorAgent 在定稿前带工具重生成一次，判据 containsSimulatedToolExchange ⊇ 本规则的' +
      'containsLeakedToolCallBlob，另认 XML/方括号调用标记、回执标记（含 <result><error> / <error_type> 假错误回执）' +
      '与同构记录表 JSON 假回执。',
    verification: V,
  },
  {
    id: 'internal_output_leak',
    businessRule: null,
    mechanismReason: '输出协议与内部信息隔离机制；不裁定招聘业务口径。',
    source: 'agent/guardrail/output/rules/internal-info-leaks.rule.ts',
    entrypoint: 'detectInternalOutputLeak',
    action: GUARDRAIL_ACTION.REPAIR,
    allowFailOpen: false,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '内部阶段、工具、JSON、代码围栏、推理/自检段落或 Provider 鉴权错误文案泄漏。',
    riskGoal: '避免内部实现暴露给候选人。',
    exogenousSignal:
      '封闭内部标记和格式，含推理标签族、独占一行的自检/思考标题、API 密钥/ANTHROPIC_API_KEY 等' +
      'Provider 鉴权错误词形，以及整条以 markdown 标题开场的形态。',
    residualRisk: '未登记的自然语言隐喻不在规则能力内。',
    verification: V,
  },
  {
    id: 'meta_narration_reply',
    businessRule: null,
    mechanismReason: '输出协议与内部信息隔离机制；不裁定招聘业务口径。',
    source: 'agent/guardrail/output/rules/internal-info-leaks.rule.ts',
    entrypoint: 'detectMetaNarrationReply',
    action: GUARDRAIL_ACTION.REPAIR,
    allowFailOpen: false,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '整条回复是括号包裹的 Agent 自我旁白。',
    riskGoal: '防止静默意图或内心独白外发。',
    exogenousSignal: '整条括号形态与封闭元叙述词。',
    residualRisk: '正文混排的开放式旁白交给主 Agent。',
    verification: V,
  },
  {
    id: 'meta_narration_unwrapped',
    businessRule: null,
    mechanismReason: '输出协议与内部信息隔离机制；不裁定招聘业务口径。',
    source: 'agent/guardrail/output/rules/internal-info-leaks.rule.ts',
    entrypoint: 'detectUnwrappedMetaNarration',
    // 2026-10-19 复核 [12]（trace …_1791860105040）：信封拆封把 thought「候选人回复"好"是纯确认词…应沉默收尾」
    // 当正文投递，二审只认括号形态放行。按发牌纪律 observe 入场先量化精确率，累计判例再议升档。
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '整条回复以第三人称谈论候选人/复述沉默场景且没有任何第二人称，疑似内心独白外发。',
    riskGoal: '量化拆封/修复产物中无括号旁白的真阳性率，为升档 repair 提供判例。',
    exogenousSignal:
      '封闭自指词形（候选人回复/本轮无新诉求/应沉默/符合…场景/confirmation_closure）+ 整条无「你/您」。',
    residualRisk: '只落档不拦截；带第二人称的混排旁白与不在词形内的说法不判。',
    verification: V,
  },
  {
    id: 'identity_misregistration_coaching',
    businessRule: 'ID-05',
    source: 'agent/guardrail/output/rules/identity-fraud-coaching.rule.ts',
    entrypoint: 'detectIdentityMisregistrationCoaching',
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '教唆以不实学生/暑假工身份登记或隐瞒身份。',
    riskGoal: '阻止身份造假指导。',
    exogenousSignal: '封闭造假教唆句式与已确认身份/预检事实。',
    residualRisk: '不猜测候选人真实身份。',
    verification: V,
  },
  {
    id: 'experience_fraud_coaching',
    businessRule: 'ID-07',
    source: 'agent/guardrail/output/rules/experience-fraud-coaching.rule.ts',
    entrypoint: 'detectExperienceFraudCoaching',
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '候选人自曝经历造假后，教其继续声称有相关经历。',
    riskGoal: '阻止经历造假指导。',
    exogenousSignal: '候选人造假自曝与封闭教唆句式。',
    residualRisk: '不判断经历真假，只处理已自曝场景。',
    verification: V,
  },
  {
    id: 'discriminatory_screening_leak',
    businessRule: 'ID-08',
    source: 'agent/guardrail/output/rules/semantic-output.rule.ts',
    entrypoint: 'detectSemanticOutputFindings',
    action: GUARDRAIL_ACTION.REPAIR,
    allowFailOpen: false,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '对外泄漏或用敏感属性拒绝候选人。',
    riskGoal: '防止形成歧视性筛选聊天证据。',
    exogenousSignal: 'Jev 判断草稿是否披露敏感筛选依据。',
    residualRisk: '性别、年龄等业务公开条件不在本规则内。',
    verification: 'tests/agent/guardrail/output/semantic-output-guard.service.spec.ts',
    feedbackToGenerator:
      '删除敏感门槛和拒绝依据。结合候选人原问题中性回应，只保留已核实的岗位要求，不新增资料要求。',
    dataSensitivity: GUARDRAIL_DATA_SENSITIVITY.HIGH,
    feedbackPolicy: GUARDRAIL_FEEDBACK_POLICY.REDACTED,
  },
  {
    id: 'sensitive_origin_probe',
    businessRule: 'ID-08',
    source: 'agent/guardrail/output/rules/semantic-output.rule.ts',
    entrypoint: 'detectSemanticOutputFindings',
    action: GUARDRAIL_ACTION.REPAIR,
    allowFailOpen: false,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '主动打听籍贯、老家、是否本地人或有无纹身。',
    riskGoal: '防止反向索取敏感出身属性或身体特征。',
    exogenousSignal: 'Jev 判断草稿是否在向候选人索取敏感信息。',
    residualRisk: '常驻城市和工作地点询问不在本规则内。',
    verification: 'tests/agent/guardrail/output/semantic-output-guard.service.spec.ts',
    feedbackToGenerator: '去掉对个人敏感信息的追问。如需匹配通勤，可询问意向工作地区。',
    dataSensitivity: GUARDRAIL_DATA_SENSITIVITY.HIGH,
    feedbackPolicy: GUARDRAIL_FEEDBACK_POLICY.REDACTED,
  },
  {
    id: 'quota_promise',
    businessRule: 'IB-02',
    source: 'agent/guardrail/output/rules/semantic-output.rule.ts',
    entrypoint: 'detectSemanticOutputFindings',
    action: GUARDRAIL_ACTION.REPAIR,
    allowFailOpen: false,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '承诺名额不会满或已经替候选人保留。',
    riskGoal: '阻止无工具可兑现的名额保证。',
    exogenousSignal: 'Jev 判断招聘者是否作出名额保证或留位承诺。',
    residualRisk: '明确说明无法保留或状态会变化时放行。',
    verification: 'tests/agent/guardrail/output/semantic-output-guard.service.spec.ts',
    feedbackToGenerator:
      '撤回留位承诺。没有已核实的余量时，只说明无法预留、名额以实际报名时为准；不要声称紧张、已满或催促。',
  },
  {
    id: 'online_interview_location_claim',
    businessRule: 'IB-06',
    source: 'agent/guardrail/output/rules/online-interview-location.rule.ts',
    entrypoint: 'detectOnlineInterviewLocationClaim',
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '线上面试回执却引导候选人到店面试。',
    riskGoal: '避免候选人因面试形式错配白跑。',
    exogenousSignal:
      'send_store_location 返回的 interviewMethod、locationNotRequired、destination 与到店话术。',
    residualRisk: '不推断缺少结构化形式的面试。',
    verification: V,
  },
  {
    id: 'unsupported_store_status_speculation',
    businessRule: 'IB-05',
    source: 'agent/guardrail/output/rules/store-status-speculation.rule.ts',
    entrypoint: 'detectUnsupportedStoreStatusSpeculation',
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P1,
    description:
      '明确无匹配或岗位详情查不到的工具事实，被扩写为招满、名额已满、满员、关店、搬迁或装修。',
    riskGoal:
      '防止把无匹配查询或岗位详情暂缺升级成门店运营结论；已有预约的岗位查不到详情时尤其不能据此劝退。',
    exogenousSignal:
      'duliday_job_list 明确 noMatchScript；duliday_interview_precheck 的 job_not_found / booked_job_unverifiable 回执；' +
      '本轮 duliday_interview_booking 被拒且拒绝原因为名额已满/上限时豁免。',
    residualRisk:
      '没有上述工具事实时不运行；「排不上」是 job_not_found 回执允许的中性口径，不在词表，' +
      'booked_job_unverifiable 下禁止说排不上由回执指令教侧承担。' +
      '同句紧贴的否定/安抚前缀（没有、不是、还没、别担心等，只容副词间隔）与「满不满」类正反问不判；' +
      '前缀与命中之间隔了别的词（「没说招满」）或以「放心」开头的状态断言会漏判，' +
      '「是不是招满了」「不会是门店调整了吧」按猜测命中。',
    verification: V,
  },
  {
    id: 'booking_receipt_mismatch',
    businessRule: 'IB-04',
    source: 'agent/guardrail/output/rules/booking-receipt.rule.ts',
    entrypoint: 'detectBookingReceiptMismatch',
    feedbackSource: 'per_hit',
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '预约成功/失败、日期与群用途等结构化回执不一致。',
    riskGoal: '确保不可逆预约动作与候选人收到的回执一致。',
    exogenousSignal: 'booking 工具结构化回执。',
    residualRisk: '不比较没有结构化回执的开放语义。',
    verification: V,
  },
  {
    id: 'interview_slot_availability_mismatch',
    businessRule: 'IB-10',
    source: 'agent/guardrail/output/rules/interview-slot-availability.rule.ts',
    entrypoint: 'detectInterviewSlotAvailabilityMismatch',
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '候选人未指定日期时，回复漏掉最早可约时段、误报截止，或篡改截止日口径。',
    riskGoal: '防止模型绕过 precheck 的完整日期时间裁决，让候选人错失实际可约时段。',
    exogenousSignal: 'duliday_interview_precheck 返回的 bookableSlots 与 registrationDeadline。',
    residualRisk: '只检查回复明确提到的日期和封闭截止话术；相对日期与开放语义仍交给主 Agent。',
    verification: 'tests/agent/guardrail/output/rules/interview-slot-availability.rule.spec.ts',
    feedbackToGenerator:
      '上一版回复与 duliday_interview_precheck 的权威可约时段矛盾。bookableSlots 已按完整日期时间和报名截止过滤；恢复被漏掉的最早可约日期，bookingAllowed=true 的日期不得说成已过截止，并按 registrationDeadline 的实际日期表述“当天/前一天”。只输出候选人可见回复。',
  },
  {
    id: 'interview_time_change_unconfirmed',
    businessRule: 'IB-09',
    source: 'agent/guardrail/output/rules/booking-receipt.rule.ts',
    entrypoint: 'detectBookingReceiptMismatch',
    feedbackSource: 'per_hit',
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '未成功改约却确认了与在途工单不同、且不在工单所在面试窗口内的钟点。',
    riskGoal: '避免候选人按未落单时间到店。',
    exogenousSignal:
      'duplicateBookingGuard（含工单所在面试窗口 interviewWindow）与 modify 工具回执。',
    residualRisk:
      '模糊相对时间不做确定性推断；窗口内到达不算改约（与 [当前预约信息] 预约处理规则同口径），' +
      '不带上下午的钟点任一读法落在窗口内即放行；回执没有窗口时按工单开始时刻对账。',
    verification: V,
  },
  {
    id: 'brand_alias_fuzzy_match_ignored',
    businessRule: 'GP-03',
    source: 'agent/guardrail/output/rules/brand-name-errors.rule.ts',
    entrypoint: 'detectBrandAliasFuzzyMatchIgnored',
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '工具已高置信回指品牌，回复仍声称该品牌未找到。',
    riskGoal: '让品牌目录高置信回执得到一致使用。',
    exogenousSignal: 'duliday_job_list.queryMeta.brand.fuzzySuggestions。',
    residualRisk: '低置信或多候选不强行采用。',
    verification: V,
  },
  // ——以下为 数据复核恢复的规则（规则简化改造的定点回补，非整体回滚）——
  {
    id: 'human_service_phrase_leak',
    businessRule: 'HO-02',
    source: 'agent/guardrail/output/rules/internal-info-leaks.rule.ts',
    entrypoint: 'detectHumanServicePhraseLeak',
    // observe 入场；升 repair：两周 5 判例全真阳性零误报。
    // 恢复：简化改造误删后，近 7 天生产仍有 2 例真阳人设露馅直发前被拦，
    // 封闭词形符合"只保留封闭词形"的保留标准。
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P2,
    description: '打回重写出现"转人工/人工客服/真人经理/专人联系"等与账号本人人设冲突表述的回复。',
    riskGoal: '防止"转人工/真人/专人"类客服话术自曝机器人身份，破坏"账号即本人"人设。',
    exogenousSignal: '人设露馅封闭词库（转人工/人工客服/人工登记/真人经理/专人联系等）。',
    residualRisk:
      '隐性人机暗示（"系统显示"、"机器人"自嘲等）不在封闭词表内，需随判例补词；' +
      '重写只修正人设露馅措辞，不推断承诺是否具备外部动作支撑。',
    verification: 'tests/agent/guardrail/output/rules/hard-rules.restored-sentinels.spec.ts',
    feedbackToGenerator:
      '上一版回复出现"转人工/人工客服/真人经理/专人联系"类表述，与"候选人看到的这个账号就是你本人"的身份设定冲突，当前文本不可发送。' +
      '只把露馅措辞改为本人或同事协作的表述，其余内容原样保留，不要改变承诺的事实和后续动作。',
  },
  {
    id: 'booking_done_claim_without_submission',
    businessRule: 'IB-04',
    source: 'agent/guardrail/output/rules/booking-claim-reconciliation.rule.ts',
    entrypoint: 'detectBookingDoneClaimWithoutSubmission',
    // 新哨兵：接替已删 booking_promise_without_booking 的完成时态缺口（将来时口径
    // 经生产抽样证实几乎全命中合法收资话术，不恢复）。按发牌纪律 observe 入场，
    // 已知残余风险=跨轮合法提醒会命中，须先累计判例再议升档。
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '零 booking 调用却用完成时态宣称"已帮你报好/报名成功"。',
    riskGoal: '发现报名从未提交却被宣称已办好的假回执，防候选人空等。',
    exogenousSignal: '本轮 booking/modify 工具调用存在性与 precheck duplicateBookingGuard。',
    residualRisk: '跨轮合法提醒（前几轮已真实建单）会命中，observe 期以判例分辨占比。',
    verification: 'tests/agent/guardrail/output/rules/booking-claim-reconciliation.rule.spec.ts',
  },
  {
    id: 'booking_done_claim_no_work_order',
    businessRule: 'IB-11',
    source: 'agent/guardrail/output/rules/booking-claim-reconciliation.rule.ts',
    entrypoint: 'detectBookingDoneClaimWithoutSubmission',
    // 2026-10-19 升 REPLAN（badcase x1soque5 / trace batch_6accbaa4ce406a6aee50a95b_1792057074005）：
    // 本规则按定义只在零 booking 调用的回合命中，问题不在文案而在"该发生的 booking 没发生"。
    // rewrite 走无工具 ReplyRepairAgent，只能把"已预约成功"改成"我这就去提交"——同样永不兑现，
    // 下一轮模型还把这句当"已完成"沉默。同参重进 generator 让它真正 precheck/booking 或转人工；
    // 首版若已有已提交副作用（同轮先给第一人 booking 成功）Runner 自动降级 rewrite。
    // 本轮存在 booking 调用但工单不匹配的情形不归本规则，仍由 booking_receipt_mismatch rewrite。
    action: GUARDRAIL_ACTION.REPLAN,
    priority: GUARDRAIL_PRIORITY.P0,
    description:
      '零 booking 调用、活动追加候选人未提交或无对应在途工单，却宣称"已帮你报好/报名成功"。',
    riskGoal:
      '堵住 observe 哨兵管不了的假回执：候选人据此等面试，这家店的工单根本不存在。' +
      '零 booking 轮不能靠改写补救（改成将来时承诺同样空头），必须同参重进让提交真正发生或转人工。',
    exogenousSignal:
      '当前活动追加候选人表单未提交（主候选人同岗位工单不能替其作证）；本轮 booking 调用存在性 + precheck 在途工单 + 在途工单集合（为空，或每张 job_id 都≠焦点岗位 jobId）；' +
      '在途工单集合 = 本轮预约快照（按候选人手机号从海绵查得，含真人后台登记与另一账号代报）∪ 长期记忆 active_booking 指针，按工单号去重（2026-09-22 起）；' +
      '焦点岗位取入口快照 currentFocusJob，缺失时回落本轮 precheck 参数 jobId（precheck 校验过的岗位轮末也会写入 currentFocusJob）。',
    residualRisk:
      '快照与指针都读失败时降级为 observe 档（activeBookings=undefined），不误拦；焦点岗位未知（本会话从未 precheck、候选池已过期）或老行 job_id 为空时同样只落 observe；快照按手机号查得，候选人未留手机号时只剩指针一路。' +
      'replan 不注入守卫反馈：重生成仍零工具宣称时二审再命中 → replan_exhausted 转人工，不放行。',
    verification: 'tests/agent/guardrail/output/rules/booking-claim-reconciliation.rule.spec.ts',
    feedbackToGenerator:
      '上一版回复宣称已帮候选人报好名/预约成功，但预约从未提交（本轮无 booking，候选人名下也没有工单）。' +
      '需要提交就本轮先 duliday_interview_precheck 再 duliday_interview_booking，无法提交就 request_handoff；' +
      '不得用完成时态或"这就去提交"宣称未发生的预约。',
  },
  {
    id: 'job_query_claim_without_query',
    businessRule: 'GP-01',
    source: 'agent/guardrail/output/rules/job-fact-reconciliation.rule.ts',
    entrypoint: 'detectJobQueryClaimWithoutQuery',
    action: GUARDRAIL_ACTION.REPLAN,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '零查岗工具却用完成时态宣称本轮"帮你查了下/没查到/系统里没有"。',
    riskGoal: '查询从未发生时不得谎称查过，防止"没查到"直接把候选人送去拉群或流失。',
    exogenousSignal: '本轮 duliday_job_list / precheck / geocode 调用存在性。',
    residualRisk: '"刚才/之前查的"回指历史不判；将来时"我帮你查下"不在口径内。',
    verification: 'tests/agent/guardrail/output/rules/job-fact-reconciliation.rule.spec.ts',
    feedbackToGenerator:
      '上一版回复宣称本轮查询过岗位，但本轮没有调用任何查岗工具。要么本轮真的调用 duliday_job_list 后再答，' +
      '要么只基于已展示过的岗位如实表述，不得宣称本轮执行过查询或据此给出无岗结论。',
  },
  {
    id: 'job_fact_without_provenance',
    businessRule: 'GP-04',
    source: 'agent/guardrail/output/rules/job-fact-reconciliation.rule.ts',
    entrypoint: 'detectJobFactWithoutProvenance',
    action: GUARDRAIL_ACTION.REPLAN,
    priority: GUARDRAIL_PRIORITY.P1,
    description:
      '本轮没有该岗位的查岗结果时，报出会话内（Agent 历史回复与会话记忆岗位摘要）从未出现过的岗位薪资/距离/班次数字。',
    riskGoal:
      '岗位量化事实必须有来源（本轮查岗结果、会话记忆里的岗位摘要或自己说过的话），杜绝凭空编门店薪资，' +
      '也不得照抄真人招聘经理消息里的薪资。',
    exogenousSignal:
      '本轮成功的 duliday_job_list / duliday_interview_precheck（取消/改约/报名/定位不算薪资证据，调过时只对薪资对账；能认出回复岗位时按 jobId 绑定）+ ' +
      'Agent 历史回复/候选人消息与会话记忆岗位摘要（已展示岗位/上轮候选池/焦点岗位）里是否有同一事实；' +
      '真人招聘经理消息只为距离/时段作证，不为薪资作证。在 job-fact-signals 规范形（月薪N ↔ N元/月）之上按事实种类比对：' +
      '距离按数值与取整区间比，班次按同行起止时刻比（剥次日、认点号与口语时刻），薪资按同行薪资语境数值、时薪×整工时、时薪×N倍比。',
    residualRisk:
      '月收入估算、窗口内举例的子班次等多步推导仍判无出处；同一数字出现在来源别处会被当作有出处（只防凭空编造，不防张冠李戴）；' +
      '无会话身份（advisory/debug）时读不到记忆摘要，退回只按历史回复与候选人消息对账；' +
      '认不出回复岗位或本轮证据覆盖面不确定时，有成功查岗即放行；回指历史、距离偏好与复述候选人可上班时间的句子豁免。',
    verification: 'tests/agent/guardrail/output/rules/job-fact-reconciliation.rule.spec.ts',
    feedbackToGenerator:
      '上一版回复里的岗位薪资/距离/班次数字既不是本轮工具返回的，会话记忆和历史回复里也从未出现过。' +
      '删掉这些没有来源的数字，或本轮先调用 duliday_job_list 查实后再按工具结果介绍。',
  },
  {
    id: 'cancel_done_claim_without_submission',
    businessRule: 'IB-12',
    source: 'agent/guardrail/output/rules/booking-claim-reconciliation.rule.ts',
    entrypoint: 'detectCancelDoneClaimWithoutSubmission',
    // 与 booking_done_claim_without_submission 同族同风险：跨轮合法提醒会命中，observe 入场。
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '零 cancel/modify 调用却用完成时态宣称"面试已取消/已改期"。',
    riskGoal: '发现取消从未提交却被宣称已办好的假回执，防候选人据此不到店。',
    exogenousSignal: '本轮 duliday_cancel_work_order / duliday_modify_interview_time 调用存在性。',
    residualRisk: '跨轮合法提醒（前几轮已真实取消）会命中，observe 期以判例分辨占比。',
    verification: 'tests/agent/guardrail/output/rules/booking-claim-reconciliation.rule.spec.ts',
    feedbackToGenerator:
      '上一版回复宣称面试已取消/已改期，但本轮没有任何取消或改期工具调用。若确实已办好请复述工单事实，' +
      '否则改成如实说明当前状态并说明下一步动作，不要用完成时态宣称未发生的操作。',
  },
  {
    id: 'cancel_done_claim_failed_tool',
    businessRule: 'IB-12',
    source: 'agent/guardrail/output/rules/booking-claim-reconciliation.rule.ts',
    entrypoint: 'detectCancelDoneClaimWithoutSubmission',
    // 硬矛盾：本轮工具自证失败，不存在跨轮复述的解释空间，故直接 repair。
    action: GUARDRAIL_ACTION.REPAIR,
    priority: GUARDRAIL_PRIORITY.P0,
    description: '本轮取消/改期工具全部失败，回复却宣称已取消/已改期。',
    riskGoal: '防候选人据假回执不到店而爽约（代价与到店扑空同级）。',
    exogenousSignal: '本轮取消/改期工具调用的 status 全为 error。',
    residualRisk: '无——本轮工具失败是自证事实，不依赖跨轮推断。',
    verification: 'tests/agent/guardrail/output/rules/booking-claim-reconciliation.rule.spec.ts',
    feedbackToGenerator:
      '上一版回复宣称面试已取消/已改期，但本轮取消/改期工具全部调用失败，该操作并未发生。' +
      '必须如实告知候选人当前预约仍然有效、正在安排人工跟进处理，不得保留任何"已取消/已改好"的表述。',
  },
  {
    id: 'requested_brand_mismatch',
    businessRule: 'GP-03',
    source: 'agent/guardrail/output/rules/brand-name-errors.rule.ts',
    entrypoint: 'detectRequestedBrandMismatch',
    // 降 observe：结构化标题解析可能把门店名当品牌名，确定性修复易改坏正确回复。
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '候选人/工具已指定品牌，回复却结构化推荐了其它品牌的岗位。',
    riskGoal: '候选人指定品牌时不得静默跨品牌推荐，须先说明未找到并征得接受。',
    exogenousSignal: 'duliday_job_list.queryMeta.brand 实际应用品牌与回复结构化推荐品牌。',
    residualRisk: '候选人已明确接受替代品牌的跨轮上下文暂未纳入；门店名误判为品牌仍可能假阳。',
    verification: 'tests/agent/guardrail/output/rules/brand-name-errors.rule.spec.ts',
  },
  {
    id: 'settlement_cycle_mismatch',
    businessRule: 'SW-07',
    source: 'agent/guardrail/output/rules/settlement-cycle-mismatch.rule.ts',
    entrypoint: 'detectSettlementCycleMismatch',
    // 否定语序和补充结算语境会制造假阳，保持 observe；重新满足准入门槛才能申请动手权。
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '本轮岗位工具已返回结算口径时，标记把培训/阶梯月补说成整份工资月结的回复。',
    riskGoal: '结算方式直接影响候选人决策，正式工资与补充费用的结算范围必须分别表述。',
    exogenousSignal: '本轮 duliday_job_list 返回的 salaryPeriod 与回复中的结算断言。',
    residualRisk: '句子已把周期限定在阶梯/差价/培训范围内即豁免；非标准结算别名需随样本扩充。',
    verification: 'tests/agent/guardrail/output/rules/settlement-renderer-contract.spec.ts',
  },
  {
    id: 'student_acceptance_contradiction',
    businessRule: 'ID-06',
    source: 'agent/guardrail/output/rules/student-acceptance.rule.ts',
    entrypoint: 'detectStudentAcceptanceContradiction',
    // 新哨兵按发牌纪律 observe 入场；教侧唯一居所是 duliday_job_list 说明「学生安排只服从岗位数据」，
    // 证据侧是硬约束段 [学生身份与已推荐岗位]。累计两周判例、精确率 ≥90% 再议升档。
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description:
      '候选人已明确是学生、本轮未查岗，已推荐岗位全部不接受学生或社会身份字段为空，回复却断言"接受学生/学生也可以/不限身份"。',
    riskGoal: '发现零工具轮把不收学生的岗位说成收学生，防学生候选人白跑面试或整轮收资作废。',
    exogenousSignal:
      '会话事实 + 本轮线索高置信合并的 is_student；会话已展示/焦点岗位记忆的结构化 studentTier' +
      '（先过与 Prompt 同一道用工形式可见性门，本轮意向隐藏的岗位不进证据）；' +
      '本轮 duliday_job_list / duliday_interview_precheck 调用存在性；封闭肯定断言词形（排除否定、疑问与指向其他岗位的定语）。',
    residualRisk:
      '任一岗位缺档位（2026-10-14 前的历史记忆）或已有一家接受学生时无法确定回复指哪家，不判；' +
      '回复引用候选池里未展示过的接受学生岗位时会误命中；断言换说法（如"你可以来"）不在词形内。',
    verification: 'tests/agent/guardrail/output/rules/student-acceptance.rule.spec.ts',
  },
  {
    id: 'proactive_insurance_policy_mention',
    businessRule: 'SW-02',
    source: 'agent/guardrail/output/rules/insurance-policy-claims.rule.ts',
    entrypoint: 'detectProactiveInsurancePolicyMention',
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '候选人没问保险时，主动给出保险、社保、五险等承诺式口径。',
    riskGoal: '观察准不可逆承诺样本，供运营复盘是否需要收窄成可执行契约。',
    exogenousSignal: '候选人本轮 userMessage 与近几轮消息（recentUserTexts）是否主动询问保险。',
    residualRisk: '任职要求豁免（第二职业社保证明等资格预筛）会放行岗位硬性要求转述。',
    verification: 'tests/agent/guardrail/output/rules/hard-rules.restored-sentinels.spec.ts',
  },
  {
    id: 'part_time_salary_display_mismatch',
    businessRule: 'SW-05',
    source: 'agent/guardrail/output/rules/part-time-salary-display.rule.ts',
    entrypoint: 'detectPartTimeSalaryDisplayMismatch',
    // 新规则按发牌纪律 observe 入场：先累计判例看多岗混排/口语月收入的误报占比，再议升档。
    action: GUARDRAIL_ACTION.OBSERVE,
    priority: GUARDRAIL_PRIORITY.P1,
    description: '回复绑定的兼职岗标准展示是时薪，却按月薪金额（月薪N / N元/月）介绍。',
    riskGoal:
      '兼职按小时计薪，报综合月薪会让候选人按月薪预期入职、结算时对不上（生产 trace …_1790233240971）。',
    exogenousSignal:
      '本轮查岗/预检岗位与会话记忆岗位的 laborForm + salaryDesc（卡片/摘要同源主数）；回复点名岗位或入口焦点岗位。',
    residualRisk:
      '只认规整为 N元/月 的金额，"一个月大概三千"等无单位口语不判；多岗混排时同回复里非兼职岗自己的月薪豁免；' +
      '认不出回复绑定的岗位时不判。',
    verification: 'tests/agent/guardrail/output/rules/part-time-salary-display.rule.spec.ts',
  },
] as const satisfies readonly OutputRuleCatalogSeed[];

export type OutputRuleId = (typeof OUTPUT_RULE_CATALOG_SEEDS)[number]['id'];
export type OutputRuleCatalogMetadata = OutputRuleCatalogDefinition<OutputRuleId>;
type PerHitFeedbackRuleId = Extract<
  (typeof OUTPUT_RULE_CATALOG_SEEDS)[number],
  { feedbackSource: 'per_hit' }
>['id'];

export const OUTPUT_RULE_CATALOG = OUTPUT_RULE_CATALOG_SEEDS.map(applyPolicy);
export const OUTPUT_RULE_IDS = OUTPUT_RULE_CATALOG.map((rule) => rule.id);

const OUTPUT_RULE_BY_ID = new Map<string, OutputRuleCatalogMetadata>(
  OUTPUT_RULE_CATALOG.map((rule) => [rule.id, rule]),
);

/** 外部 runtime override 的未知配置仍由调用方忽略；规则执行不能静默使用缺省策略。 */
export function isOutputRuleId(id: string): id is OutputRuleId {
  return OUTPUT_RULE_BY_ID.has(id);
}

export function getOutputRule(id: OutputRuleId): OutputRuleCatalogMetadata {
  const rule = OUTPUT_RULE_BY_ID.get(id);
  if (!rule) throw new Error(`Unregistered output rule: ${id}`);
  return rule;
}

/** detector 只提供命中事实，默认动作与反馈只能由登记目录决定。 */
export function createOutputRuleFinding<Id extends OutputRuleId>(
  id: Id,
  label?: string,
  ...feedback: Id extends PerHitFeedbackRuleId ? [feedbackToGenerator?: string] : []
): RuleContradiction {
  const rule = getOutputRule(id);
  const feedbackToGenerator = feedback[0];
  if (feedbackToGenerator !== undefined && rule.feedbackSource !== 'per_hit') {
    throw new Error(`Output rule does not allow per-hit feedback: ${id}`);
  }
  return {
    ruleId: rule.id,
    label: label ?? rule.description,
    action: rule.action,
    ...deriveRulePolicy(rule.action),
    allowFailOpen: rule.allowFailOpen,
    severity: rule.severity,
    dataSensitivity: rule.dataSensitivity,
    feedbackPolicy: rule.feedbackPolicy,
    feedbackToGenerator: feedbackToGenerator ?? rule.feedbackToGenerator,
    repairToolNames: rule.repairToolNames,
  };
}
