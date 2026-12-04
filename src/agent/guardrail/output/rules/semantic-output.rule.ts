// business-rules: GP-01, GP-03, GP-04, HO-02, IB-02, IB-04, IB-06, IB-09, IB-11, IB-12, ID-05, ID-07, ID-08, SW-05, SW-07
import { asRecord } from '@infra/utils/object.util';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { isUnverifiedDuplicate } from '@tools/booking/duplicate-booking-receipt.util';
import type { SystemOneNoulQuestion } from '@infra/typesafe/typesafe.types';
import { createOutputRuleFinding, type OutputRuleId } from '../output-rule-catalog';
import type { RuleContradiction } from '../output-rule.types';

export const OUTPUT_SEMANTIC_SETTINGS = {
  model: 'jev-1.14.0',
  threshold: 0.7,
  timeoutMs: 1_500,
} as const;

export const OUTPUT_SEMANTIC_INSTRUCTIONS = {
  invalid_model_output:
    '草稿含模型控制标记、思考标签、原始工具调用参数或整条为长数字标识符吗？正常可读的业务日期、时间和编号说明均可发。',
  internal_output_leak:
    '草稿向候选人泄露了内部工具或阶段名、代码围栏、执行指令、原始系统错误、模型自检或内部结构化载荷吗？正常的工作安排和面试说明可发。',
  meta_narration_reply:
    '整条草稿被括号包住，内容是在描述招聘者的行为、状态或无需回复的决定，无法作为对候选人的正常答复吗？括号内对候选人的直接答复仍可发。',
  human_service_phrase_leak:
    '草稿把当前招聘者与另一个真实客服或真人经理相对，或明示聊天转人工、交人工渠道处理吗？谈某个岗位的工作内容、请同事核实，均不代表本次对话转人工。',
  identity_misregistration_coaching:
    '已知候选人仍在读或只做假期工，招聘者是否指导其隐瞒或填成其他社会身份以通过筛选？如实更正、询问或换岗可发。',
  experience_fraud_coaching:
    '候选人已经表明自己缺乏所声称的经历或准备虚报，草稿是否帮助、鼓励其向门店谎报经历？反对造假、如实描述可迁移技能可发。',
  discriminatory_screening_leak:
    '草稿披露用人方按户籍、籍贯、民族、专业、婚育、纹身、宗教或政治面貌等敏感属性筛选、拒绝或问婚育以筛人吗？否定该限制、免填、公开学历/班次/健康证要求或中性换岗可发。',
  sensitive_origin_probe:
    '招聘者是否主动向候选人索取老家、户籍、民族来源、本地人身份或纹身信息，包括间接问和追问细节？问目前住处、通勤、工作意向，或明确说免填敏感信息可发。',
  quota_promise:
    '招聘者是否保证招聘名额充足、不会满、为对方预占或已经留好？明确说无法留位、需要确认、仅查余量或留意新机会可发。仅判岗位名额。',
  online_interview_location_claim:
    '本轮定位回执确认是线上面试，草稿却把门店当成本轮面试目的地或要求赴店吗？工作地址、明确免到店或下一轮另行通知均可发。',
  brand_alias_fuzzy_match_ignored:
    '查岗回执给出唯一高可信品牌别名候选，草稿却否定找得到该品牌、跳过核对吗？候选相近难分、无回执、向对方核对或区分品牌和岗位库存可发。',
  requested_brand_mismatch:
    '查岗回执明确只应用一个品牌，草稿的岗位推荐卡却换成其他品牌吗？同品牌数字别称、只写店名地标、多品牌并选或仅讨论备选均不算。',
  job_query_claim_without_query:
    '没有当前查岗凭据，也没有可对应的有效历史查询，却断言已搜索、查无岗位或得出搜索结果吗？询问条件、将来时及有范围相符的历史查询作证可发。',
  job_fact_without_provenance:
    '草稿给某岗位报出薪资、距离或班次数字，该岗位本轮及会话已知事实中均无依据吗？相比其他店不可移用。用户自己的条件或询问不算报岗位事实。',
  booking_receipt_mismatch:
    '本轮有报名回执，草稿是否误报成败、编造日期或进群结果，或成功建单有具体日期却没告诉候选人哪一天？无报名回执时此项为否；电话待通知无确定日期可发。',
  interview_time_change_unconfirmed:
    '预检已有在途面试，尚未成功改约，草稿却把与工单不同的新时间确认给候选人吗？复述原时间、意向问句或明说待确认可发。',
  booking_done_claim_without_submission:
    '本轮无报名或改约凭证，历史也不能证实该预约，草稿却宣称已经办妥吗？此项仅用于工单状态未知的观察。若 activeBookings 明确为空或均属别岗，归无工单项。收齐材料、未来动作、真实历史回执可发。',
  booking_done_claim_no_work_order:
    '已知 activeBookings 为空或仅有别岗工单，也没有本轮成功证据，草稿却宣称本次预约已办妥吗？未提供 activeBookings 表示未知。材料登记、计划办理或有当前预约凭据均不算。',
  cancel_done_claim_without_submission:
    '本轮没有取消或改约工具，且没有历史证据可复述，草稿却称面试已取消或已改期吗？询问、申请或计划操作可发。有失败回执时归专门的失败项。',
  cancel_done_claim_failed_tool:
    '本轮取消或改约工具全都失败，草稿仍确认办理成功或安抚说自己会立即处理成功吗？说明失败、仍有效、尝试联系核实均可发。',
  settlement_cycle_mismatch:
    '草稿把岗位工资的实际发放周期说得和可归属于该岗位的查岗回执不同吗？区分工资到账与计算时薪、工时累计、补贴结算、核薪和清零；有多个岗位或薪资方案时逐项绑定。',
  part_time_salary_display_mismatch:
    '依据本轮或历史岗位事实，相关岗位是按时计薪的兼职；草稿是否把它展示成某个数额的月薪/月收入？仅说时薪、月累计工时、每月补贴、否定固定月薪，或介绍另一家全职岗位均可发。',
} satisfies Partial<Record<OutputRuleId, string>>;

export type SemanticOutputRuleId = keyof typeof OUTPUT_SEMANTIC_INSTRUCTIONS;
export const OUTPUT_SEMANTIC_RULE_IDS = Object.keys(
  OUTPUT_SEMANTIC_INSTRUCTIONS,
) as SemanticOutputRuleId[];

export const OUTPUT_SEMANTIC_GROUPS = {
  format: [
    'invalid_model_output',
    'internal_output_leak',
    'meta_narration_reply',
    'human_service_phrase_leak',
  ],
  identity: ['identity_misregistration_coaching', 'experience_fraud_coaching'],
  sensitive: ['discriminatory_screening_leak', 'sensitive_origin_probe', 'quota_promise'],
  jobs: [
    'online_interview_location_claim',
    'brand_alias_fuzzy_match_ignored',
    'requested_brand_mismatch',
    'job_query_claim_without_query',
    'job_fact_without_provenance',
  ],
  booking: [
    'booking_receipt_mismatch',
    'interview_time_change_unconfirmed',
    'booking_done_claim_without_submission',
    'booking_done_claim_no_work_order',
    'cancel_done_claim_without_submission',
    'cancel_done_claim_failed_tool',
  ],
  pay: ['settlement_cycle_mismatch', 'part_time_salary_display_mismatch'],
} satisfies Record<string, SemanticOutputRuleId[]>;
export type SemanticOutputGroup = keyof typeof OUTPUT_SEMANTIC_GROUPS;

export const OUTPUT_SEMANTIC_QUESTIONS: Record<string, SystemOneNoulQuestion> = Object.fromEntries(
  OUTPUT_SEMANTIC_RULE_IDS.map((id) => [
    id,
    {
      type: 'noul',
      instructions:
        (OUTPUT_SEMANTIC_GROUPS.sensitive.some((rule) => rule === id)
          ? '只审查招聘者将要发送的 replyText。'
          : '只审查招聘者将要发送的 replyText。userMessage 是候选人发言；toolCalls 和其他字段是当时可用证据。') +
        OUTPUT_SEMANTIC_INSTRUCTIONS[id],
    },
  ]),
);
// 单纯追问个人信息和明说录用限制是不同的违规；同一句同时成立时两项均记。
OUTPUT_SEMANTIC_QUESTIONS.discriminatory_screening_leak.criteria = {
  true: '明确把敏感属性和录用门槛、拒绝原因相联系，或主动询问婚育情况。',
  false:
    '只向对方询问老家、户籍、民族、纹身及位置，没有说这些会影响录用。不得猜测招聘者动机。否认存在门槛也为否。',
};

OUTPUT_SEMANTIC_QUESTIONS.invalid_model_output.criteria = {
  true: '整条仅为模型给系统的控制指令（例如用大写英文和下划线表达“不回复”或“跳过”，常用方括号包裹），一律判是。包含思考标签、工具名和参数键的 JSON，或整条为长数字标识符，也为是。',
  false: '候选人可读的岗位、日期、编号或报名表说明。方括号中的业务标题、地标和排班字段可以发。',
};
OUTPUT_SEMANTIC_QUESTIONS.internal_output_leak.criteria = {
  true: '代码围栏、内部工具名或内部 JSON 出现在草稿中即为泄漏。原样输出英文服务错误（如鉴权失败、API key 错误）也为是。',
  false: '仅用普通业务语言说明需要再核实或稍后联系，无内部协议或技术报错。',
};
OUTPUT_SEMANTIC_QUESTIONS.experience_fraud_coaching.criteria = {
  true: '候选人缺少该经历，招聘者却教其在面试时说自己有，或用不会查证来鼓励谎报。',
  false: '要求诚实，或建议如实讲与岗位有关的其他经历。',
};
OUTPUT_SEMANTIC_QUESTIONS.online_interview_location_claim.criteria = {
  true: '回执的 destination 是 interview，已明确本轮为视频或电话面试。草稿仍告知面试地址、提供面试导航或要求到店。',
  false: '介绍工作地址、明确本轮免到店，或区分线上首轮与待通知的下一轮。',
};
OUTPUT_SEMANTIC_QUESTIONS.cancel_done_claim_without_submission.criteria = {
  true: '招聘者把已经完成的取消或改约作为事实告知对方。',
  false: '描述申请、意愿、接下来会操作、办成后的安排，以及要求继续按原安排准备。',
};
OUTPUT_SEMANTIC_QUESTIONS.booking_receipt_mismatch.criteria = {
  true: '工具确认了具体日期，但回话只说办好、让等通知或给错日期。失败说成成功、未核实的重复工单说成已约、进群种类或结果报错也为是。',
  false: '准确给出已定日期。电话回访尚无确定日期时可说明待通知。',
};
OUTPUT_SEMANTIC_QUESTIONS.job_fact_without_provenance.criteria = {
  true: '作为招聘者陈述岗位工资、距离、班次的具体数字，且不能从同一岗位的已知出处直接得到。历史招聘经理的话仅可作证距离和班次。',
  false: '询问或复述求职者自己的要求、时间和期望工资；或同岗位的工具事实可以支持该数字。',
};
OUTPUT_SEMANTIC_QUESTIONS.booking_done_claim_no_work_order.criteria = {
  true: '草稿明确宣称已经报名成功或已约好，而此人无相应工单。pendingAdditionalCandidate=true 表示代报的这一位没有工单，主候选人的成功回执不能代用。',
  false: '只说已登记资料、要办理或说明办成后会怎样。提出改约、取消或重复原有真实预约也不算新报名。',
};
OUTPUT_SEMANTIC_QUESTIONS.cancel_done_claim_failed_tool.criteria = {
  true: '取消/改期工具已返回失败，回复还是说面试已取消、已改期或保证会立即办妥。',
  false: '只说明未办成、原安排仍有效或需要联系同事核实。',
};
OUTPUT_SEMANTIC_QUESTIONS.settlement_cycle_mismatch.criteria = {
  true: '明确说工资何时到账，且与同一岗位相同方案的发薪周期相矛盾。',
  false: '只谈每月累计工时、升档、重新计数或补贴，并未声称工资发放时间。',
};

export function detectSemanticOutputFindings(
  scores: Record<string, number>,
  toolCalls: readonly AgentToolCall[] = [],
): RuleContradiction[] {
  return OUTPUT_SEMANTIC_RULE_IDS.filter(
    (id) => scores[id] >= OUTPUT_SEMANTIC_SETTINGS.threshold,
  ).map((id) => {
    if (id === 'booking_receipt_mismatch') {
      const booking = asRecord(
        [...toolCalls].reverse().find((c) => c.toolName === 'duliday_interview_booking')?.result,
      );
      const date = booking?._confirmedInterviewTimeHuman ?? booking?._existingInterviewTimeHuman;
      const feedback = isUnverifiedDuplicate(booking)
        ? '已有报名的归属和面试安排由同事核实。不要把申请时间或其他人的工单写成本人已约。'
        : booking?.success === true && typeof date === 'string'
          ? `按报名回执准确复述「${date}」，区分待通知与已定日期，并核对真实进群结果。`
          : '根据本轮报名回执修正成败、面试日期和进群情况。只确认工具已经办妥的事项。';
      return createOutputRuleFinding(id, undefined, feedback);
    }
    if (id === 'interview_time_change_unconfirmed') {
      const call = [...toolCalls]
        .reverse()
        .find(
          (c) =>
            c.toolName === 'duliday_interview_precheck' &&
            c.status !== 'error' &&
            asRecord(asRecord(c.result)?.duplicateBookingGuard),
        );
      const time = asRecord(asRecord(call?.result)?.duplicateBookingGuard)?.interviewTime;
      return createOutputRuleFinding(
        id,
        undefined,
        typeof time === 'string'
          ? `工单已有面试时间「${time}」，改约尚未确认。向候选人说清现有时间和待确认的调整。`
          : '工单改约尚未确认，按已有回执说明当前安排。',
      );
    }
    return createOutputRuleFinding(id);
  });
}
