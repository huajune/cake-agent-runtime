// business-rules: IB-04, IB-09
import { parseChineseNumberUnder100 } from '@resolution/candidate/value-shape';
import { verifiedPrecheck } from '../topics/booking/booking-evidence';
import type { OutputGuardContext } from '../types';

const clocks =
  /(凌晨|早上|上午|中午|下午|晚上)?\s*(?:(\d{1,2}):(\d{2})|([零一二两三四五六七八九十\d]{1,3})点(?:(半)|([一三13])刻(?:钟)?|([零一二两三四五六七八九十\d]{1,3})(?:分(?:钟)?|(?![零一二两三四五六七八九十\d点楼层号人位次天周月年])))?)/gu;
function clockReadings(text: string): number[][] {
  const readings: number[][] = [];
  for (const [, period, digit, minute, hourText, half, quarter, spokenMinute] of text
    .normalize('NFKC')
    .matchAll(clocks)) {
    let hour = parseChineseNumberUnder100(digit ?? hourText);
    let minutes = parseChineseNumberUnder100(minute ?? spokenMinute ?? '0');
    if (half) minutes = 30;
    if (quarter) minutes = quarter === '三' || quarter === '3' ? 45 : 15;
    if (hour === null || minutes === null || hour > 23 || minutes > 59) continue;
    if (hour < 12 && (period === '下午' || period === '晚上' || (period === '中午' && hour < 6)))
      hour += 12;
    if (hour === 12 && period === '凌晨') hour = 0;
    const value = hour * 60 + minutes;
    readings.push(!period && hour < 12 && !digit ? [value, value + 720] : [value]);
  }
  return readings;
}

function dayParts(text: string) {
  // 13:00-15:00 是时间范围；先移除完整钟点再读日期，避免把分钟和下一小时拼成月日。
  const calendar = text.normalize('NFKC').replace(clocks, ' ');
  const numeric =
    /(?<![\d:])(?:(\d{4})[-/年])?(1[0-2]|0?[1-9])\s*[-/月]\s*(3[01]|[12]\d|0?[1-9])(?:日|号)?(?![\d:])/u.exec(
      calendar,
    );
  const weekday = /(?:周|星期|礼拜)([一二三四五六日天])/u.exec(text)?.[1]?.replace('天', '日');
  return { numeric, weekday };
}
export function bookingDaySpoken(text: string): boolean {
  const { numeric, weekday } = dayParts(text);
  return Boolean(numeric || weekday || /\d{1,2}\s*[日号]/u.test(text));
}

export function namesAppointmentTime(text: string): boolean {
  return bookingDaySpoken(text) || clockReadings(text).length > 0 || /今天|明天|后天/u.test(text);
}

/** 明确日期或已核实钟点相矛盾才命中。无上午/下午的口语钟点保留两种读法。 */
export function scheduleConflicts(text: string, booked: string, window?: unknown): boolean {
  const expected = dayParts(booked);
  const said = dayParts(text);
  if (
    expected.numeric &&
    said.numeric &&
    (Number(expected.numeric[2]) !== Number(said.numeric[2]) ||
      Number(expected.numeric[3]) !== Number(said.numeric[3]) ||
      (expected.numeric[1] && said.numeric[1] && expected.numeric[1] !== said.numeric[1]))
  )
    return true;
  const dayOnly = /(?:^|[^\d月])(\d{1,2})\s*[号日]/u.exec(text);
  if (
    !said.numeric &&
    dayOnly &&
    expected.numeric &&
    Number(dayOnly[1]) !== Number(expected.numeric[3])
  )
    return true;
  let weekday = expected.weekday;
  if (!weekday && expected.numeric?.[1]) {
    const [, year, month, day] = expected.numeric;
    weekday = '日一二三四五六'[
      new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).getUTCDay()
    ];
  }
  if (weekday && said.weekday && weekday !== said.weekday) return true;
  const exact = clockReadings(booked)[0];
  const bounds = typeof window === 'string' ? clockReadings(window) : [];
  if (!exact && bounds.length !== 2) return false;
  return clockReadings(text).some(
    (alternatives) =>
      !alternatives.some(
        (m) =>
          exact?.includes(m) || (bounds.length === 2 && m >= bounds[0][0] && m <= bounds[1][0]),
      ),
  );
}

const proposal =
  /(?:还(?:能|可以)约|有(?:空位|场次)|可(?:以)?选|候选场次|可以(?:申请|帮你问|试试)|前(?:定|报名|提交)|截止|能不能|尚未|还没|待确认|要确认|得等|需要确认|先确认|目前单上|原(?:工单|安排)|想改到|[吗么呢？?])/u;
export const otherScheduleEvent = /健康证|办证|体检|上班|下班|班次|开工|营业时间/u;
const rejectsChange =
  /(?:不(?:可以|行|能|成|要|是)|未能|没法|无法|别(?:来|到|按))|(?:没有|没|未)(?:给你|帮你)?(?:改|约|换|办|确认)/u;
const claimsChange =
  /(?:面试时间|改约|改期).{0,7}(?:改好了|改妥|办好|成功)|(?:已经|已|给你|帮你|替你).{0,8}(?:改约成功|改期成功|改妥|改好|换好|换上|调好)/u;
const changedTo =
  /(?:已(?:经)?|刚(?:刚|才)?).{0,8}(?:改约?|调(?:整)?|换|挪|变更)(?:为|成|到|至)|(?:改约?|调(?:整)?|换|挪|变更)(?:为|成|到|至).{1,18}(?:了|啦)$/u;
const acceptsSchedule =
  /没(?:有)?问题|(?:可以|行)(?:的|啊|呀)?(?:$|来|到)|新时间(?:定为|是)|面试(?:时间)?(?:定在|定于|安排在|时间是|时间为)|(?:到|来)(?:就好|就行|面试)|到店就行|(?:就|按).{0,15}(?:来|到)/u;
export function unconfirmedChange(input: OutputGuardContext, reply: string): boolean {
  const order = [...(input.toolCalls ?? [])].reverse().map(verifiedPrecheck).find(Boolean);
  if (!order || typeof order.interviewTime !== 'string') return false;
  const booked = order.interviewTime;
  const window = order.interviewWindow ?? order.interviewTimeRange;
  const shortAssent =
    /^(?:(?:可以(?:的|啊|呀)?|行(?:的|啊)?|好(?:的|啊)?|没问题|能到|对(?:的)?|没错)[\s，,。!！]*)+$/u;
  if (shortAssent.test(reply.trim())) {
    const request =
      (input.userMessage ?? '')
        .normalize('NFKC')
        .split(/[。！？!?；;\n]/u)
        .filter(Boolean)
        .at(-1) ?? '';
    const explicitChange = /(?:改到|换到|改成|换成)([^。！？!?]+)$/u.exec(request);
    const target = explicitChange?.[1] ?? request;
    const asksAboutAppointment =
      Boolean(explicitChange) ||
      /(?:面试|到店|到场|过去)|(?:点(?:半)?|:\d{2}).{0,4}到/u.test(request) ||
      ((clockReadings(request).length > 0 || bookingDaySpoken(request)) &&
        /^(?:那|我|就|能|可以|行|来|到|吗|么|呢|\s)*$/u.test(
          request
            .replace(clocks, '')
            .replace(
              /(?:(?:\d{4}年)?\d{1,2}月)?\d{1,2}[号日]|(?:周|星期|礼拜)[一二三四五六日天]/gu,
              '',
            ),
        ));
    return (
      asksAboutAppointment &&
      !otherScheduleEvent.test(target) &&
      scheduleConflicts(target, booked, window)
    );
  }
  for (const part of reply.normalize('NFKC').split(/[，,。!！；;\n]|(?<=[?？])|但是?|不过|而是/u)) {
    const clause = part.trim();
    if (
      !clause ||
      proposal.test(clause) ||
      otherScheduleEvent.test(clause) ||
      rejectsChange.test(clause)
    )
      continue;
    if (claimsChange.test(clause)) return true;
    // 宣称已更改的是登记时间，窗口仅适用于到场时间。
    if (changedTo.test(clause) && scheduleConflicts(clause, booked)) return true;
    if (acceptsSchedule.test(clause) && scheduleConflicts(clause, booked, window)) return true;
  }
  return false;
}
