import type { CandidateParseResult } from './types';
import { normalizeNumericText } from './numeric-text';

/** 解析与脱敏共用大陆手机号码段和位数；脱敏允许候选人在数字间加分隔符。 */
function mobileDigits(separator = ''): string {
  return `1${separator}[3-9](?:${separator}\\d){9}`;
}

export const CANDIDATE_PHONE_RE = new RegExp(`(?<!\\d)(${mobileDigits()})(?!\\d)`, 'u');
const PHONE_SEPARATOR = '[\\p{Zs}\\t-]*';
const PHONE_FOR_REDACTION_RE = new RegExp(
  `(?<!\\d)(?:\\+?86${PHONE_SEPARATOR})?${mobileDigits(PHONE_SEPARATOR)}(?!\\d)`,
  'gu',
);

/**
 * 全库唯一占位手机号表。
 *
 * prompt canary 注册表只读复用本集合；禁止在 guardrail / prompt 测试里复制第二份号码表。
 */
export const PLACEHOLDER_PHONES: ReadonlySet<string> = new Set([
  '13800138000',
  '13800000000',
  '13900139000',
  '12345678901',
]);

export function parsePhone(text: string): CandidateParseResult<string> | null {
  const match = CANDIDATE_PHONE_RE.exec(normalizeNumericText(text));
  return match
    ? { value: match[1], excerpt: text.slice(match.index, match.index + match[0].length) }
    : null;
}

/** 简历/OCR 容忍 +86、空格和连字符后的手机号解析。 */
export function parseFlexiblePhone(text: string): string | null {
  const compact = normalizeNumericText(text)
    .replace(/(?:\+?86)[-\s]?(?=1\d)/gu, '')
    .replace(/(?<=\d)[-\s](?=\d)/gu, '');
  return parsePhone(compact)?.value ?? null;
}

export function redactCandidatePhones(text: string, replacement: string): string {
  const matches = [...normalizeNumericText(text).matchAll(PHONE_FOR_REDACTION_RE)];
  return matches
    .reverse()
    .reduce(
      (result, match) =>
        result.slice(0, match.index) + replacement + result.slice(match.index + match[0].length),
      text,
    );
}

export function isPlaceholderPhone(phone: string | null | undefined): boolean {
  const normalized = normalizeNumericText(phone ?? '').replace(/\D/g, '');
  if (normalized.length !== 11) return false;
  return PLACEHOLDER_PHONES.has(normalized) || /^1(\d)\1{9}$/.test(normalized);
}

export function isStorableCandidatePhone(phone: string | null | undefined): boolean {
  const normalized = normalizeNumericText(phone ?? '').replace(/\D/g, '');
  return normalized.length === 11 && parsePhone(normalized)?.value === normalized;
}
