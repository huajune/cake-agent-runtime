import { stripMessageDecorations } from '@resolution/signal/markers';

/**
 * 候选人只是在询问某个面试时段是否仍可约，而没有明确要求提交改约。
 *
 * 这里故意只拦截“还有吗 / 有没有”这类强可用性问句；“能不能改到上午”包含明确
 * 改约动作，不属于本函数的命中范围。工具描述仍负责更广泛的语义约束，本函数只做
 * 不可逆改约提交前的确定性兜底。
 */
export function isInterviewSlotAvailabilityInquiryOnly(message: string | undefined): boolean {
  const normalized = message?.replace(/\s+/g, '') ?? '';
  if (!normalized) return false;

  const asksAvailability =
    /(?:面试|场次|时段).{0,12}(?:还有吗|还有么|还有嘛|有没有|还有没有)/.test(normalized) ||
    /(?:还有吗|还有么|还有嘛|有没有|还有没有).{0,12}(?:面试|场次|时段)/.test(normalized) ||
    /(?:还有|有没有|还有没有).{0,12}(?:面试|场次|时段)(?:吗|么|嘛)/.test(normalized);
  if (!asksAvailability) return false;

  const explicitlyRequestsChange =
    /(?:帮我|给我|我要|我想|想要|麻烦)?(?:(?:改约|改期|修改|调整|挪|换)(?:到|成|为|一下|个)?|改(?:到|成|为|一下|个))/.test(
      normalized,
    ) || /(?:那就|就)(?:约|改到|换到)/.test(normalized);

  return !explicitlyRequestsChange;
}

/** 只解析独立选时值（日期、半天、可选钟点）；询问、否定和带其他事项的散文不充当选时。 */
export function selectedInterviewPeriodConflicts(
  time?: string,
  current?: string,
  saved?: string,
): boolean {
  if (!time) return false;
  const hour = /\s(\d{2}):\d{2}/u.exec(time)?.[1];
  if (!hour) return false;
  for (const raw of [current, saved]) {
    const text = stripMessageDecorations(raw ?? '')
      .normalize('NFKC')
      .replace(/[。！!]+$/u, '');
    if (!text) continue;
    const match =
      /^(?:我选|我想约|选|约|那就|就)?(?:今天|明天|后天|周[一二三四五六日天]|\d{4}-\d{2}-\d{2})?(上午|早上|下午|晚上)(?:\s*(?:\d{1,2}(?::\d{2}|点(?:半|\d{1,2}分?)?)|[一二三四五六七八九十两]+点半?))?(?:面试|的|吧|可以|可以的)?$/u.exec(
        text,
      );
    if (match) {
      const h = Number(hour);
      if (match[1] === '下午') return h < 12 || h >= 18;
      if (match[1] === '晚上') return h < 18;
      return h >= 12;
    }
  }
  return false;
}
