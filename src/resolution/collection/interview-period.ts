import { stripMessageDecorations } from '@resolution/signal/markers';
import type { InterviewPeriod } from './form.types';
import type { LiveBookableInterviewSlot } from './form-writes';

/** 仅作结构化 `requestedPeriod` 缺省时的最小半天词兜底，不再用长正则模拟中文选时语法。 */
const SIMPLE_PERIOD_CLAUSE =
  /^(?:我)?(?:确认|确定|选|想约|约|那就|就|改(?:约|到|成)?|换(?:到|成)?)?(?:(?:今天|明天|后天|(?:下?周|星期)[一二三四五六日天]|\d{4}-\d{2}-\d{2})\s*)?(上午|早上|下午|晚上)(?:面试|有空|可以的?|的)?(?:吧)?$/u;

export function periodForHour(hour: number): InterviewPeriod {
  return hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
}

function fallbackPeriodFromShortClause(text?: string): InterviewPeriod | undefined {
  const clauses = stripMessageDecorations(text ?? '')
    .normalize('NFKC')
    .split(/(?<=[,。;!！?？\n])/u);
  for (const clause of clauses.reverse()) {
    const value = clause
      .trim()
      .replace(/[,。;!！]+$/u, '')
      .trim();
    const match = SIMPLE_PERIOD_CLAUSE.exec(value);
    if (!match) continue;
    return match[1] === '晚上' ? 'evening' : match[1] === '下午' ? 'afternoon' : 'morning';
  }
  return undefined;
}

export function flexibleWindowCoversPeriod(
  slot: LiveBookableInterviewSlot | undefined,
  period: InterviewPeriod,
): boolean {
  if (!slot?.interviewTimeFlexible) return false;
  const start = toMinutes(slot.startTime);
  const end = toMinutes(slot.endTime);
  if (start === null || end === null || end < start) return false;
  const current = toMinutes(slot.interviewTime?.split(' ')[1]);
  const effectiveStart = current !== null ? Math.max(start, current) : start;
  if (effectiveStart > end) return false;
  if (period === 'morning') return effectiveStart < 12 * 60;
  if (period === 'afternoon') return effectiveStart < 18 * 60 && end >= 12 * 60;
  return end >= 18 * 60;
}

/**
 * 优先按结构化 `requestedPeriod` 做纯小时区间校验；仅在旧草稿或调用方未传结构化半天时，
 * 回退到最小半天词比对。
 */
export function selectedInterviewPeriodConflicts({
  time,
  current,
  saved,
  slot,
  explicitPeriod,
}: {
  time?: string;
  current?: string;
  saved?: string;
  slot?: LiveBookableInterviewSlot;
  explicitPeriod?: InterviewPeriod;
}): boolean {
  const hour = time?.match(/\s(\d{2}):\d{2}/u)?.[1];
  if (!hour) return false;
  const period =
    explicitPeriod ??
    fallbackPeriodFromShortClause(current) ??
    fallbackPeriodFromShortClause(saved);
  if (!period) return false;
  if (flexibleWindowCoversPeriod(slot, period)) return false;
  return period !== periodForHour(Number(hour));
}

/** 正在进行的同一窗口会随当前分钟推进默认时刻；多个窗口均符合时要求重新选时。 */
export function resolveOngoingDraftWindow(
  selectedTime: string,
  slots: readonly LiveBookableInterviewSlot[],
): LiveBookableInterviewSlot | undefined {
  const [date, clock] = selectedTime.split(' ');
  const selected = toMinutes(clock);
  if (selected === null) return undefined;
  const matching = slots.filter((slot) => {
    if (!slot.bookingAllowed || !slot.interviewTimeFlexible || slot.date !== date) return false;
    const start = toMinutes(slot.startTime);
    const current = toMinutes(slot.interviewTime?.split(' ')[1]);
    return start !== null && current !== null && start <= selected && selected < current;
  });
  return matching.length === 1 ? matching[0] : undefined;
}

/** `HH:mm` / `HH:mm:ss` → 当日分钟数；解析不出返回 null（不猜）。 */
export function toMinutes(value?: string): number | null {
  const match = value?.match(/^(\d{1,2}):(\d{2})/u);
  if (!match) return null;
  const hours = Number(match[1]);
  const mins = Number(match[2]);
  if (hours > 23 || mins > 59) return null;
  return hours * 60 + mins;
}
