import { formatLocalDate, parseShanghaiTimestamp } from '@infra/utils/date.util';
import { parseChineseNumberUnder100 } from '@resolution/candidate/value-shape';
import { isHumanAgentTextMessage } from '@biz/message/utils/message-provenance.util';
import {
  isVisualDescriptionText,
  parseTimeContextAt,
  stripMessageDecorations,
  stripTimeContext,
} from '@resolution/signal/markers';
import type { ProactiveMemoryRecall } from '@memory/memory.service';
import type { ReengagementBookingContext } from './booking-context';

const DAY_MS = 86_400_000;
const CLOCK =
  /(?<period>凌晨|早上|上午|中午|下午|晚上)?(?:(?<digit>\d{1,2}):(?<minutes>\d{2})|(?<hour>[零一二两三四五六七八九十\d]{1,3})点(?:(?<half>半)|(?<minute>[零一二三四五六七八九十\d]{1,3})分|(?<exact>整|钟))?)/gu;
const DATE =
  '(?:(?:\\d{4}[-/年])?\\d{1,2}[-/月]\\d{1,2}[日号]?|(?:本|下)?(?:周|星期)[一二三四五六日天]|[今明后][天日]|[次当]日|当天)';
const DEADLINE_FACT = new RegExp(
  `(?:(?:(?<day>${DATE})[,、]?(?:的|最晚|最迟|截止时间是|截止时间为)?)?(?<clock>\\d{2}:\\d{2})|(?<dateOnly>${DATE}))`,
  'gu',
);

/** 仅归一日期和钟点的封闭写法，保留原文其余部分用于引文对照。 */
function normalizeNotice(text: string): string {
  const normalized = text.normalize('NFKC').replace(/\s+/gu, '');
  return normalized.replace(CLOCK, (original, ...args: unknown[]) => {
    const groups = args.at(-1) as Record<string, string | undefined>;
    const offset = args.at(-3) as number;
    if (original === '一点' && !normalized.slice(offset + original.length).startsWith('前'))
      return original;
    let hour = parseChineseNumberUnder100(groups.digit ?? groups.hour ?? '');
    const minute = groups.half
      ? 30
      : parseChineseNumberUnder100(groups.minutes ?? groups.minute ?? '0');
    if (hour === null || minute === null || hour > 23 || minute > 59) return original;
    if (
      hour < 12 &&
      (groups.period === '下午' ||
        groups.period === '晚上' ||
        (groups.period === '中午' && hour < 6))
    )
      hour += 12;
    if (hour === 12 && groups.period === '凌晨') hour = 0;
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  });
}

function calendarDay(text: string, at: number | null): string | null {
  const absolute = /^(?:(\d{4})[-/年])?(\d{1,2})[-/月](\d{1,2})[日号]?$/u.exec(text);
  if (absolute) {
    const year = absolute[1] ?? (at === null ? null : formatLocalDate(new Date(at)).slice(0, 4));
    return year ? `${year}-${absolute[2].padStart(2, '0')}-${absolute[3].padStart(2, '0')}` : null;
  }
  if (at === null) return null;
  const weekday = /^(本|下)?(?:周|星期)([一二三四五六日天])$/u.exec(text);
  let offset = text.startsWith('后') ? 2 : /^(明|次)/u.test(text) ? 1 : 0;
  if (weekday) {
    const index = '一二三四五六日'.indexOf(weekday[2].replace('天', '日'));
    const current = new Date(`${formatLocalDate(new Date(at))}T00:00:00Z`).getUTCDay();
    offset = index - ((current + 6) % 7) + (weekday[1] === '下' ? 7 : 0);
  }
  return formatLocalDate(new Date(at + offset * DAY_MS));
}

const DEADLINE_SENTENCE_CUE =
  /(?:截止|截至|最晚|最迟|必须|为止|之前|之内|以内|完成|(?<!提)前|内(?:完成|做)|\d{2}:\d{2})/u;

function deadlineFacts(text: string, at: number | null, now: number, signupAt?: number) {
  const facts: Array<{ day?: string | null; clock?: string }> = [];
  for (const sentence of text.split(/[。！？；;\n]+/u)) {
    if (!sentence) continue;
    const hasCue = DEADLINE_SENTENCE_CUE.test(sentence);
    const sentenceFacts: Array<{ day?: string | null; clock?: string }> = [];
    for (const match of sentence.matchAll(DEADLINE_FACT)) {
      const { day, clock, dateOnly } = match.groups!;
      const date = day ?? dateOnly;
      const prefix = sentence.slice(0, match.index);
      if (dateOnly && /^[今明后当次]/u.test(dateOnly) && !hasCue) continue;
      const relativeToSignup =
        (date === '次日' || date === '当日' || date === '当天') &&
        (prefix.endsWith('报名') || prefix.endsWith('报名后'));
      // “报名次日”只按报名事件换算；无时间戳岗位的纯月日可使用当前日历年。
      let referenceAt = at;
      if (relativeToSignup)
        referenceAt = signupAt !== undefined && Number.isFinite(signupAt) ? signupAt : null;
      else if (date && /^\d/u.test(date) && referenceAt === null) referenceAt = now;
      const resolvedDay = date ? calendarDay(date, referenceAt) : undefined;
      const previous = sentenceFacts.at(-1);
      if (!date && clock && previous && previous.day !== undefined && !previous.clock) {
        previous.clock = clock;
      } else {
        sentenceFacts.push({ day: resolvedDay, clock });
      }
    }
    facts.push(...sentenceFacts);
  }
  return facts;
}

/** 老窗口没有原始毫秒时仅解析末尾的时间标记，正文引用的日期不能为消息定时。 */
function messageSentAt({
  timestamp,
  content,
}: ProactiveMemoryRecall['recentMessages'][number]): number | null {
  if (timestamp != null) {
    return typeof timestamp === 'number' && Number.isFinite(new Date(timestamp).getTime())
      ? timestamp
      : null;
  }
  const markerAt = Math.max(content.lastIndexOf('['), content.lastIndexOf('【'));
  if (markerAt < 0) return null;
  const suffix = content.slice(markerAt).trimEnd();
  if (!(suffix.endsWith(']') || suffix.endsWith('】')) || stripTimeContext(suffix)) return null;
  return parseTimeContextAt(suffix);
}

/** 引文选取由现有复聊模型负责；只核实本次报名后的通知及该工单公开说明。 */
export function hasAttestedAiDeadline(
  message: string,
  quote: string,
  {
    messages,
    booking,
    now,
  }: {
    messages: Readonly<ProactiveMemoryRecall['recentMessages']>;
    booking?: Pick<
      ReengagementBookingContext,
      'signUpTime' | 'aiProcessRemark' | 'interviewRequirement'
    >;
    now: number;
  },
): boolean {
  const signupAt = parseShanghaiTimestamp(booking?.signUpTime);
  const facts = deadlineFacts(normalizeNotice(message), now, now, signupAt);
  if (!facts.length) return true;
  const cited = normalizeNotice(quote);
  if (!cited) return false;
  const supportsQuote = (text: string, sentAt: number | null): boolean => {
    if (!normalizeNotice(text).includes(cited)) return false;
    const evidence = deadlineFacts(cited, sentAt, now, signupAt);
    return facts.every((fact) =>
      evidence.some((source) => {
        if (fact.day === null || source.day === null || (fact.day && fact.day !== source.day))
          return false;
        if (!fact.day && source.day && source.day !== formatLocalDate(new Date(now))) return false;
        return !fact.clock || fact.clock === source.clock;
      }),
    );
  };
  if (
    messages.some((entry) => {
      if (entry.role !== 'user' && !isHumanAgentTextMessage(entry)) return false;
      if (isVisualDescriptionText(entry.content)) return false;
      const sentAt = messageSentAt(entry);
      if (signupAt !== undefined && (sentAt === null || sentAt < signupAt)) return false;
      return supportsQuote(stripMessageDecorations(entry.content), sentAt);
    })
  )
    return true;

  return [booking?.aiProcessRemark, booking?.interviewRequirement].some((text) =>
    Boolean(text && supportsQuote(text, null)),
  );
}
