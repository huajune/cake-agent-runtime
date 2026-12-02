import { parseChineseNumberUnder100 } from '@resolution/candidate/value-shape';
import { averageWeeklyDays, monthlyToWeeklyDays } from '@resolution/schedule/frequency';
import { verifyCitation } from '@resolution/notary/citation-verifier';
import { stripQuotedBlocks } from '@resolution/signal/markers';
import { scanGeoSignalsFromText } from '@resolution/geo';
import { decideLaborFormIntent } from '@resolution/labor-form';
import { extractLocationShareLabels } from '@resolution/signal/markers';
import type { TurnHintCity } from '../projection.types';
import {
  hasScheduleConstraint,
  type CandidateScheduleConstraint,
  type ScheduleWindow,
  type ShiftTag,
} from '@resolution/schedule/types';

const POSITION_KEYWORDS = [
  '服务员',
  '收银员',
  '店员',
  '营业员',
  '导购',
  '理货员',
  '分拣员',
  '分拣',
  '打包',
  '配送员',
  '骑手',
  // 不收录 "咖啡师"：咖啡是品类/行业词，不能据此窄化成工种。
  '厨工',
  '洗碗工',
  '保洁',
  '仓管',
] as const;

const SCHEDULE_KEYWORDS = [
  '周末',
  '工作日',
  '早班',
  '晚班',
  '夜班',
  '白班',
  '全天',
  '上午',
  '下午',
  '周一到周五',
  '周一到周日',
] as const;

const WORK_REST_PATTERN = /做一休一|上一休一|干一休一|做一天休一天|上一天休一天/;
const DO_REST_PATTERN = /做\s*([一二两三四五六七1-7])\s*休\s*([一二两三四五六七1-7])/;
const REJECT_NIGHT_PATTERN =
  /(?:不想上|不能上|不接受|不愿意上|不要|不做|不上).{0,3}夜班|夜班.{0,4}(?:不上|不要|不做|不接受)/;
const ONLY_SHIFT_TARGETS = ['早班', '白班', '晚班', '夜班', '周末', '工作日'] as const;
type OnlyShiftTarget = (typeof ONLY_SHIFT_TARGETS)[number];

// "周末"的同义面：候选人常说具体的"周六/周日/星期六/礼拜天"而不说"周末"。
const WEEKEND_WORD_FRAGMENT = '(?:周末|(?:周|星期|礼拜)[六日天])';
const WEEKEND_DAYS = `(?:周末两天|周六日|双休日|${WEEKEND_WORD_FRAGMENT}(?:(?:和|或|、)?${WEEKEND_WORD_FRAGMENT})?)`;
const EXCLUSIVE_WEEKEND = new RegExp(
  `(?:(?:只(?:能|有|想)?|仅(?:限|能)?)(?:考虑|在|上|做)?${WEEKEND_DAYS}|${WEEKEND_DAYS}才(?:能|可以))` +
    '(?:有时间|有空|能|可以|过来)?(?:上班|做兼职|兼职|工作|上岗|排班|(?:做|上)?[早中晚夜白]班|做|上|班)?(?:的|了)?[啊呀哦]?' +
    '(?=$|[（(]|因为|由于|平时|工作日|平日|周一)',
  'u',
);
const EXPLICIT_WEEKDAY_EXCLUSION =
  /(?:平时|工作日|平日|周一[到至\-~]周五)(?:全天)?(?:都|全都)?(?:不(?:能|可以|方便|行|去)|没(?:空|时间)|上不了|做不了|无法)(?:去|来|过来)?(?:上班|做兼职|兼职|工作|上岗|排班|去|做|上|班)?(?:的|了)?[啊呀哦]?(?=$|[（(]|因为|由于)/u;
const MONTHLY_SHIFT_COUNT =
  /^(?:我)?(?:一个月内?|每个月|每月|月)(?:最多|只能|能|可以)?(?:做|上)?\s*([1-9]\d?|[一二两三四五六七八九十]{1,3})\s*个?(?:天班|班|天)(?:左右)?$/u;

/** 相邻中文字的月天数约数取上界，不能像口述身高那样逐位拼接。 */
function parseMonthlyWorkDays(token: string): number | null {
  if (/^\d+$/u.test(token) || token.includes('十') || token.length === 1) {
    return parseChineseNumberUnder100(token);
  }
  if (token.length !== 2) return null;
  const lower = parseChineseNumberUnder100(token[0]);
  const upper = parseChineseNumberUnder100(token[1]);
  return lower !== null && upper === lower + 1 ? upper : null;
}
const ONLY_SHIFT_TARGET_FRAGMENTS: Record<OnlyShiftTarget, string> = {
  早班: '早班',
  白班: '白班',
  晚班: '晚班',
  夜班: '夜班',
  周末: WEEKEND_WORD_FRAGMENT,
  工作日: '工作日',
};
const WEEKEND_SEEK_PATTERN = new RegExp(
  `(?:找|想做|想找|做|干|要)[^，。！？；;]{0,10}?${WEEKEND_WORD_FRAGMENT}[^，。！？；;]{0,6}?的?(?:兼职|工作|活儿?|岗位?|班)` +
    `|${WEEKEND_WORD_FRAGMENT}[^，。！？；;]{0,4}?(?:有没有|有什么|有啥|能做|可以做)[^，。！？；;]{0,8}?(?:兼职|工作|活儿?|岗位?|班)`,
);
const WEEKLY_DAY_PATTERN = /(?:每周|一周)([^，。！？；;]{0,15}?)([一二两三四五六七0-7])\s*天/;
const CHINESE_NUM_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
};

interface LocationSignals {
  city: TurnHintCity | null;
  district: string[];
  location: string[];
}

export function extractLaborForm(message: string): string | null {
  const intent = decideLaborFormIntent(message);
  return intent.kind === 'set' ? intent.value : null;
}

export function extractSalary(message: string): string | null {
  const patterns = [
    /(时薪\s*\d+(?:\.\d+)?(?:\s*[-~到]\s*\d+(?:\.\d+)?)?)/,
    /(\d+(?:\.\d+)?\s*元\s*\/\s*(?:时|小时|天|月))/,
    /((?:月薪|日薪)\s*\d+(?:\s*[-~到]\s*\d+)?)/,
  ];

  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match?.[1]) return match[1].replace(/\s+/g, '');
  }

  const rangeMatch = message.match(
    /((?:薪资|工资|月薪|时薪|日薪|收入|待遇|报酬)?\s*\d{3,5}\s*[-~到]\s*\d{3,5}\s*(?:(?:元|块)(?:\s*\/\s*(?:月|天|时|小时))?|\/\s*(?:月|天|时|小时))?)/,
  );
  if (rangeMatch?.[1]) {
    const normalized = rangeMatch[1].replace(/\s+/g, '');
    const hasSemanticPrefix = /^(?:薪资|工资|月薪|时薪|日薪|收入|待遇|报酬)/.test(normalized);
    const hasUnitSuffix = /(?:元|块|\/(?:月|天|时|小时))$/.test(normalized);
    if (hasSemanticPrefix || hasUnitSuffix) return normalized;
  }
  return null;
}

export function extractPositions(message: string): string[] {
  return POSITION_KEYWORDS.filter((keyword) => message.includes(keyword));
}

export function extractSchedule(message: string): string | null {
  const matched: string[] = [];

  for (const keyword of SCHEDULE_KEYWORDS) {
    if (message.includes(keyword)) matched.push(keyword);
  }

  const weeklyDayConstraint = extractWeeklyDayConstraint(message);
  if (weeklyDayConstraint) matched.push(weeklyDayConstraint);

  const workRestSchedule = matchWorkRestSchedule(message);
  if (workRestSchedule) matched.push(workRestSchedule);

  if (REJECT_NIGHT_PATTERN.test(message)) matched.push('不上夜班');
  matched.push(...matchOnlyShifts(message));
  if (WEEKEND_SEEK_PATTERN.test(message)) matched.push('周末');

  const timeRange = extractTimeRange(message);
  if (timeRange) matched.push(timeRange);

  if (
    /下班后|下班以后|下班之后|晚[上间]\s*\d{1,2}\s*(?:点|:|：)|[一二三四五六七八九十\d]{1,3}\s*点(?:半)?(?:才|才能)?下班/.test(
      message,
    )
  ) {
    matched.push('下班后');
  }

  return matched.length > 0 ? Array.from(new Set(matched)).join('、') : null;
}

function extractWeeklyDayConstraint(message: string): string | null {
  const signal = matchWeeklyDayConstraint(message);
  if (!signal) return null;
  const qualifier = signal.isUpperBound ? '最多' : '';
  return `每周${qualifier}${signal.token}天`;
}

function parseChineseOrArabicNumber(token: string): number | null {
  if (CHINESE_NUM_MAP[token] != null) return CHINESE_NUM_MAP[token];
  const num = parseInt(token, 10);
  return Number.isFinite(num) && num >= 1 && num <= 7 ? num : null;
}

// 「只有晚班？」「只有周末班吗」是候选人在问岗位是不是只有这个班次，不是自陈只做这个班次；
// 按子句判断：带「只有」且以问号收尾或含疑问语气词的子句里，「只有 + 班次」不算硬约束。
const QUESTION_MARKER_PATTERN = /(?:吗|么|嘛|是不是|是吧|有没有)/;

function isOnlyShiftQuestion(clause: string, trailing: string): boolean {
  if (!clause.includes('只有')) return false;
  return /[？?]/.test(trailing) || QUESTION_MARKER_PATTERN.test(clause);
}

function splitClausesWithTrailing(message: string): Array<{ clause: string; trailing: string }> {
  const result: Array<{ clause: string; trailing: string }> = [];
  const pattern = /([^，。！？；;\n?!]+)([，。！？；;\n?!]*)/g;
  for (const match of message.matchAll(pattern)) {
    result.push({ clause: match[1], trailing: match[2] });
  }
  return result;
}

// 询问子句：问号收尾、句末疑问语气词（与 @resolution/candidate/gender 同口径），
// 或含正反问（有没有/能不能/行不行…）与“有什么/有啥”。
const QUESTION_TAIL_PATTERN = /(?:吗|么|呢|吧)(?:[啊呀嘛])?\s*$/u;
const INQUIRY_FORM_PATTERN = /([\u4e00-\u9fa5])[不没]\1|有什么|有啥/u;

function isInquiryClause(clause: string, trailing: string): boolean {
  return (
    /[？?]/.test(trailing) ||
    QUESTION_TAIL_PATTERN.test(clause) ||
    INQUIRY_FORM_PATTERN.test(clause)
  );
}

/** 消息里是否至少有一个陈述子句；全是询问时不能当作候选人对自身出勤的声明。 */
export function hasDeclarativeClause(message: string): boolean {
  return keepDeclarativeClauses(message).replace(/[，。！？；;\n?!\s]/g, '').length > 0;
}

function exclusiveWeekendClause(clause: string, trailing: string): boolean {
  if (isInquiryClause(clause, trailing)) return false;
  const value = clause.trim();
  const match = EXCLUSIVE_WEEKEND.exec(value) ?? EXPLICIT_WEEKDAY_EXCLUSION.exec(value);
  if (!match) return false;
  return !/(?:不(?:是|仅|止|光)?|并非|并非我|不是我|不要|(?:没(?:有)?说|不是说)我?|不代表)$/u.test(
    value.slice(0, match.index).trimEnd(),
  );
}

/** 只接受候选人陈述子句中明确的周末排他条件，求职意向可另记为普通偏好。 */
export function hasExclusiveWeekendEvidence(message: string): boolean {
  return splitClausesWithTrailing(stripQuotedBlocks(message)).some(({ clause, trailing }) =>
    exclusiveWeekendClause(clause, trailing),
  );
}

export function verifyScheduleQuote(
  quote: string,
  messages: readonly string[],
  exclusiveWeekend: boolean,
): boolean {
  if (!exclusiveWeekend) return verifyCitation({ quote }, messages).verified;
  if (!hasExclusiveWeekendEvidence(quote)) return false;
  return messages.some(
    (message) =>
      verifyCitation({ quote }, [message]).verified &&
      splitClausesWithTrailing(stripQuotedBlocks(message)).some(
        ({ clause, trailing }) =>
          exclusiveWeekendClause(clause, trailing) &&
          (verifyCitation({ quote: clause }, [quote]).verified ||
            verifyCitation({ quote }, [clause]).verified),
      ),
  );
}

/** 只保留陈述子句；询问岗位有无某班次不是候选人对自身出勤的声明。 */
function keepDeclarativeClauses(message: string): string {
  return splitClausesWithTrailing(message)
    .filter(({ clause, trailing }) => !isInquiryClause(clause, trailing))
    .map(({ clause, trailing }) => clause + trailing)
    .join('');
}

function matchOnlyShiftTargets(message: string): OnlyShiftTarget[] {
  const clauses = splitClausesWithTrailing(message).filter(
    ({ clause, trailing }) => !isOnlyShiftQuestion(clause, trailing),
  );
  return ONLY_SHIFT_TARGETS.filter((shift) => {
    const pattern = new RegExp(
      `只(?:能|想|考虑)?[^，。！？；;]{0,8}?${ONLY_SHIFT_TARGET_FRAGMENTS[shift]}`,
    );
    return clauses.some(({ clause }) => pattern.test(clause));
  });
}

function matchOnlyShifts(message: string): string[] {
  return matchOnlyShiftTargets(message).map((shift) => `只${shift}`);
}

function matchWorkRestDays(message: string): number | null {
  return matchWorkRestSignal(message)?.days ?? null;
}

function matchWorkRestSchedule(message: string): string | null {
  return matchWorkRestSignal(message)?.label ?? null;
}

/**
 * 「做N休M」是**循环班型**（上 N 天休 M 天轮换），不是周频描述：换算周频 = 7N/(N+M)，
 * 以周期平均值对比岗位和候选人的出勤能力。仅当 N+M=7（做六休一/做三休四）时它才恰好
 * 等于每周出勤 N 天；做一休一 ≈ 每周 3-4 天，绝不是每周 1 天或每周休 1 天。
 */
function matchWorkRestSignal(message: string): { days: number; label: string } | null {
  if (WORK_REST_PATTERN.test(message)) {
    return { days: averageWeeklyDays(1, 2), label: '做一休一（隔天轮换，每周约3-4天）' };
  }

  const doRestMatch = message.match(DO_REST_PATTERN);
  if (!doRestMatch?.[1] || !doRestMatch[2]) return null;
  const workDays = parseChineseOrArabicNumber(doRestMatch[1]);
  const restDays = parseChineseOrArabicNumber(doRestMatch[2]);
  if (workDays === null || restDays === null) return null;
  const raw = doRestMatch[0].replace(/\s+/g, '');
  if (workDays + restDays === 7) return { days: workDays, label: raw };
  const weekly = averageWeeklyDays(workDays, workDays + restDays);
  return { days: weekly, label: `${raw}（循环班型，每周约${weekly}天）` };
}

function matchWeeklyDayConstraint(message: string): {
  token: string;
  value: number | null;
  isUpperBound: boolean;
} | null {
  const match = message.match(WEEKLY_DAY_PATTERN);
  if (!match?.[2]) return null;
  const qualifierFragment = match[1] ?? '';
  return {
    token: match[2],
    value: parseChineseOrArabicNumber(match[2]),
    isUpperBound: /最多|至多|只能|只|就/.test(qualifierFragment),
  };
}

/** 钟点/分钟数字：复用 candidate 域的中文数字解析（0-99），另认「〇」。 */
function parseClockNumber(token: string): number | null {
  return parseChineseNumberUnder100(token.replace(/〇/g, '零'));
}

/** 中文/阿拉伯钟点 → 24 小时分钟数；qualifier 决定上下午。 */
function clockToMinutes(
  qualifier: string,
  hourToken: string,
  minuteToken: string | undefined,
  halfToken: string | undefined,
): number | null {
  let hour = parseClockNumber(hourToken);
  if (hour === null || hour > 24) return null;
  const minute = halfToken ? 30 : minuteToken ? (parseClockNumber(minuteToken) ?? 0) : 0;
  if (minute > 59) return null;
  if (/晚上|晚|傍晚|下午|中午|午后/.test(qualifier) && hour < 12) hour += 12;
  if (/凌晨/.test(qualifier) && hour === 12) hour = 0;
  if (hour === 24 && minute > 0) return null;
  return hour * 60 + minute;
}

function minutesToHm(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

const CLOCK =
  '([0-9一二两三四五六七八九十]{1,3})(?:[:：点]([0-5]?[0-9]|[一二三四五六七八九十]{1,3})分?|点(半)?)?(?:[:：]([0-5][0-9]))?';
const AVAILABLE_WINDOW_PATTERN = new RegExp(
  `(?:有没有|有无|能不能|可以|只能|只有|想找|想做|要|做|上|排|空|时间|时段|班|从)?[^，。！？\\n]{0,6}?(晚上|晚|傍晚|下午|中午|午后|上午|早上|早|凌晨)?${CLOCK}\\s*(?:到|至|-|~|—|–)\\s*(晚上|晚|傍晚|下午|中午|午后|上午|早上|早|凌晨|次日)?${CLOCK}`,
  'u',
);
/** 岗位/薪资语境不算候选人自陈可上班时段。 */
const WINDOW_EXCLUSION_PATTERN = /班次[:：]|薪资|元\/|面试|报名|截止/u;

/**
 * 候选人可上班的具体时段："晚上6点半到24点""18:30-24:00""下午5点到10点"。
 * 只认起止都能解析成钟点、且跨度 ≥1h ≤16h 的表达；钟点后带"分/半"的才算分钟。
 */
export function extractAvailableWindow(message: string): ScheduleWindow | null {
  const text = stripQuotedBlocks(message);
  if (WINDOW_EXCLUSION_PATTERN.test(text)) return null;
  const match = text.match(AVAILABLE_WINDOW_PATTERN);
  if (!match) return null;
  const [, q1, h1, m1, half1, mm1, q2, h2, m2, half2, mm2] = match;
  // 裸数字区间（"一周做2到3天""3到4个小时""18-22元"）不是钟点：至少一侧带 点/:/时 或时段限定词，
  // 且右邻不能是 天/个/月/小时/块/元/岁/周/年/号 这类量词。
  const matchEnd = (match.index ?? 0) + match[0].length;
  const hasClockMarker = /[点:：时]/.test(match[0]) || Boolean(q1) || Boolean(q2);
  const after = text.slice(matchEnd, matchEnd + 3);
  if (
    !hasClockMarker ||
    /^(?:天|个|月|号|日|小时|钟头|块|元|岁|周|年|次|人|k|K|w|W|万|千|百)/.test(after)
  ) {
    return null;
  }
  // "下午两点到五点要上课/有事/不行" 是不可用时段，不是可上班时段
  const afterClause = text.slice(matchEnd, matchEnd + 10);
  if (
    /^[^，。！？\n]{0,4}(?:上课|上班|有事|要忙|忙|不行|不能|不方便|走不开|没空|要接)/.test(
      afterClause,
    )
  ) {
    return null;
  }
  const start = clockToMinutes(q1 ?? '', h1, m1 ?? mm1, half1);
  const qualifierEnd = q2 === '次日' ? '' : (q2 ?? q1 ?? '');
  let end = clockToMinutes(qualifierEnd, h2, m2 ?? mm2, half2);
  if (start === null || start >= 24 * 60 || end === null) return null;
  // "6点到10点"这类只有前一个限定词的，结束钟点小于开始时按同一半天顺延
  if (end <= start && end + 12 * 60 > start && end + 12 * 60 <= 24 * 60 && !q2) end += 12 * 60;
  if (end <= start) end += 24 * 60;
  const span = end - start;
  if (span < 60 || span > 16 * 60) return null;
  return {
    start: minutesToHm(start),
    end: minutesToHm(end > 24 * 60 ? end - 24 * 60 : end),
    ...(end > 24 * 60 ? { endDayOffset: 1 } : {}),
  };
}

/**
 * 候选人自陈的持续班次条件。规则轨会在抽取降级时落盘，且查岗按已保存条件过滤，
 * 因此只读陈述子句：“有没有晚上6点到10点的班？”“我只能做早班吗？”不产出条件。
 */
export function extractScheduleConstraintStructured(
  rawMessage: string,
): CandidateScheduleConstraint | null {
  const message = keepDeclarativeClauses(stripQuotedBlocks(rawMessage));
  if (!message) return null;
  const result: CandidateScheduleConstraint = {};
  const availableWindow = extractAvailableWindow(message);
  if (availableWindow) result.availableWindow = availableWindow;

  const onlyShiftTargets = matchOnlyShiftTargets(message);
  if (hasExclusiveWeekendEvidence(message)) result.onlyWeekends = true;
  const tags: ShiftTag[] = [];
  if (onlyShiftTargets.includes('晚班')) tags.push('evening');
  if (onlyShiftTargets.includes('夜班')) tags.push('night');
  if (onlyShiftTargets.includes('早班')) tags.push('early', 'morning');
  if (tags.length) result.includeAnyTags = tags;
  const workRestDays = matchWorkRestDays(message);
  if (workRestDays !== null) result.maxDaysPerWeek = workRestDays;
  for (const { clause } of splitClausesWithTrailing(message)) {
    const match = MONTHLY_SHIFT_COUNT.exec(clause.normalize('NFKC').trim());
    if (!match) continue;
    const monthly = parseMonthlyWorkDays(match[1]);
    if (monthly !== null && monthly > 0 && monthly <= 31) {
      const monthlyCap = monthlyToWeeklyDays(monthly);
      result.maxDaysPerWeek = Math.min(result.maxDaysPerWeek ?? 7, monthlyCap);
    }
  }
  const weeklyDayConstraint = matchWeeklyDayConstraint(message);
  if (weeklyDayConstraint?.isUpperBound && weeklyDayConstraint.value !== null) {
    result.maxDaysPerWeek = Math.min(result.maxDaysPerWeek ?? 7, weeklyDayConstraint.value);
  }
  return hasScheduleConstraint(result) ? result : null;
}

export function extractAvailableAfterDate(
  message: string,
  today: string,
): { date: string; raw: string } | null {
  const currentYear = Number(today.slice(0, 4));

  const fullDate = message.match(/((\d{4})[-/](\d{1,2})[-/](\d{1,2}))\s*(?:之?后|以后|起)/);
  if (fullDate?.[1]) {
    const [, , y, m, d] = fullDate;
    const date = toYyyyMmDd(Number(y), Number(m), Number(d));
    if (date && date > today) return { date, raw: fullDate[0] };
  }

  const monthDay = message.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*(?:之?后|以后|起)/);
  if (monthDay?.[1] && monthDay[2]) {
    const date = toYyyyMmDd(currentYear, Number(monthDay[1]), Number(monthDay[2]));
    if (date) {
      const finalDate =
        date > today ? date : toYyyyMmDd(currentYear + 1, Number(monthDay[1]), Number(monthDay[2]));
      if (finalDate) return { date: finalDate, raw: monthDay[0] };
    }
  }

  const dotMatch = message.match(/(\d{1,2})\.(\d{1,2})\s*(?:之?后|以后|起)/);
  if (dotMatch?.[1] && dotMatch[2]) {
    const date = toYyyyMmDd(currentYear, Number(dotMatch[1]), Number(dotMatch[2]));
    if (date) {
      const finalDate =
        date > today ? date : toYyyyMmDd(currentYear + 1, Number(dotMatch[1]), Number(dotMatch[2]));
      if (finalDate) return { date: finalDate, raw: dotMatch[0] };
    }
  }

  return null;
}

function toYyyyMmDd(y: number, m: number, d: number): string | null {
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const utc = new Date(Date.UTC(y, m - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() + 1 !== m || utc.getUTCDate() !== d) {
    return null;
  }
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function extractTimeRange(message: string): string | null {
  const match = message.match(
    /((?:早上|上午|下午|晚上|晚间)?\s*[0-9一二三四五六七八九十]{1,3}\s*(?:点|:|：)(?:半|\d{2})?\s*(?:到|至|-|~)\s*[0-9一二三四五六七八九十]{1,3}\s*(?:点|:|：)?(?:半|\d{2})?)/,
  );
  return match?.[1]?.replace(/\s+/g, '') ?? null;
}

export function extractLocation(message: string): LocationSignals {
  const positionShareLocations = extractLocationShareLabels(message);
  const geoScan = scanGeoSignalsFromText(message);
  const city: TurnHintCity | null = geoScan.city
    ? { value: geoScan.city.value, confidence: 'high', evidence: geoScan.city.evidence }
    : null;
  const districts = geoScan.districts;
  const nearbyLocations = extractNearbyLocations(message, districts);
  const locations = Array.from(
    new Set([...positionShareLocations, ...geoScan.locations, ...nearbyLocations].filter(Boolean)),
  );
  return { city, district: districts, location: locations };
}

const NEARBY_LOCATION_STOPWORDS = new Set([
  '公司',
  '学校',
  '单位',
  '宿舍',
  '小区',
  '我家',
  '你家',
  '我们家',
  '这边',
  '那边',
  '这里',
  '那里',
  '门店',
  '店里',
  '住的地方',
  '上班的地方',
]);

const NON_LOCATION_NEARBY_ACTION_TAIL_PATTERN =
  /(?:编|找|查|搜|看|推荐|介绍|选|挑)(?:一|两|几)?(?:个|家|些|下)?$/u;

function normalizeNearbyLocationCandidate(candidate: string): string | null {
  if (/^(?:找|查|搜|看)(?:一?下)?(?:我|我家|这边|这里|那边|那里)$/u.test(candidate)) {
    return null;
  }

  const delegatedActionPrefix =
    /^(?:(?:请|麻烦)(?:你)?(?:帮|替|给)|(?:帮|替|给))(?:我)?(?:查询|搜索|检索|搜寻|查找|推荐|介绍|查|搜|找|看|选|挑)(?:一?下)?/u;
  const explicitIntentPrefix =
    /^(?:直接|随便|我(?:想|要|想要))(?:查询|搜索|检索|搜寻|查找|推荐|介绍|查|搜|找|看|编|选|挑)(?:一?下)?/u;
  const unambiguousActionPrefix = /^(?:查询|搜索|检索|搜寻|查找|查一下|搜一下|找一下)/u;

  let normalized = candidate;
  let removedActionPrefix = false;
  for (const pattern of [delegatedActionPrefix, explicitIntentPrefix, unambiguousActionPrefix]) {
    const next = normalized.replace(pattern, '');
    if (next === normalized) continue;
    normalized = next;
    removedActionPrefix = true;
    break;
  }

  if (!removedActionPrefix) return candidate;
  normalized = normalized
    .replace(/^(?:一?下)?(?:我|我家|这边|这里|那边|那里)?(?:一|两|几)?(?:个|家|些)?/u, '')
    .trim();
  return normalized || null;
}

/**
 * "XX附近"捕获段开头的居住/位置前缀。正则里的可选前缀组在"我住在虹桥火车站附近"上会
 * 回退成不吃前缀、把整段"我住在虹桥火车站"当地点（09-02 生产核对：当前 session 里 3.8%
 * 的地点值是这类整句，且 v11 后仍在产生）。这里在动作前缀归一之后再剥一次。
 */
const NEARBY_LOCATION_LEADING_NOISE =
  /^(?:(?:我们?|我家|人|家)?(?:现在|目前|平时|大概|应该|就)?(?:住|人|家)?(?:就)?在|就(?=[\u4e00-\u9fa5]{2}))/u;

/**
 * 地名里不会出现的词：出现即说明捕获的是半句话而非地点（"是的这""你在帮我看看有没有"）。
 * 刻意不收"的"（美的财富广场）与单字"人/家"（人民广场、家乐福）。
 */
const NEARBY_LOCATION_SENTENCE_WORDS =
  /这|那个|那边|那里|那儿|你|我|他|她|有没有|可以|不是|工作|吗|呢|吧|了|就|要|想|找|看|去|到|在|是/u;

function extractNearbyLocations(message: string, districts: string[]): string[] {
  const nearbyMatch = message.match(
    /(?:我在|人在|在|住在)?([\u4e00-\u9fa5A-Za-z0-9]{2,20})(?:附近|旁边)/,
  );
  if (!nearbyMatch?.[1]) return [];

  const normalized = normalizeNearbyLocationCandidate(nearbyMatch[1].trim());
  if (!normalized) return [];
  const location = normalized.replace(NEARBY_LOCATION_LEADING_NOISE, '').trim();
  if (location.length < 2) return [];
  if (NEARBY_LOCATION_SENTENCE_WORDS.test(location)) return [];
  if (NEARBY_LOCATION_STOPWORDS.has(location)) return [];
  if ([...NEARBY_LOCATION_STOPWORDS].some((word) => location.endsWith(word))) return [];
  if (NON_LOCATION_NEARBY_ACTION_TAIL_PATTERN.test(location)) return [];
  if (districts.some((district) => location.includes(district))) return [];
  return [location];
}
