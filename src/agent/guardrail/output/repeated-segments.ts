import { stripTimeContext } from '@resolution/signal/markers';

const REPEAT_WINDOW = 8;
const MIN_REPEAT_LENGTH = 16;
const RESEND_MARKERS = ['再发一遍', '重新发一遍', '再发一次', '重新发我', '重发'] as const;

/**
 * 删除与近期真实投递分段全等的长分段。只做去空白标点后的机械全等比较，
 * 不做相似度或“不满意/无岗”等语义判断；候选人明确要求重发时原样保留。
 */
export function pruneRepeatedSegments(
  text: string,
  recentAssistantTexts: readonly string[] | undefined,
  userMessage: string | undefined,
  lastReplyParts: readonly string[] = [],
): { text: string; droppedSegments: string[] } {
  if (
    !recentAssistantTexts?.length ||
    RESEND_MARKERS.some((marker) => userMessage?.includes(marker))
  ) {
    return { text, droppedSegments: [] };
  }

  const delivered = recentAssistantTexts
    .slice(-REPEAT_WINDOW)
    .flatMap((item) => splitExactRepeatSegments(item))
    .map((item) => normalizeForExactRepeat(item))
    .filter((item) => item.length >= MIN_REPEAT_LENGTH);
  // 通道可能把一句结论和下一句追问拆成两条。只组合上一段连续的真实回复，
  // 只在整段相等时删除，不拼出跨用户回合的“已发”内容。
  const prior = lastReplyParts.slice(-REPEAT_WINDOW).map(normalizeForExactRepeat);
  for (let start = 0; start < prior.length - 1; start++) {
    delivered.push(prior.slice(start).join(''));
  }
  const droppedSegments: string[] = [];
  const kept = splitExactRepeatSegments(text).filter((segment) => {
    const normalized = normalizeForExactRepeat(segment);
    const repeated = normalized.length >= MIN_REPEAT_LENGTH && delivered.includes(normalized);
    if (repeated) droppedSegments.push(segment);
    return !repeated;
  });

  return {
    text: droppedSegments.length > 0 ? kept.join('\n\n') : text,
    droppedSegments,
  };
}

function normalizeForExactRepeat(text: string): string {
  return stripTimeContext(text)
    .replace(/[\s，。！？!?、；;：:~～…\-—"'“”‘’（）()【】\[\]]/g, '')
    .toLowerCase();
}

/** 按出站正文显式段落切分，但保留原字词与标点，避免去重顺带改写未重复内容。 */
function splitExactRepeatSegments(text: string): string[] {
  return text
    .split(/(?:\r?\n){2,}/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}
