import { stripReasoningMarkup } from './model-output-artifacts';

/**
 * 时间标记正则表达式。
 * 匹配历史消息中注入的时间标记，防止模型模仿输出。
 */
const TIME_MARKER_PATTERN =
  /[\[【](?:消息发送时间[:：]|t:|当前时间[:：])[^\]\】\n]*(?:[\]\】]|$)/gm;
/**
 * 视觉消息占位符（`[图片消息]` / `[表情消息]`）只服务于模型读历史，不应发给候选人。
 */
const VISUAL_PLACEHOLDER_PATTERN = /\[(?:图片|表情)消息\]\s?/g;

/**
 * markdown 标题标记（行首 `#`~`######` + 空白）。企微不渲染 markdown，候选人会看到裸
 * `## `；只剥标记，保留标题正文。
 */
const MARKDOWN_HEADING_MARKER_PATTERN = /^[ \t]*#{1,6}[ \t]+(?=\S)/gm;

/**
 * 兼容历史工具结果及模型自造的岗位模板元标题。若标题前后带空行，MessageSplitter
 * 会把它单独发成一条消息。匹配刻意限制为独立整行，并覆盖“推荐岗位话术模板”一类
 * 受限变体；普通候选人话术里的“推荐这个岗位”不会命中。
 */
const INTERNAL_JOB_CARD_BANNER_LINE_PATTERN =
  /^(?:>\s*)?(?:📣\s*)?(?:\*\*)?(?:(?:候选人)?(?:岗位推荐|推荐(?:岗位)?))(?:对话用|对话|话术|用)?模板(?:\*\*)?(?:\s*[：:（(].*)?$/;

/**
 * 只剥时间标记，不做其它清洗。供出站守卫在审查前移除模型模仿短期记忆注入格式
 * 产生的噪声。刻意不复用 formatReply()——它会剥反引号，破坏
 * internal_output_leak 的围栏检测与 fence_stripped 修复路径。
 */
export function stripTimeMarkers(text: string): string {
  if (!text || typeof text !== 'string') return text;
  return cleanWhitespace(removeTimeMarkers(text));
}

export function formatReply(text: string): string {
  if (!text || typeof text !== 'string') return text;

  const withoutPlaceholders = stripReasoningMarkup(text).replace(VISUAL_PLACEHOLDER_PATTERN, '');
  const withoutBanner = removeInternalJobCardBanner(removeTimeMarkers(withoutPlaceholders));
  const plainText = removeMarkdownDecoration(withoutBanner);
  return removeEmptyResidue(cleanWhitespace(plainText));
}

function removeTimeMarkers(text: string): string {
  return text.replace(TIME_MARKER_PATTERN, '').trim();
}

function removeInternalJobCardBanner(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !INTERNAL_JOB_CARD_BANNER_LINE_PATTERN.test(line.trim()))
    .join('\n')
    .trim();
}

function removeMarkdownDecoration(text: string): string {
  return text
    .replace(MARKDOWN_HEADING_MARKER_PATTERN, '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .replace(/`/g, '');
}

function cleanWhitespace(text: string): string {
  const cleaned = text.replace(/\n{3,}/g, '\n\n');
  const paragraphs = cleaned.split(/\n\n/);
  const processedParagraphs = paragraphs
    .map((paragraph) =>
      paragraph
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .join('\n'),
    )
    .filter((paragraph) => paragraph.length > 0);

  return processedParagraphs.join('\n\n');
}

function removeEmptyResidue(text: string): string {
  return /^[\s✅【】\[\]（）()，,。.!！?？:：;；\-_*]+$/.test(text) ? '' : text;
}
