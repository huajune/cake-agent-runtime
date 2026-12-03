import {
  extractMessageText,
  isVisualDescriptionText,
  isVisualSourcePart,
  stripMessageDecorations,
  stripTimeContext,
} from './markers';
import {
  isSelfReportedVisualMessage,
  parseStoredVisualFactSheet,
  type FinalizedVisualFactSheet,
  type VisualFactEntry,
  type VisualSheetIndex,
} from './visual';
import type { CorpusBlock } from '@shared-types/corpus.types';
import { selectCorpusMessages } from './corpus';

export interface CandidateCorpusOptions {
  /** 城市等只接受候选人手打文本的消费方传 false。 */
  includeVisualSelfReports?: boolean;
  visualSheetsByContent?: VisualSheetIndex;
  visualFactsById?: ReadonlyMap<string, VisualFactEntry>;
}

function sheetFor(
  message: string,
  options?: CandidateCorpusOptions,
): FinalizedVisualFactSheet | null | undefined {
  return options?.visualSheetsByContent?.get(stripTimeContext(message).trim());
}

/** 已知原始消息 ID 时只认该消息；纯文本调用只可借用唯一匹配的描述。 */
export function resolveVisualTextSheet(
  text: string,
  messageId: unknown,
  options?: CandidateCorpusOptions,
): FinalizedVisualFactSheet | null | undefined {
  const matched = sheetFor(text, options);
  if (typeof messageId !== 'string' || !options?.visualFactsById) return matched;
  const entry = options.visualFactsById.get(messageId);
  if (
    entry &&
    (isVisualSourcePart(text) ||
      stripTimeContext(text).trim() ===
        stripTimeContext(entry.content ?? entry.sheet.rawDescription).trim())
  ) {
    return entry.sheet.degraded ? null : entry.sheet;
  }
  return isVisualSourcePart(text) ? null : undefined;
}

/** 每条数据库记录只在读取时解码一次，保留消息身份和窗口裁剪所需的时间。 */
export function parseStoredVisualFacts(
  rows: readonly {
    messageId: string;
    content: string;
    visualFacts: unknown;
    timestamp?: string | null;
  }[],
) {
  return rows.flatMap(({ messageId, content, visualFacts, timestamp }) => {
    if (!messageId) return [];
    const sheet = parseStoredVisualFactSheet(visualFacts);
    return sheet && !sheet.degraded ? [{ messageId, content, sheet, timestamp }] : [];
  });
}

/** 纯文本调用方只匹配唯一消息。两个消息使用同样的描述时不能凭正文断定图片身份。 */
export function buildVisualSheetIndex(entries: Iterable<VisualFactEntry>): VisualSheetIndex {
  const index = new Map<string, FinalizedVisualFactSheet | null>();
  for (const { content, sheet } of entries) {
    const key = stripTimeContext(content ?? sheet.rawDescription).trim();
    if (!key) continue;
    index.set(key, index.has(key) ? null : sheet);
  }
  return index;
}

/** 用已保存的描述替换本轮 user 消息上的图片 ID 标签；保留问答顺序和同条手打文本。 */
export function projectSavedVisualMessages(
  messages: readonly unknown[],
  saved: ReadonlyMap<string, VisualFactEntry>,
): readonly unknown[] {
  if (!saved.size) return messages;
  const byTag = new Map<string, VisualFactEntry>();
  for (const entry of saved.values()) {
    if (entry.content) {
      byTag.set('[图片 messageId=' + entry.messageId + ']', entry);
      byTag.set('[表情 messageId=' + entry.messageId + ']', entry);
    }
  }
  return messages.map((message) => {
    if (
      !message ||
      typeof message !== 'object' ||
      !('role' in message) ||
      message.role !== 'user' ||
      !('content' in message)
    )
      return message;
    const parts = Array.isArray(message.content) ? message.content : [message.content];
    const id =
      'messageId' in message && typeof message.messageId === 'string'
        ? message.messageId
        : undefined;
    const resolvePart = (part: unknown) => {
      const text = extractMessageText(part).trim();
      const partId = part && typeof part === 'object' && 'messageId' in part ? part.messageId : id;
      return (
        byTag.get(text) ??
        (isVisualDescriptionText(text) && typeof partId === 'string'
          ? saved.get(partId)
          : undefined)
      );
    };
    if (!parts.some((part) => resolvePart(part)?.content)) return message;
    return {
      ...message,
      content: parts.map((part) => {
        const entry = resolvePart(part);
        return entry?.content
          ? { type: 'text', text: entry.content, messageId: entry.messageId }
          : part;
      }),
    };
  });
}

/** D1：sheet 优先识别简历/证件自陈材料，旧文本标记只作兜底。 */
export function isSelfReportedCandidateMessage(
  message: string,
  sheet?: FinalizedVisualFactSheet | null,
): boolean {
  return (
    !isVisualDescriptionText(message) ||
    (sheet !== null && isSelfReportedVisualMessage(message, sheet))
  );
}

export function keepSelfReportedMessages(
  messages: readonly string[],
  options?: CandidateCorpusOptions,
): string[] {
  return messages.filter((message) =>
    options?.includeVisualSelfReports === false
      ? !isVisualSourcePart(message)
      : isSelfReportedCandidateMessage(message, sheetFor(message, options)),
  );
}

export function hasSelfReportedPhoneProvenance(
  phone: string | null | undefined,
  messages: readonly string[],
  options?: CandidateCorpusOptions & { prefiltered?: boolean },
): boolean {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (digits.length < 7) return true;
  const corpus = options?.prefiltered ? messages : keepSelfReportedMessages(messages, options);
  return corpus.some((message) => message.replace(/\D/g, '').includes(digits));
}

/**
 * 候选人**自陈**原文的唯一语料选择器（user 角色，剥引用块/时间后缀/视觉描述），
 * 保持会话顺序。claim 的 quote 验证与 admission 准入共用它。
 *
 * 必须剔除视觉来源：`save_image_description` 把 vision 描述回写进 user 消息，第三方截图里
 * 的手机号、年龄门槛会与候选人手打文本并列——不剔除等于把"截图里出现过"当成"候选人说过"。
 * 逐 part 判定而非整条：多模态 content 扁平化后描述前挂着 `[图片 messageId=…]` 占位标签，
 * 消息级 startsWith 判据会落空。候选人自己的简历图片是自陈材料，按既有裁定保留。
 *
 * 自有材料判定 sheet 优先、文本兜底：`options.visualSheetsByContent` 命中时按 sheet kind
 * 判（resume/certificate 即自陈材料），缺 sheet 才回落 isResumeImageDescription/简历附件行。
 * 文本兜底只认「简历/履历」开头，**证件类描述以证件自身抬头起头、没有可靠文本标记**——
 * 不喂 sheet 就等于把候选人本人的健康证/学生证逐字原话排除在出处池外，
 * 模型引用它填姓名/性别/年龄会被公证判 `source_text_not_found`（见
 * visual-fact-pipeline.md 附录 A：出处门语料 = 手打 + 简历/证件 sheet 消息）。
 */
export function extractCandidateTexts(
  messages: readonly unknown[],
  options?: CandidateCorpusOptions,
): string[] {
  const texts: string[] = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const record = message as Record<string, unknown>;
    if (record.role !== 'user') continue;
    const parts = Array.isArray(record.content) ? record.content : [record.content];
    const selected = parts.flatMap((part) => {
      const text = extractMessageText(part);
      if (!text) return [];
      if (!isVisualSourcePart(text)) return [text];
      if (options?.includeVisualSelfReports === false) return [];
      const id =
        part && typeof part === 'object' && 'messageId' in part ? part.messageId : record.messageId;
      const sheet = resolveVisualTextSheet(text, id, options);
      return sheet !== null && isSelfReportedVisualMessage(text, sheet) ? [text] : [];
    });
    const cleaned = stripMessageDecorations(selected.join(' ').trim());
    if (cleaned) texts.push(cleaned);
  }
  return texts;
}

/**
 * 结构化语料版候选人自陈选择器：先按封闭标签只取 evidence/user，之后复用既有的
 * 引用块、时间后缀与视觉来源清洗。teaching/tool_result 永不进入候选人出处池。
 */
export function extractCandidateTextsFromCorpus(
  blocks: readonly CorpusBlock[],
  options?: CandidateCorpusOptions,
): string[] {
  return extractCandidateTexts(
    selectCorpusMessages(blocks, { domains: ['evidence'], roles: ['user'] }),
    options,
  );
}
