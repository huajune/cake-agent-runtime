import { BUILT_IN_TOOL_CONTRACTS } from '@tools/tool-contracts';

const TOOL_NAMES = Object.keys(BUILT_IN_TOOL_CONTRACTS);
const TOOL_IDENTIFIER = String.raw`\b(?:${TOOL_NAMES.join('|')})\b`;
const TOOL_CALL_XML_TAG_SOURCE =
  '<\\/?(?:tool_call|tool_use|invoke|parameter|function(?:_calls?)?|think(?:ing)?|antthinking|analysis|reasoning|antml[\\w:-]*)\\b[^>]*>';

const OUTPUT_PROTOCOL_PATTERNS = [
  // 正文里的显式推理/答案分区。即使分区后还有正常答复，也必须整稿复审。
  /^\s*(?:\*\*)?(?:final answer|internal (?:analysis|reasoning)|chain of thought|内部思考|推理过程|最终回答)\s*[:：]/imu,
  new RegExp(TOOL_IDENTIFIER),
  new RegExp(TOOL_CALL_XML_TAG_SOURCE, 'i'),
  /["']name["']\s*:\s*["'][\w-]+["']\s*,\s*["']arguments["']\s*:/,
  /["']arguments["']\s*:\s*\{/,
  /^\s*(?:\[\s*)?\{\s*["']/,
  /^\s*\[\s*["']/,
  /["']success["']\s*:\s*(?:true|false)/,
  /^\s*```/m,
];

/** 逐稿检查输出协议，剥离后的待发正文也要重新检查。 */
export function hasOutputProtocol(text: string): boolean {
  return OUTPUT_PROTOCOL_PATTERNS.some((pattern) => pattern.test(text));
}

/** 成对的推理标签连同内容一起剥离，落单标签只去掉标记。 */
export function stripReasoningMarkup(text: string): string {
  return stripPairedReasoning(text)
    .replace(/<\/?(?:think|antthinking|analysis|reasoning)\b[^>]*>/gi, '')
    .trim();
}

/** 仅剥离有边界的整段。落单标签保留给协议检查，不能把无边界分析当正文。 */
export function stripPairedReasoning(text: string): string {
  return text
    .replace(/<(think|antthinking|analysis|reasoning)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .trim();
}

export function isReasoningMarkupOnly(text: string): boolean {
  return !!text.trim() && stripReasoningMarkup(text) === '';
}

/** 移除代码围栏，保留报名表等正文供二审。 */
export function stripMarkdownCodeFences(content: string): string {
  return content
    .split('\n')
    .map((line) => {
      if (!/^\s*```/.test(line)) return line;
      const rest = line.replace(/^\s*`{3,}[\w-]*\s*/, '');
      return rest === '' ? null : rest;
    })
    .filter((line): line is string => line !== null)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** XML 参数、函数调用及 JSON 字面量都属于工具骨架，残留正文需另行处理。 */
const TOOL_CALL_SKELETON_PATTERNS: readonly RegExp[] = [
  /<parameter\b[^>]*>[^<]*/gi,
  new RegExp(TOOL_CALL_XML_TAG_SOURCE, 'gi'),
  new RegExp(`${TOOL_IDENTIFIER}\\s*\\([^()]*\\)`, 'g'),
  /(["'])(?:\\.|(?!\1)[^\\])*\1/g,
  new RegExp(TOOL_IDENTIFIER, 'g'),
  /\b(?:true|false|null|name|arguments|parameters?)\b/gi,
  /[\d\s{}[\]<>()=,:;.、，。：；"'`|/\\-]+/g,
];

/** 工具调用或处置参数中的 reason 等字段不能拆成候选人正文。 */
const ENVELOPE_TOOL_STRUCTURE_KEYS = new Set([
  'type',
  'name',
  'tool',
  'toolname',
  'tool_name',
  'function',
  'input',
  'arguments',
  'parameters',
  // 已注册工具的参数键（skip_reply / request_handoff / raise_risk_alert）
  'scene',
  'action',
  'reason',
  'reasoncode',
  'risktype',
  'actionadvice',
  'missingjobinfo',
]);
const TOOL_NAME_SET: ReadonlySet<string> = new Set(TOOL_NAMES);
const ENVELOPE_MIN_HAN_CHARS = 6;

/**
 * 信封回复槽位键：模型自造结构化输出时放候选人正文的键名。槽位键存在时正文只能从槽位取；
 * 槽位全空仍须经回合准入判定才可静默（2026-10-13 trace …_1791860105040 / 复核 [12]：
 * `{"agent_reply":"","candidate_intention":"确认收尾","thought":"候选人回复"好"是纯确认词…应沉默收尾"}`
 * 旧逻辑取「唯一 ≥6 汉字值」= thought 当正文投递）。
 */
const ENVELOPE_REPLY_SLOT_KEYS = new Set([
  'agent_reply',
  'agent_response',
  'reply',
  'reply_text',
  'final_reply',
  'response',
  'answer',
  'text',
]);
/** 键名任一分段命中即为内部笔记键，其值永远不得入选正文（无论中文量多少）。 */
const ENVELOPE_INTERNAL_NOTE_KEY_SEGMENTS = new Set([
  'note',
  'notes',
  'thought',
  'thoughts',
  'thinking',
  'reasoning',
  'rationale',
  'analysis',
  'intention',
  'intent',
  'plan',
  'planning',
  'stage',
]);
function envelopeKeySegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isEnvelopeReplySlotKey(key: string): boolean {
  return ENVELOPE_REPLY_SLOT_KEYS.has(key.toLowerCase());
}

function isEnvelopeInternalNoteKey(key: string): boolean {
  return envelopeKeySegments(key).some((segment) =>
    ENVELOPE_INTERNAL_NOTE_KEY_SEGMENTS.has(segment),
  );
}

function isBlankEnvelopeValue(value: unknown): boolean {
  return (
    value === null || value === undefined || (typeof value === 'string' && value.trim() === '')
  );
}

function countHanChars(text: string): number {
  return text.match(/\p{Script=Han}/gu)?.length ?? 0;
}

function parseJsonObjectEnvelope(content: string): Record<string, unknown> | null {
  const text = content?.trim() ?? '';
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null; // 解析不了的伪 JSON 不猜测，交回残文判定/常规 repair
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

function namesRegisteredTool(value: unknown): boolean {
  return typeof value === 'string' && TOOL_NAME_SET.has(value.trim());
}

export function tryUnwrapEnvelopeReply(content: string): string | null {
  const record = parseJsonObjectEnvelope(content);
  if (!record) return null;
  if (Object.keys(record).some((key) => ENVELOPE_TOOL_STRUCTURE_KEYS.has(key.toLowerCase()))) {
    return null;
  }
  if (Object.values(record).some(namesRegisteredTool)) return null;
  const entries = Object.entries(record);
  const slotEntries = entries.filter(([key]) => isEnvelopeReplySlotKey(key));
  // 回复槽位键存在时正文只能来自槽位：槽位全空也不能把 thought/意图之类内部笔记
  // 顶上来当正文。是否允许静默由 Runner 结合真实回合准入判定。
  if (slotEntries.length > 0 && slotEntries.every(([, value]) => isBlankEnvelopeValue(value))) {
    return null;
  }
  // 只取唯一可拆的正文。正文的语义在拆封后由 Jev 再审。
  const pool = slotEntries.length > 0 ? slotEntries : entries;
  const candidates = pool
    .filter(([key]) => !isEnvelopeInternalNoteKey(key))
    .map(([, value]) => value)
    .filter(
      (value): value is string =>
        typeof value === 'string' &&
        countHanChars(value) >= ENVELOPE_MIN_HAN_CHARS &&
        !hasOutputProtocol(value) &&
        !hasTechnicalDocumentationShape(value),
    );
  if (candidates.length !== 1) return null;
  return candidates[0].trim();
}

/** 回复槽位全空、其余均为模型笔记时交给 Runner 修复。 */
export function isEmptyReplySlotEnvelope(content: string): boolean {
  const record = parseJsonObjectEnvelope(content);
  if (!record) return false;
  const keys = Object.keys(record);
  if (
    keys.some(
      (key) =>
        key.toLowerCase() !== 'reason' && ENVELOPE_TOOL_STRUCTURE_KEYS.has(key.toLowerCase()),
    )
  ) {
    return false;
  }
  if (Object.values(record).some(namesRegisteredTool)) return false;
  const entries = Object.entries(record);
  const hasUnknownContent = entries.some(
    ([key, value]) =>
      !isEnvelopeReplySlotKey(key) &&
      !isBlankEnvelopeValue(value) &&
      !(
        typeof value === 'string' &&
        (key.toLowerCase() === 'reason' || isEnvelopeInternalNoteKey(key))
      ),
  );
  if (hasUnknownContent) return false;
  const slotEntries = entries.filter(([key]) => isEnvelopeReplySlotKey(key));
  return slotEntries.length > 0 && slotEntries.every(([, value]) => isBlankEnvelopeValue(value));
}

/** skip_reply 可有具名或嵌套参数。Runner 结合确认收尾场景、会话历史和本轮工具执行决定能否静默。 */
const SKIP_ENVELOPE_TOOL_ID_KEYS = new Set([
  'action',
  'name',
  'tool',
  'toolname',
  'tool_name',
  'function',
]);
const SKIP_ENVELOPE_NESTED_ARGS_KEYS = new Set(['input', 'arguments', 'parameters']);
const SKIP_ENVELOPE_ARG_KEYS = new Set(['reason', 'scene']);
const SKIP_REPLY_TOOL_NAME = 'skip_reply';

export function isSkipIntentEnvelope(
  content: string,
  requiredScene?: 'confirmation_closure',
): boolean {
  const record = parseJsonObjectEnvelope(content);
  if (!record) return false;
  let nestedArgs: Record<string, unknown> | null = null;
  for (const [key, value] of Object.entries(record)) {
    const normalized = key.toLowerCase();
    if (SKIP_ENVELOPE_NESTED_ARGS_KEYS.has(normalized)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      nestedArgs = value as Record<string, unknown>;
      continue;
    }
    if (SKIP_ENVELOPE_TOOL_ID_KEYS.has(normalized)) {
      if (typeof value !== 'string' || value.trim() !== SKIP_REPLY_TOOL_NAME) return false;
      continue;
    }
    if (normalized === 'type') {
      if (typeof value !== 'string' || !/^(?:tool_use|function|tool_call)$/i.test(value.trim())) {
        return false;
      }
      continue;
    }
    if (normalized === 'id') continue;
    if (normalized === 'reason') continue;
    if (normalized === 'scene') {
      if (typeof value !== 'string') return false;
      continue;
    }
    return false;
  }
  if (
    nestedArgs &&
    !Object.keys(nestedArgs).every((key) => SKIP_ENVELOPE_ARG_KEYS.has(key.toLowerCase()))
  ) {
    return false;
  }
  if (nestedArgs && 'scene' in nestedArgs && typeof nestedArgs.scene !== 'string') return false;
  if (requiredScene && (nestedArgs ?? record).scene !== requiredScene) return false;
  const reason = (nestedArgs ?? record).reason;
  return typeof reason === 'string' && reason.trim() !== '';
}

/** 有且仅有工具骨架时转人工。信封中有可拆正文时优先拆封送审。 */
export function isToolCallArtifactOnly(content: string): boolean {
  const text = content?.trim() ?? '';
  if (!text) return false;
  if (!hasOutputProtocol(text)) return false;
  if (tryUnwrapEnvelopeReply(text) !== null) return false;
  const residue = TOOL_CALL_SKELETON_PATTERNS.reduce(
    (acc, pattern) => acc.replace(pattern, ''),
    text,
  );
  return !/[\p{Script=Han}A-Za-z]/u.test(residue);
}

/** 组合出现的表格、标题、JSON 和代码标识符交给常规修复。 */
const TECHNICAL_DOC_PATTERNS: readonly RegExp[] = [
  /^\s*\|[^\n|]*\|[^\n|]*\|/m,
  /^\s*#{1,6}\s+\S/m,
  /["'][\w-]+["']\s*:\s*(?:["'\d[{]|true|false|null)/,
  /\b[a-z]+[A-Z][a-zA-Z0-9]{2,}\b|\b[A-Z][a-z]+[A-Z][a-zA-Z0-9]{2,}\b/,
];

export function hasTechnicalDocumentationShape(content: string): boolean {
  const text = content?.trim() ?? '';
  if (!text) return false;
  return TECHNICAL_DOC_PATTERNS.filter((pattern) => pattern.test(text)).length >= 2;
}
