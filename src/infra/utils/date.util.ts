/**
 * 日期工具函数（显式 Asia/Shanghai 时区）
 *
 * 服务器 Docker 容器默认 UTC，必须显式指定时区。
 * - formatLocalDate: YYYY-MM-DD
 * - formatLocalDateTime: YYYY-MM-DD HH:mm:ss
 */

export const LOCAL_TIMEZONE = 'Asia/Shanghai';

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface LocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function getDateTimeFormatPartValue(
  parts: Intl.DateTimeFormatPart[],
  type: Intl.DateTimeFormatPartTypes,
): string {
  const part = parts.find((p) => p.type === type);
  if (!part) {
    throw new Error(`Intl.DateTimeFormat did not yield part: ${type}`);
  }
  return part.value;
}

function getLocalDateTimeParts(date: Date): LocalDateTimeParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: LOCAL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  const get = (type: Intl.DateTimeFormatPartTypes) => getDateTimeFormatPartValue(parts, type);
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    second: Number(get('second')),
  };
}

function createShanghaiDate(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  millisecond = 0,
): Date {
  return new Date(
    Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - SHANGHAI_OFFSET_MS,
  );
}

/**
 * 格式化日期为 YYYY-MM-DD（Asia/Shanghai 时区）
 */
export function formatLocalDate(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: LOCAL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const y = getDateTimeFormatPartValue(parts, 'year');
  const m = getDateTimeFormatPartValue(parts, 'month');
  const d = getDateTimeFormatPartValue(parts, 'day');
  return `${y}-${m}-${d}`;
}

/** YYYY-MM-DD 星期X（Asia/Shanghai）。 */
export function formatLocalDateWithWeekday(date: Date): string {
  const parts = getLocalDateTimeParts(date);
  const y = String(parts.year).padStart(4, '0');
  const m = String(parts.month).padStart(2, '0');
  const d = String(parts.day).padStart(2, '0');
  const weekday = new Intl.DateTimeFormat('zh-CN', {
    timeZone: LOCAL_TIMEZONE,
    weekday: 'long',
  }).format(date);
  return `${y}-${m}-${d} ${weekday}`;
}

/**
 * 格式化日期为 YYYY-MM-DD HH:mm（Asia/Shanghai 时区）
 */
export function formatLocalMinute(date: Date): string {
  const parts = getLocalDateTimeParts(date);
  const y = String(parts.year).padStart(4, '0');
  const m = String(parts.month).padStart(2, '0');
  const d = String(parts.day).padStart(2, '0');
  const h = String(parts.hour).padStart(2, '0');
  const min = String(parts.minute).padStart(2, '0');
  return `${y}-${m}-${d} ${h}:${min}`;
}

/**
 * 获取 Asia/Shanghai 时区下指定日期的当天 00:00 对应的真实时间点。
 */
export function getLocalDayStart(date = new Date()): Date {
  const parts = getLocalDateTimeParts(date);
  return createShanghaiDate(parts.year, parts.month, parts.day);
}

/**
 * 获取 Asia/Shanghai 时区下指定日期所在小时的整点时间。
 */
export function getLocalHourStart(date = new Date()): Date {
  const parts = getLocalDateTimeParts(date);
  return createShanghaiDate(parts.year, parts.month, parts.day, parts.hour);
}

/**
 * 获取 Asia/Shanghai 时区下指定日期所在周的周一 00:00。
 */
export function getLocalWeekStart(date = new Date()): Date {
  const dayStart = getLocalDayStart(date);
  const localWeekday = new Date(dayStart.getTime() + SHANGHAI_OFFSET_MS).getUTCDay();
  const daysSinceMonday = (localWeekday + 6) % 7;
  return addLocalDays(dayStart, -daysSinceMonday);
}

/**
 * 获取 Asia/Shanghai 时区下指定日期所在月的 1 日 00:00。
 */
export function getLocalMonthStart(date = new Date(), monthOffset = 0): Date {
  const parts = getLocalDateTimeParts(date);
  return createShanghaiDate(parts.year, parts.month + monthOffset, 1);
}

/**
 * 按 Asia/Shanghai 自然日增减日期。
 */
export function addLocalDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

/**
 * 将 YYYY-MM-DD 解析为 Asia/Shanghai 当天 00:00。
 */
export function parseLocalDateStart(date: string): Date {
  const [year, month, day] = date.split('-').map(Number);
  return createShanghaiDate(year, month, day);
}

/**
 * 将「YYYY-MM-DD HH:mm:ss」（或 'T' 分隔、可省略秒）按 Asia/Shanghai 本地时间解析为真实时间点。
 *
 * 用于解析外部系统（如海绵）返回的**无时区**本地时间字符串：直接 `new Date(str)` 会被
 * UTC 容器当成 UTC，导致据此（按上海日期）计算的 report_date 等字段错天（傍晚事件跨到次日）。
 * 解析失败返回 null，由调用方决定回退策略。
 */
export function parseLocalDateTime(value: string): Date | null {
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  return createShanghaiDate(
    Number(y),
    Number(mo),
    Number(d),
    Number(h),
    Number(mi),
    Number(s ?? 0),
  );
}

/** 工单和聊天约定时间。无偏移量按上海时间读取，带偏移量和毫秒值保留原时刻。 */
export function parseShanghaiTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(new Date(value).getTime()) ? value : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const match =
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/iu.exec(
      value.trim(),
    );
  if (!match) return undefined;
  const [, day, clock, seconds = '00', fraction = '', offset = '+08:00'] = match;
  const wallTime = `${day}T${clock}:${seconds}`;
  // Date.parse 会把 2 月 30 日及 24:00 自动进位，不能据此移动报名界限。
  const calendar = new Date(`${wallTime}Z`);
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 19) !== wallTime) {
    return undefined;
  }
  const timestamp = Date.parse(`${wallTime}${fraction}${offset}`);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

/**
 * 获取 Asia/Shanghai 时区的"明天"日期字符串 YYYY-MM-DD
 */
export function getTomorrowDate(): string {
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return formatLocalDate(tomorrow);
}

/**
 * 格式化日期为 YYYY-MM-DD HH:mm:ss（Asia/Shanghai 时区）
 */
export function formatLocalDateTime(date: Date): string {
  const parts = getLocalDateTimeParts(date);
  const y = String(parts.year).padStart(4, '0');
  const m = String(parts.month).padStart(2, '0');
  const d = String(parts.day).padStart(2, '0');
  const h = String(parts.hour).padStart(2, '0');
  const min = String(parts.minute).padStart(2, '0');
  const s = String(parts.second).padStart(2, '0');
  return `${y}-${m}-${d} ${h}:${min}:${s}`;
}

/** 短期记忆时间标记使用的北京时间文本：YYYY-MM-DD HH:mm 星期X。 */
export function formatCurrentTime(timestamp?: number): string {
  const date = timestamp === undefined ? new Date() : new Date(timestamp);
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: LOCAL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'long',
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} ${get('weekday')}`;
}
