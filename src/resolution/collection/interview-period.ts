import { parseChineseNumberUnder100 } from '@resolution/candidate/value-shape';
import { isAssistantQuestionConfirmedInDialogue } from '@resolution/notary/dialogue-confirmation';
import { extractDialogueTurns } from '@resolution/signal/dialogue';
import { stripMessageDecorations } from '@resolution/signal/markers';
import type { LiveBookableInterviewSlot } from './form-writes';

// 仅解析由可选日期、半天和钟点组成的完整选时子句；未覆盖的表述交给主聊模型。
const SELECTION =
  /^(?:我)?(?:确认|确定|选|想约|约|那就|就|改(?:约|到|成)?|换(?:到|成)?)?(?:(?:今天|明天|后天|(?:下?周|星期)[一二三四五六日天]|\d{4}-\d{2}-\d{2})\s*)?(上午|早上|下午|晚上)?\s*(?:(\d{1,2}):([0-5]\d)|(\d{1,2}|[一二三四五六七八九十两]+)点(?:半|\d{1,2}分?)?)?(?:面试|有空|可以的?|的)?(?:吧)?$/u;

function selectedPeriod(text?: string): 'morning' | 'afternoon' | 'evening' | number | undefined {
  const clauses = stripMessageDecorations(text ?? '')
    .normalize('NFKC')
    .split(/(?<=[,。;!！?？\n])/u);
  for (const clause of clauses.reverse()) {
    const value = clause
      .trim()
      .replace(/[,。;!！]+$/u, '')
      .trim();
    const match = SELECTION.exec(value);
    if (!match) continue;
    if (match[1])
      return match[1] === '晚上' ? 'evening' : match[1] === '下午' ? 'afternoon' : 'morning';
    if (match[2] && Number(match[2]) < 24) return periodForHour(Number(match[2]));
    if (match[4]) {
      const hour = parseChineseNumberUnder100(match[4]);
      if (hour !== null && hour < 24) return hour;
    }
  }
  return undefined;
}

function periodForHour(hour: number): 'morning' | 'afternoon' | 'evening' {
  return hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
}

/** 单个具体时段的封闭确认问句，只有紧邻的本人肯定答复才能替换旧草稿的选时依据。 */
function confirmedSelection(messages: readonly unknown[]): string | undefined {
  const pair = extractDialogueTurns(messages.slice(-2));
  const [question, answer] = pair;
  if (question?.role !== 'assistant' || answer?.role !== 'user') return undefined;
  const text = stripMessageDecorations(question.text).normalize('NFKC').trim();
  const selection = text.replace(/[,，]?(?:对吗|对吧|是吗|可以吗|行吗|确认吗|吗)\?*$/u, '').trim();
  if (selection === text || !SELECTION.test(selection)) return undefined;
  return isAssistantQuestionConfirmedInDialogue(
    text,
    stripMessageDecorations(answer.text),
    messages.slice(-2),
  )
    ? selection
    : undefined;
}

function flexibleWindowCoversPeriod(
  slot: LiveBookableInterviewSlot | undefined,
  selected: 'morning' | 'afternoon' | 'evening' | number,
): boolean {
  if (!slot?.interviewTimeFlexible) return false;
  const start = toMinutes(slot.startTime);
  const end = toMinutes(slot.endTime);
  if (start === null || end === null || end < start) return false;
  const current = toMinutes(slot.interviewTime?.split(' ')[1]);
  const effectiveStart = current !== null ? Math.max(start, current) : start;
  if (effectiveStart > end) return false;
  if (selected === 'morning') return effectiveStart < 12 * 60;
  if (selected === 'afternoon') return effectiveStart < 18 * 60 && end >= 12 * 60;
  if (selected === 'evening') return end >= 18 * 60;
  const candidates =
    selected > 0 && selected < 12 ? [selected * 60, (selected + 12) * 60] : [selected * 60];
  return candidates.some((minute) => effectiveStart <= minute && minute <= end);
}

/** 本轮明确的新选择优先。仅在本轮没有选时时比对草稿中候选人自己的原话。 */
export function selectedInterviewPeriodConflicts(
  time?: string,
  current?: string,
  saved?: string,
  messages: readonly unknown[] = [],
  slot?: LiveBookableInterviewSlot,
): boolean {
  const hour = time?.match(/\s(\d{2}):\d{2}/u)?.[1];
  if (!hour) return false;
  const selected =
    selectedPeriod(current) ??
    selectedPeriod(confirmedSelection(messages)) ??
    selectedPeriod(saved);
  if (selected !== undefined && flexibleWindowCoversPeriod(slot, selected)) return false;
  if (typeof selected === 'number')
    return selected > 0 && selected < 12
      ? selected !== Number(hour) % 12
      : selected !== Number(hour);
  return Boolean(selected && selected !== periodForHour(Number(hour)));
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
