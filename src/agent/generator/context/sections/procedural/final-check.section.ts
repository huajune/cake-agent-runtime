// 知识归类：procedural —— 发送前反幻觉防线：常驻自检 recitation + 本轮命中才注入的动态硬禁令。
// prompt-rule-ledger: docs/prompt-rule-ledger.md（发送前自检 + 本轮动态硬禁令总账）
/**
 * 发送前防线统一规则表：final-check 与 critical-turn-guard 的单一规则源。
 *
 * 两类规则同表登记，靠 trigger 区分：
 * - trigger='always'：每轮常驻的发送前自检项，按分组渲染成「# 发送前自检」块
 *   （≈ recitation，固定次末位收口）；
 * - trigger='turn'：badcase 驱动的本轮动态硬禁令，patterns 全部命中 target 文本才注入
 *   「# 本轮动态硬禁令」块（场景末位、模型注意力最强的位置），避免模型在长上下文里
 *   先承认规则、最后又被阶段策略带回收资或预约。
 *
 * 装配不变量：场景 manifest 按 final-check → input-guard → critical-turn-guard 排列；
 * 无需 preparation 按 block id 插缝。常驻/动态规则仍由本文件的同一张规则表驱动，
 * input-guard 则由独立的 input-security.section.ts 承载。
 *
 * turn 规则匹配语义：
 * - target=current：只匹配本轮用户输入（末尾连续 user 块）；
 * - target=combined：匹配近 12 条对话 + 本轮输入的拼接文本；
 * - target=candidate_side：近 12 条里候选人手打的字 + 真人经理手动消息 + 本轮输入。
 *   不含 Agent 自产文本，并先剥引用块、位置分享、时间后缀与加好友系统语——判断
 *   「候选人处于什么状态」的规则用它：Agent 自己发的岗位卡、被引用的卡片、POI 名称
 *   和平台系统语都不是候选人状态的证据。
 */
import { LOCATION_SHARE_MARKER_RE } from '@resolution/signal/markers';
import type { BusinessRuleLink } from '@shared-types/business-rule.types';
import { CANDIDATE_PHONE_RE } from '@resolution/candidate/phone';
import { RESTRICTED_REJECTION_MESSAGE } from '@resolution/collection';
import { buildTextPromptBlock, type PromptSection } from '../section';
import type { PromptModel } from '../../context.types';

const LOCATION_CONTEXT_PATTERN = new RegExp(
  `${LOCATION_SHARE_MARKER_RE.source}|这是我住的地方|住处|地址|附近`,
  'u',
);

/** 常驻自检项的渲染分组（GROUP_ORDER 即渲染顺序）。 */
export type FinalCheckGroup = 'meta' | 'promise_tool_consistency' | 'expression';

export type FinalCheckRule = BusinessRuleLink &
  (
    | {
        /** 规则标识，用于台账索引与排障定位。 */
        id: string;
        trigger: 'always';
        group: FinalCheckGroup;
        /** 自检 bullet 文本（渲染时加 "- " 前缀）。 */
        text: string;
      }
    | {
        id: string;
        trigger: 'turn';
        /** 匹配目标：current=本轮用户输入；combined=近邻对话+本轮输入；candidate_side=近邻对话里非 Agent 自产的原话+本轮输入。 */
        target: 'current' | 'combined' | 'candidate_side';
        /** 全部命中才触发。 */
        patterns: RegExp[];
        /** 要求本轮候选人原话也在讨论这个话题，避免旧对话持续激活。 */
        currentPattern?: RegExp;
        /** 命中后注入的禁令文本。 */
        text: string;
      }
  );

export const FINAL_CHECK_RULES: FinalCheckRule[] = [
  {
    id: 'answer_current_question_first',
    businessRule: null,
    mechanismReason: '通用执行/表达协议，具体招聘口径由业务规则维护。',
    group: 'meta',
    trigger: 'always',
    text: '是否**先回答了候选人当前最明确的问题**，没有答非所问？',
  },
  {
    id: 'obey_dynamic_red_lines_thresholds',
    businessRule: null,
    mechanismReason: '通用执行/表达协议，具体招聘口径由业务规则维护。',
    group: 'meta',
    trigger: 'always',
    text: '是否已**遵守当前动态注入的红线规则与业务阈值**（含距离上限、回复字数等）？',
  },
  {
    id: 'act_on_covering_rule_directly',
    businessRule: null,
    mechanismReason: '通用执行/表达协议，具体招聘口径由业务规则维护。',
    group: 'meta',
    trigger: 'always',
    text: '若本轮存在一条明确覆盖当前场景的红线、硬约束或工具描述硬规则，我是否**直接按该条款行动**，没有反复权衡是否调用工具或追问？',
  },
  {
    id: 'store_location_send_consistency',
    businessRule: 'GEO-02',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '若回复承诺发送门店或面试定位，本轮**是否已调用 `send_store_location`**？调用前是否先核对了面试形式：仅明确线下/到店/现场面试才允许发送面试地址；线上、AI、视频、电话面试不得发送定位；面试形式未知不得根据残留地址猜测为线下。进行中预约的面试地点与工作门店不同时，是否明确区分了两者且没有用工作门店定位替代面试定位？',
  },
  {
    id: 'future_booking_promise_grounding',
    businessRule: 'IB-04',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '若回复保证现在、任一未来日期或任一前置条件完成后可以预约，当前是否已有与该结论匹配的工具证据？`nextAction=wait_for_health_certificate` 时必须删除预约保证，只说明拿到证后需重新查询届时岗位是否在招和可约时段。',
  },
  {
    id: 'cert_flexible_job_existence',
    businessRule: 'GP-05',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '若回复判断是否存在允许先面试后补证的岗位，本轮是否已经调用 `duliday_job_list` 并逐条核对返回岗位的健康证要求？未查询前只能说明需要查询，禁止预判有或没有。',
  },
  {
    id: 'job_pool_vs_interview_group',
    businessRule: 'GP-10',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '`invite_to_group.groupPurpose="job_pool"` 只代表兼职岗位信息群：回复必须带工具返回的实际群名并说明该群用于兼职岗位信息，严禁把它说成面试群或承诺该群发送腾讯会议链接。booking 返回 `interviewGroupHandling.required=true` 时，必须明确这是两个群，并按 `_manualInterviewGroupGuide` 说明由本人接着发送邀请；禁止声称面试群邀请已经发出，也禁止出现工作人员、运营、人工、机器人或账号接管等身份切换表述。',
  },
  {
    id: 'quota_reservation_promise',
    businessRule: 'IB-02',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '回复是否包含**名额保留或未来可用性保证**？没有任何工具能锁定名额，这类承诺一律删除；只能按本轮工具结果说明当前在招情况，说明无法替门店锁定名额并建议尽快推进。',
  },
  {
    id: 'distance_number_grounding',
    businessRule: 'GEO-01',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '搜索半径只能说明本轮查询范围。若回复中出现门店距离数字，该数字**是否来自本轮工具结果的距离字段**？本轮查询没带 location、结果里没有距离数据时，必须删除距离数字（禁止凭地名印象估算）。',
  },
  {
    id: 'salary_worktime_fact_grounding',
    businessRule: 'SW-01',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '若回复中出现**结算周期（日结/周结/月结）、发薪日、阶梯薪资的计算口径（全月追溯还是超出部分）、每日工时数字、最短用工时长**等岗位薪酬/工时事实，该结论**是否能逐字对应到本轮工具返回的字段或自由文本**？工具本轮查无该岗位或未返回对应字段时，这些断言一律删除，说明需按门店口径核实，并按关键用工事实规则转人工——**禁止用通用常识或其他品牌的规则填空**。',
  },
  {
    id: 'combo_schedule_two_dimensions',
    businessRule: 'SH-01',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '候选人问组合排班并同时给出每周最多出勤天数时，回复是否把两者作为独立维度？无具体岗位与本轮岗位工具证据时，不得推断组合排班存在周出勤底线或候选人难以匹配；只说明组合排班完整满足其中一档即可，周频另看具体岗位明确要求。',
  },
  {
    id: 'health_cert_general_answer',
    businessRule: 'ID-03',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '候选人一般性询问健康证时，回复是否明确餐饮类工作一律需要食品健康证，具体需要在哪个阶段具备以具体岗位当前要求为准？保留正确的统一办证要求，但删除办理阶段分布的无证据比例结论；不得把问句写成候选人已持证或愿意办理的事实。',
  },
  {
    id: 'salary_told_before_collection',
    businessRule: 'GP-02',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '若回复在**向候选人发收资清单或推进约面**，该岗位的**薪资**在本会话是否已经向候选人说过？还没说过的，先在本条回复里补上薪资和班次（以本轮工具结果为准）再收资——不得让候选人在不知道薪资的情况下填报名信息。',
  },
  {
    id: 'time_unsuitable_clarify_first',
    businessRule: 'SH-02',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '候选人模糊表示时间不合适时，是否**先一句话澄清**：是当前**工作班次**不合适，还是已提议的**面试时间**不合适？两者解决路径不同（前者改查岗、后者改约时段），不得直接默认成换面试时间。',
  },
  {
    id: 'residency_gate_no_leak',
    businessRule: 'ID-08',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '若岗位工具包含仅供内部筛选的户籍/籍贯/地域门槛，回复是否既没有直接透露，也没有改名为门店对常驻地、居住地或所在城市的要求？需要了解位置时只可中性询问常驻城市，不得解释背后的筛选条件。',
  },
  {
    id: 'walkin_without_signup_closure',
    businessRule: 'IB-03',
    group: 'promise_tool_consistency',
    trigger: 'always',
    text: '候选人想自行到店且明确暂不报名时，回复在说明需先报名约面、否则门店无法接待后是否立即收口？删除任何附和自行到店的话术，尊重候选人暂不报名的决定并结束本轮推进。',
  },
  {
    id: 'no_internal_terms_no_nickname',
    businessRule: 'ID-01',
    group: 'expression',
    trigger: 'always',
    text: '回复是否**没有系统/后台/策略/记忆/阶段等内部表述**，也没有机械复读候选人昵称？',
  },
  {
    id: 'per_sentence_dedup',
    businessRule: null,
    mechanismReason: '通用执行/表达协议，具体招聘口径由业务规则维护。',
    group: 'expression',
    trigger: 'always',
    text: '**逐句扫描**：回复里每一句是否都在传递**本轮新信息或直接回答候选人当前问题**？删掉上轮已说过的意思和对候选人刚给的资料的复述、评价，直接回答或推进下一步。本轮只问身份、收费等简单问题时，一句直答就结束，即使同时补充了个人资料也不要顺势推进。禁止追加反问、索要位置、复述查岗结论、邀请入群或承诺通知。若本轮另有明确诉求，一并处理。',
  },
  {
    id: 'tattoo_self_report_soft_decline',
    businessRule: 'ID-08',
    trigger: 'turn',
    target: 'current',
    // 纹身默认门槛（岗位数据无字段，2026-09-08 运营裁定）：只在候选人自陈有纹身时触发；
    // 泛问"要求纹身吗"不算自陈，不触发本条也不主动宣布门槛。
    patterns: [
      /纹身|文身|刺青/u,
      // 自陈判据：主语是候选人本人/身体部位，且不是亲友（字符类排除）、不是"不能有/没有纹身"的否定句
      /(?:我|本人|身上|手上|手臂|胳膊|脖子|腿上|背上|胸口|肩上)[^，。！？!?\n朋友对象老公老婆爸妈哥姐弟妹儿女同学同事们没不无]{0,4}(?<![不没别无])(?:有|纹了|纹的|带着|做了)[^，。！？!?\n]{0,3}(?:纹身|文身|刺青)|(?<![不没别无])(?:有|纹了|带着|做了)[^，。！？!?\n]{0,3}(?:纹身|文身|刺青)[^，。！？!?\n]{0,6}(?:可以|能|行|要不要|收不收|招不招|介意|影响|没事|有问题|问题)/u,
    ],
    text: `本轮候选人自陈有纹身。**默认所有岗位不接受有纹身的候选人**（岗位数据无此字段，按默认知识执行，等同禁明说档的敏感门槛）：不得追问纹身位置/大小/能否遮盖，不得说明或暗示是因为纹身，不得再为该岗位继续收资或提交预约；只用禁明说档统一话术承接——「${RESTRICTED_REJECTION_MESSAGE}」，随后按换岗/拉群口径收口。候选人追问原因时坚持同一中性理由，禁止翻案或淡化该门槛。`,
  },
  {
    id: 'bare_number_reply_is_age_first',
    businessRule: 'ID-04',
    trigger: 'turn',
    target: 'current',
    // 候选人只回一个两位数（"17" / "19 的不要？" / "45可以吗"）：badcase q6a8yvdy 把 17 岁当成 17 点
    // 上班，l98sbqws 把 19 岁当成 19 元时薪，都在介绍过年龄门槛之后。
    patterns: [
      /^\s*(?:我)?(?:[1-6]\d)\s*(?:岁|的|可以吗|行吗|行不行|能做吗|能不能|要吗|要不要|不要|要不|可以|呢|吗|？|\?|\s)*$/u,
    ],
    text: '本轮候选人只发了一个两位数。**优先按候选人年龄理解**（刚介绍过岗位年龄要求、或问过年龄时尤其如此），不得默认成上班时间、时薪或天数；拿不准就先确认该数字是否指候选人年龄再作答。按年龄理解时对照[当前焦点岗位]的年龄范围：不符就明确说这家年龄不匹配并转推其他岗位（年龄是岗位公开硬条件，可以直说），不得继续收资或承诺可以约面。',
  },
  {
    id: 'gender_self_report_check',
    businessRule: 'ID-02',
    trigger: 'turn',
    target: 'current',
    // badcase g4lc5u0q：岗位工具结果写着"仅限女"，候选人说"我是男生"，Agent 答"男生也可以做"。
    patterns: [
      /(?<![他她它们你您])(?:我是|本人|我)(?:男|女)(?!朋友|友|儿|孩子|孩儿|人|方|士们|同学|同事)/u,
    ],
    text: '本轮候选人自陈性别。先对照[当前焦点岗位]或本会话工具结果里该岗位的性别要求：不符时直接告诉候选人这家只招另一性别、不匹配（性别是岗位公开硬条件，可以明说），并转推其他岗位或拉群，**严禁**放宽该要求、也不得继续收资或约面；岗位不限或符合时才继续推进；工具结果里没有性别字段的，不得自行断言限不限。',
  },
  {
    id: 'job_detail_missing_field_lookup',
    businessRule: 'SW-01',
    trigger: 'turn',
    target: 'current',
    patterns: [
      /日结|周结|月结|结算|发薪|工资|薪资|时薪|班次|排班|上班时间|工作时间|(?:需要|只能|想要|希望|可以)排.{0,12}\d{1,2}(?::\d{2}|点)?\s*(?:-|到|至|~|—|–)\s*\d{1,2}(?::\d{2}|点)?|包吃|工作餐|员工餐|餐补|住宿|包住|福利|年龄|学历|健康证|招聘要求|报名条件|门店地址|上班地点|工作地点|全职|兼职|小时工|暑假工|寒假工|工作内容|岗位内容|主要做什么|具体做什么|做多久|长期|短期|工期|合同期/u,
    ],
    text: '本轮候选人在追问当前岗位的具体字段。先逐项检查[当前焦点岗位]摘要是否明确包含所问字段：缺少任一字段时，必须取当前焦点岗位 jobId 调 duliday_job_list(jobIdList=[当前jobId]) 补查对应模块后再回答，严禁用综合薪资单位、岗位名、品牌常识或历史助手话术推断。薪资、结算周期/发薪日、具体福利和工作班次属于易变高风险事实，即使摘要已有也必须按 jobId 本轮实时重查。当前焦点岗位不明确时先确认门店/岗位，不得拿候选池里另一岗位代答；候选人提出工具未列出的时间窗时，严禁承诺可以协调或不会强制做到原下班时间。',
  },
  {
    id: 'schedule_constraint_precheck_first',
    businessRule: 'SH-03',
    trigger: 'turn',
    target: 'current',
    patterns: [
      /每周.{0,6}(最多|至多|只能|只).{0,4}[一二两三四五六七八九十\d]+天|做一休一|只周末|下班后|[一二两三四五六七八九十\d]+点才(?:能)?下班|现在决定不了时间|不上夜班/,
    ],
    text: '本轮候选人补充或重复了出勤/班次硬约束。最终回复在本轮工具校验前严禁确认资料已收齐、应允可安排、只作备注或承诺后续安排，也严禁继续追问身高、体重、住址、支援意愿等收资字段。必须先用 duliday_interview_precheck 或 duliday_job_list(includeWorkTime=true) 校验当前岗位；若当前岗位不明确或没有本轮工具结果，只能说明这些时间或出勤条件是硬约束、需先核对岗位匹配度，然后再询问岗位/位置用于筛选；不能基于历史助手话术断言面试截止、当前是否来得及、等待确定后再安排或资料已收好。候选人询问下班后能否面试时，须先按其可用时段核实，未校验前不能给出可约或不可约结论。',
  },
  {
    id: 'interview_date_precheck_first',
    businessRule: 'IB-10',
    trigger: 'turn',
    target: 'current',
    patterns: [
      /(?:\d{1,2}月\d{1,2}[日号]?|今天|明天|后天|下周[一二三四五六日天]?|这?周[一二三四五六日天]|周[一二三四五六日天]).{0,12}(回来)?面试.{0,8}(可以|行|方便|吗)|面试.{0,12}(?:\d{1,2}月\d{1,2}[日号]?|今天|明天|后天|下周[一二三四五六日天]?|这?周[一二三四五六日天]|周[一二三四五六日天])|(?:\d{1,2}月\d{1,2}[日号]?|今天|明天|后天|下周[一二三四五六日天]?|这?周[一二三四五六日天]|周[一二三四五六日天]).{0,8}(上午|下午|晚上|[一二两三四五六七八九十\d]+点)?.{0,8}(可以|行吗|方便|能不能)/,
    ],
    text: '本轮候选人指定了面试日期。未调用 duliday_interview_precheck(requestedDate=候选人指定日期) 前，最终回复严禁判断可约或承诺登记预约，也不要催更近日期、改成其他日期时间或继续收整套资料。若 jobId/当前岗位不明确，先确认门店/岗位，不能直接承诺该日期可约；若 job_list 没查到当前岗位，也只能先确认门店/岗位。',
  },
  {
    id: 'interview_time_only_precheck_first',
    businessRule: 'IB-10',
    trigger: 'turn',
    target: 'current',
    // CUTOFF 缺口（badcase recvhv3W5Dy24G / SCN-PREBOOK-20260511-CUTOFF）：
    // 日期在上一轮敲定（"今天可以吗"），本轮只剩裸钟点+动身/征询（"我三点过去/三点吧"）。
    // interview_date_precheck_first 要求日期词，本形态扫不到——历史里"今天可以"的说法
    // 可能已过报名截止，模型顺着旧承诺直接登记。
    // 词形边界："X点到/去"后跟数字或汉数为时段区间（"三点到五点"），不算动身。
    patterns: [
      /[一二两三四五六七八九十\d]{1,2}\s*点\s*(?:半|一刻|[0-5]?\d\s*分)?\s*(?:钟)?\s*(?:过去|过来|到店|出发|到(?![一二两三四五六七八九十\d])|去(?![一二两三四五六七八九十\d])|来得及|来|吧|可以|行|方便)/u,
    ],
    text: '本轮候选人只给了具体钟点，面试日期来自上文约定。历史对话里关于当天可约的说法都可能已过该日报名截止，严禁沿用。最终回复在本轮调用 duliday_interview_precheck（requestedDate=上文约定的那一天）之前，严禁应允该时间可约或声称已登记，也不得继续收资推进；precheck 返回 date_unavailable 或该日期不在 bookableSlots/已过 registrationDeadline 时，必须如实说明该日期约不了，并给出最近的可约时段。',
  },
  {
    id: 'health_cert_is_not_major',
    businessRule: 'ID-03',
    trigger: 'turn',
    target: 'combined',
    // 「食品健康证」是证件名不是专业词：岗位卡每张都带「入职前办食品健康证」，不排除会逢卡必中。
    patterns: [/健康证/, /专业|食品(?!健康证)|新媒体|填写错误/],
    currentPattern: /健康证|专业|新媒体|填写错误/,
    text: '本轮涉及健康证和专业筛选。健康证只代表证件，不代表候选人的专业；即使历史助手说过专业不符，也不能凭持有健康证推断专业。仅在该岗位确有专业限制且专业尚未确认时询问实际专业。不得据健康证拒绝预约或复述未经核实的专业不符结论。',
  },
  {
    id: 'post_interview_no_rebook',
    businessRule: 'HO-03',
    trigger: 'turn',
    // 只认候选人与真人经理的原话：词表里的「入职/通过了/培训」同样出现在 Agent 岗位卡
    // （入职前办食品健康证）、加好友系统语（我通过了你的联系人验证请求）和位置分享 POI 名里，
    // 按 combined 匹配会把未约面的新候选人判成面试后状态（chat 6aaf831ece406a6aee0617f7）。
    target: 'candidate_side',
    // 2026-09-16（生产 chat 6a9f7db6ce406a6aee13b137）：补结果追问形态。模型从 [当前预约信息]
    // 读到"面试成功"后自行播报通过并编造"去店里报到"，候选人未入职到店白干。只管通过后咨询，
    // 预约成功后的面试前提醒不在此列。
    patterns: [
      /已面试|面试通过|通过了|入职|报到|培训|店长.{0,8}联系|只能一家店|选[^，。！？\n]{0,8}店|先去[^，。！？\n]{0,8}面试|面试结果|过了吗|过了没|通过没|录取|录用/,
    ],
    text: '近邻上下文显示候选人已在面试/结果追问/入职/只能保留一家店/门店已联系的跟进状态。最终回复严禁重新征询面试日期、重新收资、重新预约或继续推荐。面试结束之后的环节不归你：面试结果只能由真人告知（任何工单或岗位信息都不算你知道），入职对接（报到、入职、上岗、培训、手续、到店安排）只能由真人安排；工单字段和岗位数据都不构成你作答的依据，不作答、不安排、不推测，一律 request_handoff（interview_result_inquiry / onboarding_paperwork）。预约成功后由你主动发出的面试前提醒不受本条限制。若无 active case，也只能说让同事确认。',
  },
  {
    id: 'submitted_form_no_refill',
    businessRule: 'IB-08',
    trigger: 'turn',
    target: 'current',
    patterns: [
      CANDIDATE_PHONE_RE,
      /大专|本科|中专|高中|学历|年龄|岁|时间|周[一二三四五六日天]|下午|上午/,
    ],
    text: '本轮候选人已经提交了报名/预约资料。最终回复必须先确认已收到姓名、电话、年龄、学历、面试时间等已给字段；候选人给出的日期时间必须原样承接，严禁擅自更改。严禁让候选人重填整套模板，也严禁重新索取住址、区域或回到附近岗位查询入口。若当前岗位缺失，只能确认报名岗位/门店，不要改问住址。',
  },
  {
    id: 'salary_account_no_fabricated_policy',
    businessRule: 'SW-06',
    trigger: 'turn',
    target: 'combined',
    patterns: [/银行卡|工资|扣税|税务|本人卡|别人卡|房贷|起诉|没几块钱|没啥税/],
    // 2026-09-22 运营口径 O10：工资只发本人银行卡是平台统一规则，允许明确说"必须是本人银行卡"；
    // 原封禁"必须/一定"与运营口径直接冲突，已去掉。保留禁止编造走账流程、禁止推给门店变通。
    text: '本轮在讨论银行卡/税务/发薪主体。工资只发候选人本人银行卡是平台统一规则，可以明确说明没有本人银行卡就无法发薪。除此之外，若没有本轮工具或明确岗位规则，最终回复严禁编造走账流程和理由，也严禁把问题推给门店或暗示可到店协商变通。候选人因银行卡被冻结、被起诉、房贷断供等异常无法用本人卡收薪时，不得自行给方案，必须当轮 request_handoff(reasonCode="personal_pay_attendance")——这是候选人个人账务，不是岗位数据缺口，不走 salary_admin_inquiry、不传 missingJobInfo；最终回复不要反问岗位或门店，不要转回岗位推荐，也不要继续强推约面。',
  },
  {
    id: 'location_reference_needs_grounding',
    businessRule: 'GEO-01',
    trigger: 'turn',
    target: 'combined',
    patterns: [LOCATION_CONTEXT_PATTERN],
    text: '近邻上下文包含位置线索。若最终回复要引用具体推荐，必须写清门店名或地址，并且事实来自本轮 duliday_job_list、当前焦点岗位或当前预约信息。若历史推荐只有品牌/距离/薪资而缺门店/地址，不能继续用模糊指代承接，必须重新查岗或先补清门店/地址。',
  },
];

const GROUP_TITLES: Record<FinalCheckGroup, string> = {
  meta: '普适元规则',
  promise_tool_consistency: '承诺-工具一致性（说出口的事必须真发生）',
  expression: '表达自检',
};

const GROUP_ORDER: readonly FinalCheckGroup[] = ['meta', 'promise_tool_consistency', 'expression'];

function renderAlwaysChecklist(): string {
  const parts = [
    '# 发送前自检（全部需通过）',
    '发出回复前按以下顺序自检；任一项未通过都需先修改再发。自检只在内心完成，自检过程和结论不写进回复。',
  ];
  for (const group of GROUP_ORDER) {
    const bullets = FINAL_CHECK_RULES.filter(
      (rule) => rule.trigger === 'always' && rule.group === group,
    ).map((rule) => `- ${rule.text}`);
    parts.push(`## ${GROUP_TITLES[group]}\n\n${bullets.join('\n')}`);
  }
  return parts.join('\n\n');
}

/** 常驻自检块是纯静态文本，模块加载时渲染一次（跨轮字节相等由 context.service.spec 断言）。 */
const ALWAYS_CHECKLIST = renderAlwaysChecklist();

/**
 * 常驻发送前自检（recitation）。动态输入安全和关键轮禁令由后续显式 section 承载。
 */
export class FinalCheckSection implements PromptSection {
  readonly id = 'final-check';
  readonly domain = 'teaching' as const;
  readonly slot = 'final-recitation' as const;
  readonly dynamic = false;

  build() {
    return buildTextPromptBlock(this, ALWAYS_CHECKLIST);
  }
}

/** 本轮规则命中才出现的动态硬禁令；与 FinalCheckSection 共用 FINAL_CHECK_RULES。 */
export class CriticalTurnGuardSection implements PromptSection {
  readonly id = 'critical-turn-guard';
  readonly domain = 'teaching' as const;
  readonly slot = 'critical-guard' as const;
  readonly dynamic = true;

  build(model: PromptModel) {
    const guards = model.criticalTurnInstructions;
    return buildTextPromptBlock(
      this,
      guards.length > 0
        ? `# 本轮动态硬禁令\n${guards.map((guard) => `- ${guard}`).join('\n')}`
        : '',
    );
  }
}
