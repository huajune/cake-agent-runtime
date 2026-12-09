// business-rules: IB-03, IB-04
// 沿用已上线的报名意愿裁决，保留先拒绝后同意、不同岗位及引用的区分。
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

export function pushesAfterOptOut(user: string | undefined, reply: string): boolean {
  if (!user || resolveLatestBookingIntent(user) !== 'opt_out') return false;
  const direction =
    /(?:可以直接|你直接|你可以(?:先)?|那就自己)(?:先)?(?:去|到)(?:门)?店.{0,8}(?:找|面试|报到)/u;
  return (
    containsBookingAdvance(reply) ||
    stripQuotedBookingText(reply)
      .split(/[，,。！？!?；;\n]/u)
      .some(
        (line) =>
          !/(?:不用|无需|不能|不可以|不要|不建议|别|如果|等你|若你|等到)/u.test(line) &&
          (direction.test(line) ||
            /(?:先|请|麻烦|可以).{0,5}(?:填|发|给).{0,6}(?:报名资料|报名信息)|(?:报名资料|报名信息).{0,6}填一下/u.test(
              line,
            )),
      ) ||
    (DIRECT_VISIT_INTENT_PATTERN.test(user) && containsDirectVisitEncouragement(reply))
  );
}
