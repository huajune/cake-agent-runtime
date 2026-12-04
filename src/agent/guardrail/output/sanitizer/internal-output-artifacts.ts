/** 供 Runner 识别可机械清理的代码、信封与工具残文。出站泄漏判定由 Jev 完成。 */

const STAGE_TERMS = [
  '阶段已切换',
  '阶段切换到',
  '阶段推进到',
  '当前阶段策略',
  '阶段成功标准',
  'effectiveStageStrategy',
  'nextStage',
  'currentStage',
  'fromStage',
  'disallowedActions',
  'successCriteria',
  'primaryGoal',
] as const;

const TOOL_NAMES = [
  'advance_stage',
  'duliday_job_list',
  'duliday_interview_precheck',
  'duliday_interview_booking',
  'invite_to_group',
  'request_handoff',
  'skip_reply',
  'raise_risk_alert',
  'geocode',
  'recall_history',
  'save_image_description',
  'send_store_location',
] as const;

/**
 * 工具调用 XML 标签形态——**泄漏检测与残文剥离共用的单一真相源**。
 *
 * 泄漏检测和残文剥离必须共用同一份标签来源；否则新增形态只在一侧生效时，
 * `isToolCallArtifactOnly` 会在检测前置闸直接短路，导致裸 XML 残文既未拦截也未剥离。
 */
const TOOL_CALL_XML_TAG_SOURCE =
  '<\\/?(?:tool_call|tool_use|invoke|parameter|function(?:_calls?)?|thinking|antthinking|antml[\\w:-]*)\\b[^>]*>';

/**
 * Provider 降级时可能把推理独白混入候选人可见文本。每条模式只锚定已知形态，
 * 不扩成通用语义判断。
 */
const INTERNAL_REASONING_PATTERNS: readonly RegExp[] = [
  /^(?:Now\s+)?confirmed\s+\d+\s+results?\s+(?:twice|\d+\s+times?)[.!]?\s*Proceed(?:ing)?\s+with\s+(?:the\s+)?(?:script|group invite)\b[^\n]*$/im,
  /^(?:I\s+(?:should|need to|will)|Let's)\b[^\n]{0,160}\b(?:reply|respond|answer|ask|tell|proceed|invite)\b[^\n]*$/im,
  /^(?:我(?:现在)?(?:应该|需要)|接下来(?:应该|需要))(?:简洁地|直接|先)?(?:回答|回复|询问|说明|告诉|确认|处理)[^\n]*$/m,
  /^根据(?:本轮)?工具查询结果[，,:：]?[^\n]*(?:应该|需要|接下来|先|回答|回复|推荐|询问|告诉候选人)[^\n]*$/m,
];

/**
 * 自检/思考段标题行（2026-09-02 生产两例：正文后追加「---/自检说明：/1./2./3./4.」逐条复盘，
 * 以及残缺推理标签 `<antmlinking>` 起头整段推演后才是正文，均穿透旧词库整段投递）。
 * 只认独占一行的封闭标题词形；正文里的"说明："、"分析："等通用词不入表。
 * 命中后走常规 repair 且禁止 fail-open，不做段落切割。
 */
const SELF_CHECK_HEADING_PATTERN =
  /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*{1,2})?[【\[（(]?[ \t]*(?:自检(?:说明|清单|结果|记录|过程|项|通过|完成)?|自我(?:检查|核对|审查)|发送前(?:自检|检查|核对)|思考过程|内部(?:说明|思考|检查)|回复思路|self[- ]?check(?:list)?|reasoning|thinking|analysis)[ \t]*[】\]）)]?(?:\*{1,2})?[ \t]*[:：]?[ \t]*$/imu;

/**
 * Provider / 鉴权错误文案（2026-10-16 生产 trace batch_6ad1b1a2ce406a6aeedb235e_1792130951637）：
 * 零工具回合里模型在 reasoning 中演了一段 `<result><error>InvalidApiKeyError</error></result>`，
 * 正文写成「## API密钥错误 … ANTHROPIC_API_KEY … console.anthropic.com」五段原样投递；同时间窗
 * 781 次 llm_execution 无一例 401，是模型臆造而非真实鉴权失败。这些词形在候选人话术里零出现，
 * 只要进入正文即泄漏。
 */
const PROVIDER_AUTH_ERROR_PATTERN =
  /API\s*密钥|api[\s_-]*key|ANTHROPIC_API_KEY|console\.anthropic\.com|环境变量配置|InvalidApiKeyError|invalid_api_key/i;

/**
 * 整条回复以 markdown 标题起头（`## API密钥错误`）：候选人话术从不以标题开场，这是模型把
 * 技术文档/系统说明当回复的形态信号（近 30 天生产 24,075 条投递回复中仅上述一例命中）。
 * 只锚定回复首行；正文中段的 `#` 行由 sanitizer 剥标记，不在此判泄漏。
 */
const MARKDOWN_HEADING_START_PATTERN = /^\s*#{1,6}[ \t]+\S/;

const PATTERNS: RegExp[] = [
  // 模型把阶段术语 / 内部状态字段直接说出来
  new RegExp(STAGE_TERMS.map(escapeRegex).join('|')),
  // 阶段流转状态回声（例如“已切换到岗位咨询阶段，等待候选人反馈意向”）
  /已切换到[^。！？\n]{0,30}阶段[，,。；;\s]*(?:现在)?等待候选人(?:反馈|回应|回复|确认)[^。！？\n]{0,30}/,
  // 等待候选人补 X 信息（典型阶段切换回声）
  /等待候选人(?:反馈|回应|回复|提供|补充|确认)\S*(?:信息|意向|选择|结果)/,
  // 工具链结束后把“已经对候选人完成动作”的内部状态当成回复
  /(?:已发送岗位推荐|已给出岗位信息|岗位推荐已发送)[，,。；;\s]*(?:现在)?等待候选人(?:回应|回复|确认)/,
  // 内部评审/阶段达成话术不应发给候选人
  /✅\s*对话已完成/,
  /符合.{0,8}阶段要求/,
  /^[✅❌]\s*[^。！？\n]{0,50}(?:完成|符合|通过|失败|不符合|阶段|要求)/m,
  /【工具调用结果】/,
  // 工具调用回显
  new RegExp(`(?:调用|call|invoke)\\s*(?:${TOOL_NAMES.map(escapeRegex).join('|')})`, 'i'),
  // 工具名标识符出现在候选人可见文本的任何位置都属于泄漏（覆盖 `[duliday_job_list]`、
  // `["geocode", {...}]`、`{"name":"geocode",...}` 等一切携带已注册工具名的形态。
  // repair 以 toolMode:'none' 重写时仍可能把工具调用写成文本，因此工具名也属泄漏信号。
  new RegExp(`\\b(?:${TOOL_NAMES.map(escapeRegex).join('|')})\\b`),
  // 工具调用 JSON 骨架（未注册工具名/MCP 动态工具也能兜住）
  new RegExp(TOOL_CALL_XML_TAG_SOURCE, 'i'),
  // 推理/自我指令自然语言泄漏（只收已实证形态）
  ...INTERNAL_REASONING_PATTERNS,
  SELF_CHECK_HEADING_PATTERN,
  // Provider/鉴权错误文案与标题开场（2026-10-16 API 密钥文案外泄）
  PROVIDER_AUTH_ERROR_PATTERN,
  MARKDOWN_HEADING_START_PATTERN,
  /["']name["']\s*:\s*["'][\w-]+["']\s*,\s*["']arguments["']\s*:/,
  /["']arguments["']\s*:\s*\{/,
  // 整条回复以 JSON 开头（`{"`、`[{`、`["`）——自然语言回复不存在这种开头
  /^\s*(?:\[\s*)?\{\s*["']/,
  /^\s*\[\s*["']/,
  // 工具结果 JSON 残片直接外抛（{"success":true,...}）
  /["']success["']\s*:\s*(?:true|false)/,
  // 代码块（Agent 不应该给候选人发 markdown code fence）
  /^```/m,
];

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 返回命中的 pattern，方便告警里展示具体泄漏形态。
 * 底层形态匹配供清洗和机械修复使用。候选人正文的泄漏判定由 Jev 绑定目录策略。
 */
export function detectOutputLeak(content: string): RegExp | null {
  if (!content) return null;
  for (const pattern of PATTERNS) {
    if (pattern.test(content)) return pattern;
  }
  return null;
}

const INTERNAL_REASONING_BLOCK_PATTERN =
  /<(antthinking|analysis|reasoning)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const INTERNAL_REASONING_TAG_PATTERN = /<\/?(?:antthinking|analysis|reasoning)\b[^>]*>/gi;

/** 只做机械删除：剥推理标签块、残标签和已知独白整行，不生成或改写候选人正文。 */
export function stripInternalReasoningArtifacts(content: string): string {
  const withoutTags = content
    .replace(INTERNAL_REASONING_BLOCK_PATTERN, '')
    .replace(INTERNAL_REASONING_TAG_PATTERN, '');
  return withoutTags
    .split(/\r?\n/)
    .filter((line) => !INTERNAL_REASONING_PATTERNS.some((pattern) => pattern.test(line.trim())))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function isInternalReasoningArtifactOnly(content: string): boolean {
  const text = content?.trim() ?? '';
  if (!text || !detectOutputLeak(text)) return false;
  return stripInternalReasoningArtifacts(text) === '';
}

/**
 * 剥掉 markdown 代码围栏标记（```` ```lang ````），围栏内的正文原样保留。
 *
 * 围栏是本词库里唯一「删掉标记即完整修复」的形态。runner 对 fence-only 命中
 * 走确定性最小修复，不进 LLM 重写，避免结构化正文被压扁。
 *
 * 行为：行首 ``` 标记行整行删除；``` 后跟正文的行只删标记保留正文；压缩多余空行。
 */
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

// —— 残文与跨域形态识别（守卫审计 P0-2 / P0-3）————————————————

/**
 * 工具调用骨架：XML 标签、`toolName(args)` 调用式、字面量与括号。
 *
 * 修正：
 * - XML 交替组补 `function(?:_calls?)?`、`thinking` 与残缺 `antml*` 标签——生产实测漏杀
 *   `<function invite_to_group>`（rewrite 编出"已经拉你进群了"并投递）与
 *   `</thinking>\n<function=skip_reply>`（旧组只匹配 function_call/s）；
 * - 补 `<parameter…>值` 剥除——XML 形态的参数值不带引号（`<parameter=city>上海`），
 *   字符串字面量模式剥不掉，残渣带汉字致整条漏判为"非残文"流进 rewrite。
 *   值吃到下一个 `<` 为止，闭合标签缺失（截断输出）也能剥净。
 */
const TOOL_CALL_SKELETON_PATTERNS: readonly RegExp[] = [
  /<parameter\b[^>]*>[^<]*/gi,
  new RegExp(TOOL_CALL_XML_TAG_SOURCE, 'gi'),
  new RegExp(`\\b(?:${TOOL_NAMES.map(escapeRegex).join('|')})\\s*\\([^()]*\\)`, 'g'),
  /(["'])(?:\\.|(?!\1)[^\\])*\1/g,
  new RegExp(`\\b(?:${TOOL_NAMES.map(escapeRegex).join('|')})\\b`, 'g'),
  /\b(?:true|false|null|name|arguments|parameters?)\b/gi,
  /[\d\s{}[\]<>()=,:;.、，。：；"'`|/\\-]+/g,
];

/**
 * JSON 信封：模型把本想发的正文包进 JSON 信封再当回复吐出
 * （`{"agent_response":"好的，我帮你…"}`、`{"censorStatus":"ok","_replyInstruction":"…"}`）。
 *
 * 这种形态会被 isToolCallArtifactOnly 误判成纯残文整轮静默——字符串字面量剥离把信封里的
 * 完整好回复连壳一起剥掉。正解与剥围栏同型：确定性拆封、逐字放出正文。
 *
 * 防反例：`{"type":"tool_use","name":"request_handoff","input":{"reason":"…"}}` 的 reason
 * 同样是长中文，但那是内部升级理由不是候选人话术——含 type/name/input/arguments 等调用
 * 结构键的对象一律不拆，维持静默。
 *
 * 第二类反例（2026-09-11 / 09-16 生产各一例）：模型没发起 skip_reply 调用，把它的参数
 * `{"reason":"候选人回复纯确认词'好'，上轮已完成预约成功回执，无新诉求"}` 当正文吐出。
 * reason 是工具参数、值是复盘用的内部理由，拆封放出即把内心独白发给候选人。
 * 因此 reason / reasonCode / riskType 等已注册工具的参数键同样不拆；顶层任一字符串值
 * 就是已注册工具名（`{"action":"skip_reply",…}`）也不拆。这类信封由
 * isSkipIntentEnvelope 单独识别为"沉默意图"，其余交回残文判定。
 */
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
  // 仅取顶层字符串值里"像候选人话术"的候选：中文量足够、自身无任何泄漏形态、
  // 非技术文档，且键名不是内部笔记键。恰好一条才拆——多条无法确定哪条是正文，宁可维持原收敛。
  const pool = slotEntries.length > 0 ? slotEntries : entries;
  const candidates = pool
    .filter(([key]) => !isEnvelopeInternalNoteKey(key))
    .map(([, value]) => value)
    .filter(
      (value): value is string =>
        typeof value === 'string' &&
        countHanChars(value) >= ENVELOPE_MIN_HAN_CHARS &&
        !detectOutputLeak(value) &&
        !hasTechnicalDocumentationShape(value),
    );
  if (candidates.length !== 1) return null;
  return candidates[0].trim();
}

/**
 * 空回复槽位信封：模型自造结构化输出，回复槽位（agent_reply / reply / response / answer / text）
 * 全部为空、其余键只是意图/思考笔记。这里只判断结构，不授予沉默权限；Runner 必须核对
 * 确认收尾的历史/消息准入和本轮零工具调用，符合才 skipped，否则进入受控修复。
 * 带 scene/action、调用结构或转人工/告警参数键的信封不算，避免绕过场景准入或吞掉风险处置；
 * reason 单独可作内部笔记；其余非空字段必须是已知内部笔记字符串，未知字段不能被静默吞掉。
 */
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

/**
 * 沉默意图信封：整条首版是 skip_reply 的参数 JSON（模型想沉默但没走工具调用，把参数
 * 当正文吐出）。skip_reply 的参数只有 `scene` + `reason`（scene 为可选出现的场景枚举字符串），
 * 因此接受的形态是：
 * - `{"reason":"…"}` / `{"scene":"…","reason":"…"}`；
 * - `{"action"|"name"|"tool"|"tool_name"|"function":"skip_reply","reason":"…"}`；
 * - `{"type":"tool_use","name":"skip_reply","input":{"scene":"…","reason":"…"}}` 类嵌套调用结构。
 *
 * 带 reasonCode / riskType 等其它工具参数键、或点名其它工具的信封都不算——那是转人工/
 * 告警意图的残文，仍按 isToolCallArtifactOnly 收敛为转人工。
 *
 * 与元叙述旁白同型：模型表达的真实意图就是本轮不回复，正确结局是整轮静默（skipped），
 * 不进 rewrite（重写出来仍是不该发的插话），也不新增人工介入。
 */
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

/**
 * 整条回复只是工具调用残文——模型没发起工具调用，而是把调用语法当正文吐了出来，
 * 例如 XML、JSON、函数调用或裸工具名。
 *
 * 这种输入不能进 rewrite：泄漏反馈要求"其余内容逐字保留"，而残文剥完无一字可留，
 * 指令会退化成自由创作。正确结局与元叙述旁白同型：整轮静默。
 *
 * 判据：剥掉工具调用骨架与字面量后，不再剩下任何可读字符（汉字/字母）。
 * 可拆封的 JSON 信封（见 tryUnwrapEnvelopeReply）不算残文——里面有完整正文可放出，
 * 静默会把好回复一起吞掉。
 */
export function isToolCallArtifactOnly(content: string): boolean {
  const text = content?.trim() ?? '';
  if (!text) return false;
  if (!detectOutputLeak(text)) return false;
  if (tryUnwrapEnvelopeReply(text) !== null) return false;
  const residue = TOOL_CALL_SKELETON_PATTERNS.reduce(
    (acc, pattern) => acc.replace(pattern, ''),
    text,
  );
  return !/[\p{Script=Han}A-Za-z]/u.test(residue);
}

/**
 * 技术文档形态：markdown 表格/标题、JSON 键值对、长驼峰标识符、接口术语。
 *
 * 用于给"剥围栏即完整修复"的确定性快通道加前置闸：模型可能整篇答成跨域技术内容
 * （接口设计、JSON 示例、字段映射表），围栏只是最表层的问题，剥掉后词库不再命中，
 * 快通道会把整篇逐字放行给候选人。
 *
 * 要求至少两类信号同时出现：报名表模板（逐项"姓名："）不含其中任何一类，最小修复
 * 路径不受影响。
 */
const TECHNICAL_DOC_PATTERNS: readonly RegExp[] = [
  /^\s*\|[^\n|]*\|[^\n|]*\|/m,
  /^\s*#{1,6}\s+\S/m,
  /["'][\w-]+["']\s*:\s*(?:["'\d[{]|true|false|null)/,
  /\b[a-z]+[A-Z][a-zA-Z0-9]{2,}\b|\b[A-Z][a-z]+[A-Z][a-zA-Z0-9]{2,}\b/,
  /接口|字段|参数名|返回值|数据库|整型|字符串|透传|前端|后端|调用方|存储/,
];

export function hasTechnicalDocumentationShape(content: string): boolean {
  const text = content?.trim() ?? '';
  if (!text) return false;
  return TECHNICAL_DOC_PATTERNS.filter((pattern) => pattern.test(text)).length >= 2;
}
