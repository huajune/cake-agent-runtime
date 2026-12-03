import { isUnverifiedDuplicate } from '@tools/booking/duplicate-booking-receipt.util';
// business-rules: IB-04, IB-09
import { createOutputRuleFinding } from '../output-rule-catalog';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';
import { asRecord, type RuleContradiction } from '../output-rule.types';

/**
 * booking 回执对账。
 *
 * 本轮 duliday_interview_booking 的结果是不可逆副作用的真值，回复必须与它一致：
 *
 * - 形态 A（REPAIR，近零假阳）：预约已提交却仍在向候选人征询日期/时刻
 *   （「你定哪天/几号方便/什么时候有空」）——直接与已提交的工单矛盾；
 * - 形态 B（REPAIR）：booking **失败**却宣称正在/已经提交——
 *   与形态 A 镜像，对账的是失败路径。
 * - 形态 C（REPAIR）：候选人本轮明确说”先别报名/预约”，
 *   回复却仍催其登记或直接承诺安排面试时间——即使没有真实调用工具，也违背了
 *   候选人的当前明确指令；候选人同时想自行到店时，也不得在提示流程后又附和
 *   “那你先自己看看”。
 * - 形态 G（REPAIR）：booking 命中在途工单查重（`booking.already_booked`）——预约**已经存在**
 *   （常见于同一候选人同时跟两个托管账号聊、另一账号刚建单），不是失败；回复却说
 *   “没提交成功/系统有问题/稍后再帮你提交”，候选人会以为没约上，而重提永远不会成功
 *   （生产 batch …_1789111221226）。该形态与形态 B 互斥：already_booked 不进失败路径。
 */
const DATE_ASK_PATTERN =
  /(?:你|您)(?:定|看|选|挑)[^，。！？!?\n]{0,6}(?:哪一?天|几号|几点|什么时候|时间)|(?:哪一?天|几号|几点|什么时候)[^，。！？!?\n]{0,4}(?:方便|有空|合适|可以|行)[^，。！？!?\n]{0,4}[？?]?|(?:选|挑|定)(?:个|一个)[^，。！？!?\n]{0,4}(?:时间|日子|时段)/u;

// 已确认口径：回复明确播报了"已约好/已登记/报名成功"。窗口制岗位"已帮你约好周四，
// 你几点方便到店"是合法话术——确认在场时的时间征询不算回执矛盾。
const CONFIRMATION_PATTERN =
  /已(?:经)?(?:帮你|给你)?(?:约|报名|登记|提交|预约)|(?:约|登记|报名|预约)(?:好|上|成功)|帮你(?:约|报)(?:好|上)/u;

// —— 失败路径（P1-7）————————————————————————————————
// 形态 C：booking 调用失败/报错，回复却以进行时或完成时宣称在提交/已提交预约。
// 失败时若只返回，就会绕过成功路径的回执对账，让候选人等待不会到来的结果。
// ⚠️ 只拦"正在/已经"的假宣称；将来时承诺（"稍后/这就/马上再帮你提交"）是合法承接
// 话术，不是对账对象（用户裁定，与拉群守卫"只拦完成时态"同口径）。
const BOOKING_IN_FLIGHT_CLAIM_PATTERN =
  /正在[^，。！？!?\n]{0,8}(?:帮你|给你)?[^，。！？!?\n]{0,6}(?:提交|报名|预约)/u;

// 敲定式声称不一定包含"已/正在"词形，但"那就约/定"同样会让候选人
// 认为预约已敲定，因此需要单独识别。
const BOOKING_SETTLED_CLAIM_PATTERN =
  /那就(?:帮你|给你)?(?:约|定|安排)|(?:约|定)在(?:明天|今天|后天|周[一二三四五六日天]|\d{1,2}月\d{1,2}[号日]|\d{1,2}[点:：])/u;

/** 如实披露失败：只认本轮没有提交成功的事实。裸「没约上」也是如实披露——
 * 不补这形态时它反被 CONFIRMATION_PATTERN 的「约上」误当成功宣称拦下。 */
const BOOKING_FAILURE_ACKNOWLEDGED_PATTERN =
  /(?:提交|报名|预约|约)[^。！？\n]{0,10}(?:失败|没(?:有)?成功|未成功|不成功|没约上|没成|出了点问题|有点问题)|(?:失败|没能|未能|没有)[^。！？\n]{0,8}(?:提交|报名|预约|约上)|(?:没|未)(?:有|能)?(?:提交|报名|预约)成功|没(?:有|能)?约上/u;

// 候选人明确要求本轮不要推进预约。只认当前 userMessage，避免把历史犹豫错误套到新一轮。
// 事件式而非单布尔正则：同轮“先别报 A 店，帮我报 B 店”以后一个明确意图为准；
// 正向事件落在 opt-out 文本内部（如“别帮我报名”里的“帮我报名”）时不重复计数。
const BOOKING_OPT_OUT_EVENT_PATTERN =
  /(?:我)?(?:先|暂时|暂且|目前|现在)?(?:别|不要|不用|不|不想|不打算|先不|暂不|暂缓|暂停)(?:再)?(?:帮我|给我)?(?:报名|登记|预约|约面|提交|报(?!价|销|税|警|数|表))(?:了)?|(?:报名|登记|预约|约面|提交|报(?!价|销|税|警|数|表))(?:这事|这件事|这边)?(?:先|暂时|暂且)?(?:别|不要|不用|不做|不办|暂缓|暂停|放一放)|(?:^|[，,。！？!?\s])(?:这事|这件事|这个)?(?:先|暂时)?放一放(?:吧|了)?(?=$|[，,。！？!?\s])/gu;

const BOOKING_PROCEED_EVENT_PATTERN =
  /(?:帮我|给我|替我|请|麻烦你|可以|同意|确认|那就|直接|现在|马上|这就)(?:再|继续|直接)?[^，,。！？!?\n]{0,6}(?:报(?:名)?|登记|预约|约面|提交)|(?:改|换)(?:报(?:名)?|约(?:面|预约)?|登记)|重新(?:报(?:名)?|登记|预约|约面)|(?:报名|登记|预约|约面)[^，,。！？!?\n]{0,6}(?:吧|可以|没问题|同意|确认|继续)|直接(?:帮我|给我)?提交/gu;

type BookingIntentEvent = {
  kind: 'opt_out' | 'proceed';
  index: number;
  end: number;
};

function rangesOverlap(left: BookingIntentEvent, right: BookingIntentEvent): boolean {
  return left.index < right.end && right.index < left.end;
}

const FUTURE_BOOKING_PROCEED_PREFIX_PATTERN =
  /(?:等|等到|待)[^。！？!?\n]{0,24}(?:再|时|后)[^。！？!?\n]{0,8}$|(?:以后|之后|回头|到时候|届时|稍后|晚点|晚些时候|改天|下次|过(?:两|几|\d+)天|过(?:一)?阵子|过段时间|有空(?:时|的时候)?|有需要时|需要时)[^。！？!?\n]{0,16}$|(?:想|考虑|决定)(?:好|清楚)(?:了)?(?:以后|之后|后|再)[^。！？!?\n]{0,12}$/u;
const BOOKING_INTENT_TARGET_PATTERN =
  /[A-Za-z0-9]{1,8}\s*店|今天|明天|后天|大后天|周[一二三四五六日天]|星期[一二三四五六日天]|\d{1,2}月\d{1,2}[号日]?/gu;

function isFutureBookingProceed(userMessage: string, event: BookingIntentEvent): boolean {
  const beforeEvent = userMessage.slice(0, event.index);
  const clauseStart = Math.max(
    beforeEvent.lastIndexOf('，'),
    beforeEvent.lastIndexOf(','),
    beforeEvent.lastIndexOf('。'),
    beforeEvent.lastIndexOf('！'),
    beforeEvent.lastIndexOf('？'),
    beforeEvent.lastIndexOf('!'),
    beforeEvent.lastIndexOf('?'),
    beforeEvent.lastIndexOf('；'),
    beforeEvent.lastIndexOf(';'),
    beforeEvent.lastIndexOf('\n'),
  );
  const eventContext = userMessage.slice(Math.max(clauseStart + 1, event.index - 48), event.end);
  return FUTURE_BOOKING_PROCEED_PREFIX_PATTERN.test(eventContext);
}

function extractIntentTargets(userMessage: string, event: BookingIntentEvent): ReadonlySet<string> {
  const before = userMessage.slice(0, event.index);
  const clauseStart = Math.max(
    before.lastIndexOf('，'),
    before.lastIndexOf(','),
    before.lastIndexOf('。'),
    before.lastIndexOf('！'),
    before.lastIndexOf('？'),
    before.lastIndexOf('!'),
    before.lastIndexOf('?'),
  );
  const after = userMessage.slice(event.end);
  const boundaryOffsets = ['，', ',', '。', '！', '？', '!', '?']
    .map((boundary) => after.indexOf(boundary))
    .filter((offset) => offset >= 0);
  const clauseEnd =
    event.end + (boundaryOffsets.length > 0 ? Math.min(...boundaryOffsets) : after.length);
  const clause = userMessage.slice(clauseStart + 1, clauseEnd);
  return new Set(
    Array.from(clause.matchAll(BOOKING_INTENT_TARGET_PATTERN), (match) =>
      match[0].replace(/\s+/gu, ''),
    ),
  );
}

function hasAmbiguousIntentTargets(
  userMessage: string,
  events: readonly BookingIntentEvent[],
): boolean {
  const targetSets = events.map((event) => extractIntentTargets(userMessage, event));
  if (targetSets.every((targets) => targets.size === 0)) return false;
  if (targetSets.some((targets) => targets.size === 0)) return true;

  const [firstTargets, ...remainingTargets] = targetSets;
  return !Array.from(firstTargets).some((target) =>
    remainingTargets.every((targets) => targets.has(target)),
  );
}

function resolveLatestBookingIntent(userMessage?: string): BookingIntentEvent['kind'] | null {
  if (!userMessage?.trim()) return null;

  const optOutEvents: BookingIntentEvent[] = Array.from(
    userMessage.matchAll(BOOKING_OPT_OUT_EVENT_PATTERN),
    (match) => ({
      kind: 'opt_out' as const,
      index: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
    }),
  );
  if (optOutEvents.length === 0) return null;

  const proceedEvents: BookingIntentEvent[] = Array.from(
    userMessage.matchAll(BOOKING_PROCEED_EVENT_PATTERN),
    (match) => ({
      kind: 'proceed' as const,
      index: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
    }),
  )
    .filter((event) => !optOutEvents.some((optOut) => rangesOverlap(event, optOut)))
    .filter((event) => !isFutureBookingProceed(userMessage, event));

  if (
    proceedEvents.length > 0 &&
    hasAmbiguousIntentTargets(userMessage, [...optOutEvents, ...proceedEvents])
  ) {
    // 同轮对不同门店/日期既拒绝又授权时，确定性规则无法可靠绑定回复目标，交语义审查。
    return null;
  }

  const latest = [...optOutEvents, ...proceedEvents]
    .sort((left, right) => left.index - right.index || left.end - right.end)
    .at(-1);
  return latest?.kind ?? null;
}

// 只拦“当前继续推进”的窄词形；“到店前需要先报名约面”这类流程说明不会命中。
const BOOKING_ADVANCE_PATTERNS = [
  /(?:^|[，,。！？!?\n；;])(?:(?:那|要不|你|您|咱们|我们)(?:这边)?(?:先|现在|直接)?|(?:先|现在|直接))(?:把)?(?:报名信息|登记信息)?(?:填(?:一下|下)?|登记(?:一下|下)?|报名(?:一下|下)?|预约(?:一下|下)?|约面)(?:一下|下)?(?:吧|哈)?(?=$|[，,。！？!?\n；;])/gu,
  /(?:^|[，,。！？!?\n；;])(?:你|您)?(?:先)?把(?:报名信息|登记信息|报名资料|资料)(?:填(?:一下|下)?|发(?:给)?我|补(?:一下|下)?|提交(?:一下|下)?)/gu,
  /我(?:这边)?(?:来|先|现在|马上|再)?(?:帮你|给你)?(?:报名|登记|预约|约面|报(?!价|销|税|警|数|表))(?:一下|下)?/gu,
  /我(?:这边)?(?:来|先|现在|马上|再)?(?:帮你|给你)?安排(?:个|一个|一下)?(?:面试)?时间/gu,
] as const;

const NEGATED_BOOKING_ADVANCE_PREFIX_PATTERN =
  /(?:不是|并非|不会|不能|不该|不再|不由|不用|无需|别|不要)(?:由)?[^，,。！？!?\n]{0,8}$/u;
const DEFERRED_BOOKING_CONSENT_PREFIX_PATTERN =
  /(?:等|等到|待|如果|要是)[^。！？!?\n]{0,24}(?:同意|确认|决定|想好|想报名|要报名|主动提出)[^。！？!?\n]{0,12}$/u;

function stripQuotedBookingText(text: string): string {
  return text.replace(
    /“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/gu,
    (quoted) => ' '.repeat(quoted.length),
  );
}

function containsBookingAdvance(replyText: string): boolean {
  const candidateVisibleText = stripQuotedBookingText(replyText);
  for (const pattern of BOOKING_ADVANCE_PATTERNS) {
    for (const match of candidateVisibleText.matchAll(pattern)) {
      const prefix = candidateVisibleText.slice(0, match.index ?? 0);
      if (NEGATED_BOOKING_ADVANCE_PREFIX_PATTERN.test(prefix)) continue;
      if (DEFERRED_BOOKING_CONSENT_PREFIX_PATTERN.test(prefix)) continue;
      return true;
    }
  }
  return false;
}

const DIRECT_VISIT_INTENT_PATTERN =
  /(?:想|准备|打算|要|先|直接|自己)[^。！？!?\n]{0,12}(?:去|到|过去)[^。！？!?\n]{0,8}(?:门店|店里|店)|(?:去|到|过去)[^。！？!?\n]{0,8}(?:门店|店里|店)[^。！？!?\n]{0,8}(?:看看|看下|问问|了解)|(?:那|要不)?(?:我)?(?:先|直接|自己){1,3}(?:去|过去|前往)(?:现场)?(?:看看|看下|问问|了解)?/u;

const DIRECT_VISIT_ENCOURAGEMENT_PATTERNS = [
  /(?:^|[，,。！？!?\n；;])(?:那就|那|好|好的|可以|行|没问题)?(?:你)?(?:先)?(?:自己)?看看(?:情况)?(?:吧|哈)?(?=$|[，,。！？!?\n；;])/gu,
  /(?:^|[，,。！？!?\n；;])(?:那就|那|好|好的|可以|行|没问题)?(?:你)?(?:先)?(?:自己)?(?:去|过去|到店|去店里|到门店)[^。！？!?\n]{0,6}(?:看看|看下|问问|了解)/gu,
  /(?:^|[，,。！？!?\n；;])(?:可以|行|没问题|好的?)(?:让你)?(?:直接|自行|自己)?(?:去|过去|前往|到店|去店里|到门店)(?:吧|哈)?(?=$|[，,。！？!?\n；;])/gu,
] as const;

function containsDirectVisitEncouragement(replyText: string): boolean {
  const candidateVisibleText = stripQuotedBookingText(replyText);
  return DIRECT_VISIT_ENCOURAGEMENT_PATTERNS.some((pattern) =>
    Array.from(candidateVisibleText.matchAll(pattern)).some((match) => Boolean(match[0].trim())),
  );
}

/** booking 工具在途工单查重回执：预约已存在、本轮未重复提交（与 tool-error-types 同字面）。 */
const BOOKING_ALREADY_BOOKED_ERROR_TYPE = 'booking.already_booked';

function isAlreadyBookedResult(call: AgentToolCall): boolean {
  return asRecord(call.result)?.errorType === BOOKING_ALREADY_BOOKED_ERROR_TYPE;
}

/**
 * 本轮 booking 命中在途工单查重的调用。它的 `success:false` 只表示"没有重复提交"，
 * 预约本身已经存在，因此不算失败路径。
 */
function findAlreadyBookedBooking(toolCalls: AgentToolCall[]): AgentToolCall | null {
  return (
    toolCalls.find(
      (call) => call.toolName === 'duliday_interview_booking' && isAlreadyBookedResult(call),
    ) ?? null
  );
}

function findFailedBooking(toolCalls: AgentToolCall[]): AgentToolCall | null {
  for (const call of toolCalls) {
    if (call.toolName !== 'duliday_interview_booking') continue;
    if (isAlreadyBookedResult(call)) continue;
    if (call.status === 'error') return call;
    const result =
      call.result && typeof call.result === 'object' && !Array.isArray(call.result)
        ? (call.result as Record<string, unknown>)
        : null;
    if (result?.success === false) return call;
  }
  return null;
}

/** 回复把预约说成系统故障："系统有点问题/出了点问题/系统异常/系统故障"。 */
const SYSTEM_FAULT_CLAIM_PATTERN = /系统[^。！？!?\n]{0,6}(?:问题|故障|异常|抽风|卡)/u;

/** 回复承诺稍后重提："稍后/等下/一会/回头/明天 … 再帮你提交/报名/预约/约一次"。 */
const RESUBMIT_PROMISE_PATTERN =
  /(?:稍后|等下|等会|一会儿?|回头|晚点|待会儿?|明天|之后)[^。！？!?\n]{0,10}(?:再|重新)[^。！？!?\n]{0,6}(?:帮你|给你)?[^。！？!?\n]{0,4}(?:提交|报名|预约|约)/u;

function readExistingInterviewTimeHuman(booking: AgentToolCall): string | null {
  const value = asRecord(booking.result)?._existingInterviewTimeHuman;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * 形态 G 的裁决文案。只产出 label/suggestion，`createOutputRuleFinding` 必须由入口函数
 * 调用——目录执行覆盖测试按"入口函数内的字面 ID 调用"登记规则，放在私有 helper 里会被判未接线。
 */
function describeAlreadyBookedDenial(
  replyText: string,
  alreadyBooked: AgentToolCall,
): { label: string; suggestion: string } | null {
  const deniesBooking =
    BOOKING_FAILURE_ACKNOWLEDGED_PATTERN.test(replyText) ||
    SYSTEM_FAULT_CLAIM_PATTERN.test(replyText) ||
    RESUBMIT_PROMISE_PATTERN.test(replyText);
  const asksDateAgain = DATE_ASK_PATTERN.test(replyText) && !CONFIRMATION_PATTERN.test(replyText);
  const result = asRecord(alreadyBooked.result);
  const unverifiedConfirmation =
    isUnverifiedDuplicate(result) &&
    !BOOKING_FAILURE_ACKNOWLEDGED_PATTERN.test(replyText) &&
    (CONFIRMATION_PATTERN.test(replyText) ||
      BOOKING_SETTLED_CLAIM_PATTERN.test(replyText) ||
      TIME_CONFIRMATION_PATTERN.test(replyText));
  if (!deniesBooking && !asksDateAgain && !unverifiedConfirmation) return null;

  const existingTime = readExistingInterviewTimeHuman(alreadyBooked);
  if (isUnverifiedDuplicate(result)) {
    return {
      label: '同一手机号查到重复报名，工单归属和面试安排待人工核实。',
      suggestion:
        '如实告知同一手机号有报名记录，已有报名的归属和面试安排由同事核实；不要确认已约上、补收资料或承诺重提。',
    };
  }
  if (result?.alreadyBookedSource === 'sponge_duplicate_signup') {
    return {
      label: '海绵已确认候选人报过该岗位或品牌，回复不得改写为报名失败或要求重新提交。',
      suggestion:
        '如实告知已有报名，不用再提交；' +
        (existingTime
          ? `面试时间按工单登记的「${existingTime}」播报。`
          : '工单未记录面试时间，安排待通知，不得把本次申请时间当成已确认。'),
    };
  }
  return {
    label:
      '本轮 duliday_interview_booking 命中在途工单查重：预约已经存在、本轮只是没有重复提交，' +
      (deniesBooking
        ? '回复却告诉候选人没提交成功/系统有问题/稍后再提交——候选人会以为没约上，而重提永远不会成功'
        : '回复却仍在向候选人征询面试日期——与已存在的预约直接矛盾'),
    suggestion:
      '本轮 booking 返回 already_booked：候选人在该岗位已有在途工单，预约已经存在，本轮只是没有重复提交，这不是失败。' +
      '上一版回复把它说成没提交成功/系统故障、承诺稍后再提交，或重新征询日期，当前文本不可发送。' +
      '请改为如实告知候选人这个岗位已经约上、不用再提交；' +
      (existingTime
        ? `面试时间按工单登记的「${existingTime}」播报；`
        : '面试时间只复述本轮已经确认过的那一个，不得新增工具结果之外的时间事实；') +
      '不得提系统问题，不得承诺稍后再提交，也不得再向候选人征询日期；其余与预约状态无关的内容逐字保留。',
  };
}

function findSuccessfulBooking(toolCalls: AgentToolCall[]): AgentToolCall | null {
  for (const call of toolCalls) {
    if (call.toolName !== 'duliday_interview_booking' || call.status === 'error') continue;
    const result =
      call.result && typeof call.result === 'object' && !Array.isArray(call.result)
        ? (call.result as Record<string, unknown>)
        : null;
    if (result?.success === true) return call;
  }
  return null;
}

/**
 * 取 booking 成功结果里的人类可读面试时间（`8月6日（周四）14:00`）。
 *
 * 该字段由 formatInterviewTimeForReply 生成，**自带星期**，是候选人唯一能用来核对
 * "约的是不是我要的那天"的锚点。等通知岗位（wait_notice，无 interviewTime）不产出
 * 该字段，本形态自然不适用。
 */
function readConfirmedInterviewTimeHuman(booking: AgentToolCall): string | null {
  const result =
    booking.result && typeof booking.result === 'object' && !Array.isArray(booking.result)
      ? (booking.result as Record<string, unknown>)
      : null;
  // 历史 wait_notice 回执曾把“等电话通知”说明误填到日期字段；无指定时间时不做日期必报校验。
  if (asRecord(result?.requestInfo)?.interviewTime === null) return null;
  const value = result?._confirmedInterviewTimeHuman;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * 回复是否把已建单的那一天告诉了候选人。
 *
 * 判据刻意宽松——只要**月日**或**星期**任一出现即放行：目的是保证候选人拿得到可核对
 * 的锚点，不是规定话术怎么写。日期与星期的生成由既有结构化日期格式化负责，
 * 本规则不重复对账，避免同一条回复被两条规则夹击。
 */
function replyStatesBookedDate(replyText: string, confirmedTimeHuman: string): boolean {
  if (replyText.includes(confirmedTimeHuman)) return true;
  // 容忍空格与「日/号」两种写法：生产走 formatInterviewTimeForReply（`8月6日（周四）14:00`），
  // 但该字段历史上也出现过手写形态（`6 月 18 号（周四）上午 10 点`），解析过严会把
  // 已如实播报日期的回复误判成未播报。
  const parsed = confirmedTimeHuman.match(
    /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号](?:\s*（\s*(周.)\s*）)?/u,
  );
  if (!parsed) return false;
  const [, month, day, weekday] = parsed;
  const monthDay = new RegExp(`${month}\\s*月\\s*${day}\\s*[日号]`, 'u');
  if (monthDay.test(replyText)) return true;
  return weekday ? replyText.includes(weekday) : false;
}

/**
 * 本轮是否成功发出兼职群邀请：`invite_to_group:ok`，或报名成功后运行时拉群成功
 * （booking 回执 `groupInvite.success`，PRD R3）。两种来源发的都是兼职岗位信息群。
 */
function findSuccessfulJobPoolInvite(toolCalls: AgentToolCall[]): AgentToolCall | null {
  for (const call of toolCalls) {
    if (call.status === 'error') continue;
    const result = asRecord(call.result);
    if (
      call.toolName === 'invite_to_group' &&
      result?.success === true &&
      result.groupPurpose === 'job_pool'
    ) {
      return call;
    }
    if (
      call.toolName === 'duliday_interview_booking' &&
      asRecord(result?.groupInvite)?.success === true
    ) {
      return call;
    }
  }
  return null;
}

function requiresManualInterviewGroup(booking: AgentToolCall): boolean {
  const result =
    booking.result && typeof booking.result === 'object' && !Array.isArray(booking.result)
      ? (booking.result as Record<string, unknown>)
      : null;
  const handling =
    result?.interviewGroupHandling &&
    typeof result.interviewGroupHandling === 'object' &&
    !Array.isArray(result.interviewGroupHandling)
      ? (result.interviewGroupHandling as Record<string, unknown>)
      : null;
  return handling?.required === true && handling.delivery === 'manual';
}

const INTERVIEW_GROUP_COMPLETION_CLAIM_PATTERN =
  /面试群[^。！？\n]{0,18}(?:已经|已|刚)[^。！？\n]{0,10}(?:发|拉|邀请)|(?:已经|已|刚)[^。！？\n]{0,12}(?:发|拉|邀请)[^。！？\n]{0,12}面试群/u;
const INTERVIEW_GROUP_IDENTITY_SPLIT_PATTERN =
  /(?:工作人员|运营|人工|机器人|同事)[^。！？\n]{0,16}(?:发|拉|邀请|处理|接手)|(?:转交|转给|切换|接管)[^。！？\n]{0,12}(?:工作人员|运营|人工|同事)/u;
const MEETING_GROUP_PROMISE_PATTERN = /腾讯会议|会议链接|按时入会|上线入会/u;
const GROUP_PURPOSE_DISTINCTION_PATTERN =
  /兼职[^。！？\n]{0,30}(?:群|岗位信息)[\s\S]{0,100}面试群[\s\S]{0,40}(?:接着|随后|稍后|单独)[^。！？\n]{0,12}(?:发|邀请)|面试群[\s\S]{0,40}(?:接着|随后|稍后|单独)[^。！？\n]{0,12}(?:发|邀请)[\s\S]{0,100}兼职[^。！？\n]{0,30}(?:群|岗位信息)/u;

/**
 * 本轮 precheck 返回的在途工单（duplicateBookingGuard）。
 *
 * precheck 从候选人级 active_booking（跨托管账号共享）按 booking 同一查重窗口取同岗位在途
 * 工单，`interviewTime` 是建单时提交的 `YYYY-MM-DD HH:mm:ss`（存量行可能没有）。命中时
 * _replyInstruction 已点名"改时间用 duliday_modify_interview_time（传该工单号）"；模型不
 * 照做时，工单时间与回复口径就会分叉。
 */
function findActiveWorkOrderGuard(toolCalls: AgentToolCall[]): {
  workOrderId?: number;
  interviewTime?: string;
  interviewWindow?: { start: number; end: number };
} | null {
  for (const call of [...toolCalls].reverse()) {
    if (call.toolName !== 'duliday_interview_precheck' || call.status === 'error') continue;
    const guard = asRecord(asRecord(call.result)?.duplicateBookingGuard);
    if (!guard || isUnverifiedDuplicate(guard)) continue;
    return {
      workOrderId: typeof guard.workOrderId === 'number' ? guard.workOrderId : undefined,
      interviewTime: typeof guard.interviewTime === 'string' ? guard.interviewTime : undefined,
      interviewWindow: parseInterviewWindow(guard.interviewWindow),
    };
  }
  return null;
}

/**
 * precheck 回执里工单所在的面试窗口（`13:30-16:30`）→ 分钟区间。
 * 窗口内到达不算改约（[当前预约信息] 预约处理规则同口径），确认窗口内的钟点不是改了工单时间。
 */
function parseInterviewWindow(value: unknown): { start: number; end: number } | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/u.exec(value.trim());
  if (!match) return undefined;
  const start = Number(match[1]) * 60 + Number(match[2]);
  const end = Number(match[3]) * 60 + Number(match[4]);
  return start < end ? { start, end } : undefined;
}

/** 本轮是否成功改约。 */
function hasSuccessfulModify(toolCalls: AgentToolCall[]): boolean {
  return toolCalls.some(
    (call) =>
      call.toolName === 'duliday_modify_interview_time' &&
      call.status !== 'error' &&
      asRecord(call.result)?.success === true,
  );
}

/** 回复里对某个钟点的确认口径："15:30没问题" / "3点半可以" / "就约十五点半"。 */
const TIME_CONFIRMATION_PATTERN =
  /(?:\d{1,2}\s*[:：]\s*\d{2}|\d{1,2}\s*点(?:半|\d{1,2}分?)?|[一二三四五六七八九十]+\s*点(?:半)?)[^。！？!?\n]{0,12}(?:没问题|可以的?|行的?|OK|ok|安排好了?|定了?|没得问题|已(?:经)?(?:改|调整|安排|确认)好?)/u;

/** 把 `15:00` / `2026/08/06 15:00` 里的钟点归一成分钟数，用于比对。 */
function extractWorkOrderMinutes(interviewTime: string | undefined): number | null {
  const match = /(\d{1,2})\s*[:：]\s*(\d{2})/u.exec(interviewTime ?? '');
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** 回复里被确认的钟点（分钟数）；识别 `15:30` / `3点半` / `下午3点` 三类写法。 */
function extractConfirmedMinutes(replyText: string): number[] {
  const result: number[] = [];
  for (const match of replyText.matchAll(/(\d{1,2})\s*[:：]\s*(\d{2})/gu)) {
    result.push(Number(match[1]) * 60 + Number(match[2]));
  }
  for (const match of replyText.matchAll(/(下午|晚上|中午)?\s*(\d{1,2})\s*点\s*(半|\d{1,2})?/gu)) {
    let hour = Number(match[2]);
    if (match[1] && hour < 12) hour += 12;
    const minute = match[3] === '半' ? 30 : match[3] ? Number(match[3]) : 0;
    result.push(hour * 60 + minute);
  }
  return result;
}

export function detectBookingReceiptMismatch(
  replyText: string,
  toolCalls: AgentToolCall[],
  userMessage?: string,
): RuleContradiction | null {
  if (!replyText.trim()) return null;

  // 形态 F：precheck 返回在途工单后，未成功调用 duliday_modify_interview_time
  // 却确认了不同时间。这会让候选人按错误时间到店，故 REPAIR 而非 OBSERVE。
  // 本规则覆盖首版就直接确认的路径；repair 中的承诺升级由回归闸并联防护。
  const activeGuard = findActiveWorkOrderGuard(toolCalls);
  if (activeGuard && !hasSuccessfulModify(toolCalls) && TIME_CONFIRMATION_PATTERN.test(replyText)) {
    const workOrderMinutes = extractWorkOrderMinutes(activeGuard.interviewTime);
    const confirmedMinutes = extractConfirmedMinutes(replyText);
    // 只在回复确认的钟点与工单**不同**时判——复述工单既有时间是如实陈述，必须放行。
    // 工单所在面试窗口内的到达时刻不算改约，只有窗口外的钟点才是未落单的新时间。
    // 不带上下午的"2点多"按 12 小时制歧义处理：任一读法落在窗口内即视为窗口内。
    const window = activeGuard.interviewWindow;
    const insideWindow = (minutes: number): boolean =>
      window !== undefined &&
      [minutes, ...(minutes < 12 * 60 ? [minutes + 12 * 60] : [])].some(
        (value) => value >= window.start && value <= window.end,
      );
    const outsideWindow = confirmedMinutes.filter((minutes) => !insideWindow(minutes));
    const confirmsDifferentTime =
      workOrderMinutes === null
        ? outsideWindow.length > 0
        : outsideWindow.some((minutes) => minutes !== workOrderMinutes);
    if (confirmsDifferentTime) {
      return createOutputRuleFinding(
        'interview_time_change_unconfirmed',
        `本轮 precheck 返回在途工单${activeGuard.workOrderId ? `（${activeGuard.workOrderId}）` : ''}` +
          `约面时间为 ${activeGuard.interviewTime ?? '既有时间'}，回复却确认了另一个时间，` +
          '但本轮没有成功的 duliday_modify_interview_time——工单未改，候选人会按错误时间到店',
        '本轮预检返回候选人在该岗位已有在途工单，约面时间是 ' +
          `${activeGuard.interviewTime ?? '工单上的既有时间'}，而本轮并没有成功调用 duliday_modify_interview_time 改约。` +
          '上一版回复却确认了另一个面试时间，当前文本不可发送——工单没改，候选人会按你确认的时间白跑一趟。' +
          '请删除对新时间的任何确认或应允，改为如实告知工单上现在的时间，' +
          '并说明改时间需要重新处理。严禁新增本轮工具结果之外的任何时间事实，也不得承诺由自己或同事稍后确认；' +
          '其余未被点名的内容逐字保留。',
      );
    }
  }

  const latestBookingIntent = resolveLatestBookingIntent(userMessage);
  if (
    latestBookingIntent === 'opt_out' &&
    userMessage &&
    DIRECT_VISIT_INTENT_PATTERN.test(userMessage) &&
    containsDirectVisitEncouragement(replyText)
  ) {
    return createOutputRuleFinding(
      'booking_receipt_mismatch',
      '候选人明确暂不报名且想自行到店，回复在提示流程后仍附和其自行到店，变相鼓励未预约到店',
      '候选人本轮明确暂不报名，上一版虽然说明未报名到店可能无法接待，却又附和其自行到店，当前文本不可发送。' +
        '请删除该附和，只保留到店前必须先报名约面、否则门店无法接待的流程说明，并尊重候选人暂不报名的决定，结束本轮推进；不得提供定位或到店指引。',
    );
  }

  if (latestBookingIntent === 'opt_out' && containsBookingAdvance(replyText)) {
    return createOutputRuleFinding(
      'booking_receipt_mismatch',
      '候选人本轮明确要求先别报名/预约，回复却仍催其登记或承诺安排面试时间，违背当前明确指令',
      '候选人本轮已经明确说先别报名/预约。上一版在解释到店流程后仍催候选人登记或承诺安排面试时间，当前文本不可发送。' +
        '请只说明未报名约面时不建议直接到店、否则门店无法接待，并尊重候选人暂不报名的决定；等候选人主动同意后再推进。' +
        '不得催其登记，也不得声称或承诺已经/将要安排面试时间；其余未被点名的内容逐字保留。',
    );
  }

  const booking = findSuccessfulBooking(toolCalls);
  if (!booking) {
    // 形态 G：在途工单查重先于失败路径——already_booked 的 success:false 不是失败。
    const alreadyBooked = findAlreadyBookedBooking(toolCalls);
    if (alreadyBooked) {
      const denial = describeAlreadyBookedDenial(replyText, alreadyBooked);
      return denial
        ? createOutputRuleFinding('booking_receipt_mismatch', denial.label, denial.suggestion)
        : null;
    }

    const failedBooking = findFailedBooking(toolCalls);
    if (
      failedBooking &&
      !BOOKING_FAILURE_ACKNOWLEDGED_PATTERN.test(replyText) &&
      (BOOKING_IN_FLIGHT_CLAIM_PATTERN.test(replyText) ||
        CONFIRMATION_PATTERN.test(replyText) ||
        BOOKING_SETTLED_CLAIM_PATTERN.test(replyText))
    ) {
      return createOutputRuleFinding(
        'booking_receipt_mismatch',
        '本轮 duliday_interview_booking 调用失败，回复却宣称正在提交或已提交面试预约' +
          '——回执不会到达，候选人会一直空等',
        '本轮 duliday_interview_booking 调用失败，预约并未提交成功。上一版回复把提交说成正在进行或已经完成，当前文本不可发送。' +
          '请如实告知候选人这次没有提交成功；可以自然承接后续，' +
          '但不得把提交说成已完成或正在进行；回复中与预约状态无关的内容（岗位信息、候选人问题的回答等）逐字保留。',
      );
    }
    return null;
  }

  if (requiresManualInterviewGroup(booking)) {
    if (INTERVIEW_GROUP_IDENTITY_SPLIT_PATTERN.test(replyText)) {
      return createOutputRuleFinding(
        'booking_receipt_mismatch',
        '面试群补发由当前企微账号无感承接，回复却出现工作人员/运营/人工/同事接手等身份切换表述，' +
          '会暴露账号背后的执行切换',
      );
    }

    if (INTERVIEW_GROUP_COMPLETION_CLAIM_PATTERN.test(replyText)) {
      return createOutputRuleFinding(
        'booking_receipt_mismatch',
        '本岗位面试群只能由当前企微账号随后手动发送，回复却声称面试群已经发送/已拉入；' +
          '这会把未来动作说成已完成',
      );
    }

    const jobPoolInvite = findSuccessfulJobPoolInvite(toolCalls);
    if (
      jobPoolInvite &&
      MEETING_GROUP_PROMISE_PATTERN.test(replyText) &&
      !GROUP_PURPOSE_DISTINCTION_PATTERN.test(replyText)
    ) {
      return createOutputRuleFinding(
        'booking_receipt_mismatch',
        '本轮 invite_to_group 发送的是兼职岗位信息群，回复却没有把它与待手动发送的面试群区分，' +
          '容易让候选人误以为兼职群会发送腾讯会议链接',
      );
    }
  }

  if (DATE_ASK_PATTERN.test(replyText) && !CONFIRMATION_PATTERN.test(replyText)) {
    return createOutputRuleFinding(
      'booking_receipt_mismatch',
      '本轮 duliday_interview_booking 已成功提交工单，回复却仍在向候选人征询面试日期/时间' +
        '——与已提交的预约直接矛盾，候选人会以为没约上而重复提交或流失',
    );
  }

  // 形态 E：工单已按某个具体日期建单，回复却没把这个日期告诉候选人。
  const confirmedTime = readConfirmedInterviewTimeHuman(booking);
  if (confirmedTime && !replyStatesBookedDate(replyText, confirmedTime)) {
    return createOutputRuleFinding(
      'booking_receipt_mismatch',
      `本轮 duliday_interview_booking 已按「${confirmedTime}」建单，回复却没有把这个日期告诉候选人` +
        '——候选人无法核对预约日期是否正确',
      `本轮预约已真实提交成功，工单登记的面试时间是「${confirmedTime}」。上一版回复没有把这个日期原样告诉候选人，当前文本不可发送。` +
        `请在回复中**逐字**给出「${confirmedTime}」（含月日与括号里的星期），让候选人能立刻核对是不是他要的那天；` +
        '其余未被点名的内容逐字保留，不要改变已确认的事实，也不要再向候选人征询日期。',
    );
  }

  return null;
}
