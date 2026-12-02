const SELF_INTRO_PREFIXES = [
  '你好，我是',
  '您好，我是',
  '你好我是',
  '您好我是',
  '我是',
  '我叫',
] as const;
const SELF_INTRO_VALUE_BOUNDARIES = [
  '\n',
  '\r',
  '，',
  ',',
  '。',
  '！',
  '!',
  '？',
  '?',
  '；',
  ';',
  ' ',
] as const;

/**
 * 加好友后的「我是 X / 我叫 X」首行是昵称自报，不是位置证据。
 * 只按封闭前缀与边界做字符遮罩，保持后续命中的原始下标不变。
 */
export function maskSelfIntroductionValue(
  message: string,
  keepValue?: (value: string) => boolean,
): string {
  return message
    .split('\n')
    .map((line) => maskSelfIntroductionLine(line, keepValue))
    .join('\n');
}

function maskSelfIntroductionLine(line: string, keepValue?: (value: string) => boolean): string {
  const leadingSpaces = line.length - line.trimStart().length;
  const remainder = line.slice(leadingSpaces);
  const prefix = SELF_INTRO_PREFIXES.find((candidate) => remainder.startsWith(candidate));
  if (!prefix) return line;
  const afterPrefix = leadingSpaces + prefix.length;
  const valueStart = line.length - line.slice(afterPrefix).trimStart().length;
  let valueEnd = line.length;
  for (const boundary of SELF_INTRO_VALUE_BOUNDARIES) {
    const index = line.indexOf(boundary, valueStart);
    if (index >= valueStart && index < valueEnd) valueEnd = index;
  }
  if (valueEnd <= valueStart || keepValue?.(line.slice(valueStart, valueEnd))) return line;
  return `${line.slice(0, valueStart)}${' '.repeat(valueEnd - valueStart)}${line.slice(valueEnd)}`;
}
