import {
  CandidateScheduleConstraintSchema,
  StoredScheduleConstraintSchema,
  SCHEDULE_CONSTRAINT_GUIDANCE,
} from '@resolution/schedule/types';
import { z } from 'zod';
import type { StorageMessageSource, StorageMessageType } from '@enums/storage-message.enum';
import { BRAND_INTENT_POLARITIES } from '@resolution/brand/brand-resolution.types';
import type { PersistedBrandState } from '@resolution/brand/brand-resolution.types';
import { RecommendedJobSummarySchema, type RecommendedJobSummary } from '@resolution/job/types';
import { CANDIDATE_FACT_PRODUCERS, type CandidateFactProducer } from '@resolution/candidate/types';
import { FACT_CONFIDENCE_LEVELS_DESC, factConfidenceRank } from '../confidence-rank';
import {
  StoredHealthCertificateStateSchema,
  type HealthCertificateState,
} from '@resolution/candidate/health-certificate-state';
import { normalizeFactEvidence } from '../fact-evidence';
import { isExpiredTemporalFact } from '../temporal-facts';

export { MAX_FACT_EVIDENCE_CHARS, normalizeFactEvidence } from '../fact-evidence';

// ==================== 0. 结构总览（从这里读） ====================

/**
 * short-term 层的完整结构图。
 *
 * 这是类型级目录，不对应一个被整体读写的 DTO：消息窗口、session hash 与阶段指针
 * 分别由不同存储入口读取。它只负责把本层三个部件及其嵌套关系集中展示出来。
 */
export interface ShortTermMemoryStructure {
  /** 7 天原始消息窗口。 */
  messageWindow: ShortTermMemoryState;
  /** 7 天结构化会话状态；工作台字段因 Redis hash 契约保持平铺。 */
  sessionState: WeworkSessionState;
  /** 会话阶段指针；属于 short-term，但保留独立 `stage:` Redis key。 */
  stage: StageState;
}

/** `factsv2:` hash 的完整结构化会话状态。 */
export interface WeworkSessionState extends SessionWorkbenchState {
  facts: SessionFacts | null;
  /** 本会话中已邀入的兼职群 */
  invitedGroups: InvitedGroupRecord[] | null;
  /** 会话终态（已约面/已转人工/已拒绝/已入职）；复聊 shouldStop 据此停发。可选：旧数据无此键。 */
  terminal?: SessionTerminalState | null;
  /** 候选人最后一次入站消息时间（ISO）；复聊 shouldStop 用「锚点后已回话」停发。可选：旧数据无此键。 */
  lastCandidateMessageAt?: string | null;
  /**
   * 已被系统成功处理（正常回复或有意沉默）的候选人消息时间水位（ISO）。
   * 与 lastCandidateMessageAt 比对可识别被 timeout 静默丢弃的回话（复聊停止判定用）。
   * 可选：旧数据无此键。
   */
  lastProcessedCandidateMessageAt?: string | null;
}

// ==================== 1. 消息窗口 ====================

/** 短期记忆中的单条消息 */
export interface ShortTermMessage {
  /** 存储消息的身份；回调兜底或旧窗口可能缺失。 */
  messageId?: string;
  /** 原始消息时间，毫秒。旧调用方可只提供消息正文。 */
  timestamp?: number;
  role: string;
  content: string;
  source?: StorageMessageSource;
  messageType?: StorageMessageType;
  isSelf?: boolean;
  payloadSource?: string;
}

/** message-window 层 — 当前消息窗口 */
export interface ShortTermMemoryState {
  messages: ShortTermMessage[];
}

// ==================== 2. 工作台与阶段 ====================

/**
 * 阶段状态 — 招聘流程阶段状态。
 *
 * 只有 `currentStage` 一个字段：原先还落
 * `fromStage` / `advancedAt` / `reason` 三个"审计"字段，但它们只写不读。
 * 阶段变迁的真实审计链在 advance_stage 日志、agent_execution_events 与
 * message_processing_records；这里仅保存下一轮要读取的流程指针。
 */
export interface StageState {
  /** 当前这段会话停留在哪个业务阶段。 */
  currentStage: string | null;
}

/** 最近一次 duliday_job_list 的查询签名记录。 */
export interface JobListQueryRecord {
  /** 归一化过滤条件的稳定序列化（见 tools/shared/job-list-query-signature.ts）。 */
  signature: string;
  resultCount?: number | null;
  /** 与查询坐标匹配的地名。查询签名只记录经纬度。 */
  areaName?: string | null;
  /** 执行该查询的 turnId（= 触发消息 messageId）；用于排除同轮 Bull 重试误判。 */
  turnId: string | null;
  updatedAtMs?: number | null;
}

/** session-state 工作台舱字段；由本文件的 hash 总契约组合引用。 */
export interface SessionWorkbenchState {
  /** 每轮覆盖：最后一次 duliday_job_list 调用返回的候选岗位池。 */
  lastCandidatePool: RecommendedJobSummary[] | null;
  /** 最近几轮真正发给候选人的岗位。 */
  presentedJobs: RecommendedJobSummary[] | null;
  /** 本次求职会话累计发生过的推店轮次。 */
  storePresentationRounds?: number | null;
  /** 候选人当前明确在聊或准备报名的岗位。 */
  currentFocusJob: RecommendedJobSummary | null;
  /** 最近一次 duliday_job_list 查询签名（跨轮重复查询检测）。 */
  lastJobListQuery?: JobListQueryRecord | null;
}

export const JobListQueryRecordSchema = z.object({
  signature: z.string(),
  resultCount: z.number().int().nonnegative().nullish(),
  areaName: z.string().nullish(),
  turnId: z.string().nullable(),
  updatedAtMs: z.number().nullable().optional(),
});

export const SessionWorkbenchStateSchema = z.object({
  lastCandidatePool: z.array(RecommendedJobSummarySchema).nullable(),
  presentedJobs: z.array(RecommendedJobSummarySchema).nullable(),
  storePresentationRounds: z.number().int().nonnegative().nullable().optional(),
  currentFocusJob: RecommendedJobSummarySchema.nullable(),
  lastJobListQuery: JobListQueryRecordSchema.nullable().optional(),
});

// ==================== 3. 提取 schema（LLM 输出结构） ====================

/** 面试信息 schema */
export const InterviewInfoSchema = z.object({
  name: z.string().nullable().describe('姓名'),
  phone: z.string().nullable().describe('联系方式'),
  gender: z.string().nullable().describe('性别'),
  age: z.string().nullable().describe('年龄'),
  is_student: z.boolean().nullable().describe('是否学生'),
  education: z.string().nullable().describe('学历'),
  has_health_certificate: StoredHealthCertificateStateSchema.describe(
    '健康证与收资表单共用四态：有本地有效、无但接受办理、无且不接受办理、办理中；无法确认对应选项时为 null',
  ),
  experience: z.string().nullable().optional().describe('过往工作经历（公司/岗位/年限）'),
  upload_resume: z.string().nullable().optional().describe('简历附件 URL'),
  height: z.string().nullable().optional().describe('身高（cm）'),
  weight: z.string().nullable().optional().describe('体重（kg）'),
  household_register_province: z.string().nullable().optional().describe('户籍省份'),
});

/**
 * 城市事实（带置信度与证据来源）
 *
 * - evidence 表示城市是如何推导出来的
 * - confidence 目前规则抽取均为 'high'；保留 'low' 给未来扩展
 * - 这里有意只保留当前规则抽取会直接产出的 evidence；
 *   历史上的 conflict / memory_carry_over 属于旧链路或跨轮合成结果，不再由当前 extractor 输出
 */
export const CityFactEvidenceSchema = z.enum([
  'municipality_compact',
  'explicit_city',
  'unique_district_alias',
  'hotspot_alias',
]);

export const CityFactSchema = z.object({
  value: z.string(),
  confidence: z.preprocess(
    (value) => (value === 'low' || value === 'unknown' ? 'medium' : value),
    z.enum(['high', 'medium']),
  ),
  evidence: CityFactEvidenceSchema,
});

export type CityFact = z.infer<typeof CityFactSchema>;
export type CityFactEvidence = z.infer<typeof CityFactEvidenceSchema>;

/**
 * 提取结果（EntityExtractionResult）的 city 字段解析：
 * - 字符串：LLM 原始输出（LLMPreferencesSchema 的 city 是 `string | null`），
 *   归一化为 `{ value, confidence: 'medium', evidence: 'explicit_city' }`
 * - 对象 → 直接校验为 CityFact
 * - null/空串 → null
 *
 * 这是提取态的归一化入口，与落盘态无关：Redis 里的 city 只有事实信封一种形态
 * （见 SessionPreferencesSchema）。
 */
const NullableCityFactSchema = z
  .union([CityFactSchema, z.string(), z.null()])
  .transform((value): CityFact | null => {
    if (value === null) return null;
    if (typeof value === 'string') {
      const trimmed = value.trim().replace(/市$/, '');
      return trimmed ? { value: trimmed, confidence: 'medium', evidence: 'explicit_city' } : null;
    }
    return value;
  });

/**
 * 推迟意向：候选人明确表达"延期/再说/不急/晚点"时记录的事实。
 *
 * badcase 簇 delayed_intent（3azxa3pf 五一后才面 / 1sy7d9ia 下周再说 / kjc5877z 周六日面试 等）：
 * Agent 看到推迟信号仍反复催促 booking，导致候选人拉黑。
 * 沉淀到此字段后，hard-constraints / booking gate 应禁止本轮及后续主动催面。
 */
export const DelayedIntentSchema = z.object({
  /** 推迟到何时（保留原话，如 "五一后" / "下周" / "晚点联系"） */
  until: z.string(),
  /** 触发该判断的原话片段，用于审计与去歧义 */
  raw: z.string(),
});
export type DelayedIntent = z.infer<typeof DelayedIntentSchema>;

const NullableDelayedIntentSchema = DelayedIntentSchema.nullable().default(null);

/**
 * 候选人班次硬约束（结构化版本，与 duliday_job_list 工具的 candidateScheduleConstraint 入参对齐）。
 *
 * 历史 badcase 簇 schedule_constraint_forgotten：候选人在 T1 说"做一休一/每周最多两天/
 * 只周末/只晚班"等班次硬约束，Agent 在 T5+ 调 duliday_job_list 时忘了把约束带上，
 * 推出工作日强排班岗位，候选人到店发现不符。
 *
 * 设计：把 schedule（自由文本）持久化的同时，额外存一份结构化对象，让下游 tool
 * 调用可以直接读取并自动带上 candidateScheduleConstraint 入参，不靠 LLM 记忆。
 */
export const ScheduleConstraintFactSchema = StoredScheduleConstraintSchema;
export type ScheduleConstraintFact = z.infer<typeof ScheduleConstraintFactSchema>;

const NullableScheduleConstraintSchema = ScheduleConstraintFactSchema.nullable().default(null);

/**
 * 候选人明确给出的"未来 X 日期之后才能面试"硬约束。
 *
 * 历史 badcase 簇 future_date_constraint：候选人说"五一回来再说/五月 1 日之后/
 * 5 月 15 日"等明确日期，Agent 继续催"今天/明天能不能面"。
 *
 * 设计：仅持久化能解析成明确日期（YYYY-MM-DD）的信号；
 * 模糊词（"等开学" / "月底" / "下周后"）不入库，让 Agent 调 request_handoff 转人工。
 */
export const AvailableAfterFactSchema = z.object({
  /** YYYY-MM-DD 格式的最早可面试日期；早于该日期的 slot 均视为不可约 */
  date: z.string().describe('YYYY-MM-DD'),
  /** 触发该判断的候选人原话片段，用于审计 */
  raw: z.string(),
});
export type AvailableAfterFact = z.infer<typeof AvailableAfterFactSchema>;

const NullableAvailableAfterSchema = AvailableAfterFactSchema.nullable().default(null);

/**
 * 意向偏好 schema — 提取态（EntityExtractionResult）
 *
 * city 字段为 CityFact 对象（含 confidence/evidence）；LLM 输出的字符串 city
 * 经 NullableCityFactSchema 归一化为对象。
 *
 * 新增字段（与 booking gate / hard-constraints 配套）：
 * - delayed_intent：候选人明确推迟/再说意向
 * - short_term：候选人只能做几天/临时（与 minMonths 岗位互斥）
 * - open_position：候选人"什么岗位都行/X都可以"宽口径（不锁定到 position）
 * - time_windows：候选人给出的可用时间窗口（如"17点后"、"14点前"）
 *
 * 所有新字段均 nullable + default(null)，输入缺字段时解析为 null。
 */
export const PreferencesSchema = z.object({
  // brands 字段已删：品牌唯一真相是 facts.brand，
  // 写入只经 reducer；本字段的存储值在收口后恒 null，模型填了也当场丢弃。
  brand_ids: z
    .array(z.number().int())
    .nullable()
    .optional()
    .describe('意向品牌ID（Boss 岗位标题中的 [brand_id] 数字）'),
  salary: z.string().nullable().describe('意向薪资'),
  position: z.array(z.string()).nullable().describe('意向岗位'),
  schedule: z.string().nullable().describe('意向班次'),
  city: NullableCityFactSchema.describe(
    '意向城市（对象：{ value, confidence, evidence }；LLM 输出的字符串自动归一化为对象）',
  ),
  district: z.array(z.string()).nullable().describe('意向区域'),
  location: z.array(z.string()).nullable().describe('意向地点/商圈'),
  labor_form: z.string().nullable().describe('用工形式'),
  delayed_intent: NullableDelayedIntentSchema.describe(
    '推迟意向：候选人明确表达推迟、暂缓或当前不急于推进的意向时记录，下游禁止本轮及后续主动催面',
  ),
  short_term: z.boolean().nullable().default(null).describe('是否明确表达短期或临时工作意向'),
  open_position: z
    .boolean()
    .nullable()
    .default(null)
    .describe('是否明确不限岗位；为 true 时 position 应留空避免被锁定'),
  time_windows: z
    .array(z.string())
    .nullable()
    .default(null)
    .describe('可用时间窗口（保留候选人原话）'),
  schedule_constraint: NullableScheduleConstraintSchema.describe(
    '候选人班次条件，与 duliday_job_list 的 candidateScheduleConstraint 共用字段契约',
  ),
  available_after: NullableAvailableAfterSchema.describe(
    '未来日期硬约束：仅当候选人原话明确给出可解析的具体日期时填写；早于此日期的 slot 视为不可约',
  ),
});

/** 抽取模型看到的 schedule_constraint 字段说明。 */
export const SCHEDULE_CONSTRAINT_EXTRACTION_GUIDANCE =
  SCHEDULE_CONSTRAINT_GUIDANCE +
  '只保存候选人明确声明的持续出勤要求。询问句一律不写，包括有早班吗、有没有大夜班、几点上班、班次是固定的还是自己选、能不能换班；上文“本次查岗传true”只适用于查岗工具，这里不写preferFlexibleSchedule，只有候选人明确说想要或更喜欢灵活排班时才写。只输出本轮变更，并同时提供schedule_constraint_citation。';

/**
 * 抽取输出里的 schedule_constraint：对模型呈现的 JSON Schema 与严格契约
 * CandidateScheduleConstraintSchema 逐字一致，运行时先原样接收。
 *
 * 严格契约带跨字段校验（跨日须 endDayOffset、起止不能相同、未知字段拒收），直接放进
 * 结构化输出会让一处时段写法使整次输出校验失败，同轮城市、岗位等偏好随之降级。
 * facts 层拿到原值后再用严格契约单独校验，不合契约只丢弃本字段。
 */
const LLMScheduleConstraintSchema = z
  .unknown()
  .meta(
    toEmbeddedJsonSchema(
      CandidateScheduleConstraintSchema.nullable().describe(
        SCHEDULE_CONSTRAINT_EXTRACTION_GUIDANCE,
      ),
    ),
  );

/** 以结构化输出相同的口径（draft-7、输入形态）生成可嵌入其他 schema 的 JSON Schema 片段。 */
function toEmbeddedJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json: Record<string, unknown> = {
    ...z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
  };
  delete json.$schema;
  return json;
}

/**
 * LLM 结构化输出的 Preferences schema。
 *
 * 与 PreferencesSchema 的区别：city 用简单 `string | null`，
 * 避免 Zod union/transform 在生成 JSON schema 时产生 oneOf 让 LLM 误解结构；
 * schedule_constraint 运行时先原样接收（见 LLMScheduleConstraintSchema）。
 * LLM 返回后，service 层再通过 EntityExtractionResultSchema.parse 归一化为 CityFact。
 */
export const LLMPreferencesSchema = z.object({
  // brands 已删：本轮品牌意图统一走 brand_intents（带极性与指代链接），
  // 再让模型填一个当场被丢弃的 brands 只是多一条会打架的通道。
  salary: z.string().nullable().describe('意向薪资'),
  position: z.array(z.string()).nullable().describe('意向岗位'),
  schedule: z.string().nullable().describe('意向班次'),
  city: z.string().nullable().describe('意向城市（输出为字符串，不带"市"后缀）'),
  district: z.array(z.string()).nullable().describe('意向区域'),
  location: z.array(z.string()).nullable().describe('意向地点/商圈'),
  labor_form: z.string().nullable().describe('用工形式'),
  delayed_intent: DelayedIntentSchema.nullable().describe(
    '推迟意向（候选人原话明确表达推迟、暂缓或当前不急于推进的意向时填写，不要求使用请求延期或取消的措辞；含糊不要填）',
  ),
  short_term: z
    .boolean()
    .nullable()
    .describe('是否短期工（候选人原话明确表达短期或临时工作意向时填 true，不要求排除其他工期）'),
  open_position: z
    .boolean()
    .nullable()
    .describe('是否岗位开放（候选人明确不限岗位时填 true；此时 position 必须留空）'),
  time_windows: z
    .array(z.string())
    .nullable()
    .describe('可用时间窗口（保留候选人给出的时间点或时间段原话）'),
  schedule_constraint: LLMScheduleConstraintSchema,
  available_after: AvailableAfterFactSchema.nullable().describe(
    '未来日期硬约束：候选人原话给出可解析的明确日期时填写 YYYY-MM-DD；仅提月底、开学或某周之后而未明确具体日期时，一律不填，不得自行补成某一天。推迟意向仍可保留到 delayed_intent，不得因日期未入库而忽略延期要求',
  ),
});

/** 实体提取结果 schema — 存储态（包含 CityFact） */
export const EntityExtractionResultSchema = z.object({
  interview_info: InterviewInfoSchema,
  preferences: PreferencesSchema,
  reasoning: z
    .string()
    .describe(
      '提取与推理说明：列出每个字段的来源（直接提取/白名单推断），推断字段说明推理链。本轮无新信息时固定写「本轮无新信息」。禁止叙述对话中不存在的来源，不得声称从本轮未提供的材料中提取事实。',
    ),
});

/**
 * LLM 极性轨输出（§6.3.1）：品牌意图极性 + 指代链接结果。
 * brand 为 null 表示品牌为空的表达（"换个品牌"类 negative / "品牌不限"类 browse_all）。
 * 输出的品牌名必须经品牌库标准化验证后才进 facts.brand reducer，未命中即整条丢弃。
 */
export const BrandIntentEntrySchema = z.object({
  brand: z
    .string()
    .nullable()
    .describe(
      '品牌名（尽量使用[可用品牌信息]中的标准名；指代表达须链接到实际品牌名）；' +
        '无法链接到具体品牌的排斥填 null',
    ),
  polarity: z
    .enum(BRAND_INTENT_POLARITIES)
    .describe('positive=意向/询问/提及；negative=排斥（含指代排斥）；browse_all=明确不限品牌'),
});

export type BrandIntentEntry = z.infer<typeof BrandIntentEntrySchema>;

/**
 * labor-form 权威意图标签：描述本轮候选人的偏好变更意向并驱动会话偏好写入。
 * set/clear/ignore 口径与 resolution/labor-form 的 LaborFormIntentDecision 同构；
 * quote 必须是候选人消息中的逐字连续片段，解释性推理不得混入。
 */
export const LaborFormIntentExtractionSchema = z.object({
  intent: z
    .enum(['set', 'clear', 'ignore'])
    .describe('set=明确选择；clear=明确排除/撤销；ignore=未表达偏好或仅核对岗位事实'),
  labor_form: z
    .enum(['全职', '兼职', '小时工', '寒假工', '暑假工'])
    .optional()
    .describe('set 时为选中的标准用工形式；clear 时可填被排除的标准用工形式'),
  quote: z.string().describe('支持该意向的候选人原话逐字连续片段；禁止改写、翻译、概括或拼接'),
});

export type LaborFormIntentExtraction = z.infer<typeof LaborFormIntentExtractionSchema>;

/** LLM 结构化输出只允许表单外软事实；身份字段由收资表单逐格/办结专用入口写入。 */
export const LLMEntityExtractionResultSchema = z.object({
  preferences: LLMPreferencesSchema,
  preference_evidence: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      '每个本轮变更偏好的同名字段证据，逐字段独立提炼，最多200个Unicode字符；保留人物、否定、条件、时间和不确定性，不写推理链。缺失或超长的字段不会更新记忆。',
    ),
  schedule_constraint_citation: z
    .object({ quote: z.string() })
    .nullable()
    .optional()
    .describe('本轮班次条件变更的候选人逐字原话；只从本轮候选人消息摘取'),
  brand_intents: z
    .array(BrandIntentEntrySchema)
    .nullable()
    .optional()
    .describe(
      '本轮候选人对品牌的意图极性清单（仅本轮新表达，不复读历史）。' +
        '候选人指代品牌时，必须链接到图片或此前推荐的实际品牌名再输出；' +
        '排斥品牌输出 negative；明确不限品牌输出 browse_all',
    ),
  labor_form_intent: LaborFormIntentExtractionSchema.nullable()
    .optional()
    .describe(
      '本轮候选人的用工形式偏好变更标签：set=明确选择，clear=明确排除/撤销，' +
        'ignore=未表达偏好或只在核对岗位事实；quote 必须是候选人消息中的逐字连续片段',
    ),
  reasoning: z
    .string()
    .describe(
      '仅简述本轮变化，不列推理链；字段依据写入 preference_evidence。本轮无新信息固定写「本轮无新信息」。',
    ),
});

/** 实体提取结果类型 */
export type EntityExtractionResult = z.infer<typeof EntityExtractionResultSchema>;
export type InterviewInfo = z.infer<typeof InterviewInfoSchema>;
export type Preferences = z.infer<typeof PreferencesSchema>;

/**
 * ==================== 单一字段清单（schema 体系的唯一字段来源） ====================
 *
 * session facts 的同一批字段过去在 8-10 处各声明一遍（FALLBACK_EXTRACTION 的逐字段 null、
 * toSessionFacts 的 wrap 块、unwrapSessionFacts 的 unwrap 块、turn-hints 的空模板……），
 * 新增字段要改 8-10 处且任何一处漏改都会静默丢字段。
 *
 * 这里把字段清单收敛成两个常量，作为所有"纯样板"（null 模板 / wrap-unwrap 循环）的
 * 唯一驱动来源；并在模块加载期用 assertFieldKeysMirrorSchemas 校验清单与各 zod schema
 * 的 shape keys 完全一致，任何字段漂移（清单漏字段 / schema 多字段）立即抛错。
 *
 * `as const satisfies readonly (keyof ...)[]`：satisfies 锁住"列出的每个 key 都是合法
 * 字段名"（拼错立即编译报错）；完备性（不漏字段）由加载期自检兜底。
 */
export const INTERVIEW_INFO_FIELD_KEYS = [
  'name',
  'phone',
  'gender',
  'age',
  'is_student',
  'education',
  'has_health_certificate',
  'experience',
  'upload_resume',
  'height',
  'weight',
  'household_register_province',
] as const satisfies readonly (keyof InterviewInfo)[];

export const PREFERENCE_FIELD_KEYS = [
  'brand_ids',
  'salary',
  'position',
  'schedule',
  'city',
  'district',
  'location',
  'labor_form',
  'delayed_intent',
  'short_term',
  'open_position',
  'time_windows',
  'schedule_constraint',
  'available_after',
] as const satisfies readonly (keyof Preferences)[];

export type InterviewInfoFieldKey = (typeof INTERVIEW_INFO_FIELD_KEYS)[number];
export type PreferenceFieldKey = (typeof PREFERENCE_FIELD_KEYS)[number];

// 降序元组来自 confidence-rank（唯一权威），顺序沿用历史 high-first。
// 起 explicit_provenance 的逐字摘录契约已收紧，发给抽取模型的 JSON schema
// 不再承诺跨版本逐字节不变；test-suite 旧批抽取结果跨此版本作废，必须重新执行。
export const SessionFactConfidenceSchema = z.preprocess(
  (value) => (value === 'low' || value === 'unknown' ? 'medium' : value),
  z.enum(FACT_CONFIDENCE_LEVELS_DESC),
);

/** 落盘 source 只认 CANDIDATE_FACT_PRODUCERS 词汇；其他字面量在读边界直接校验失败。 */
const StoredCandidateFactProducerSchema = z.enum(CANDIDATE_FACT_PRODUCERS);

export type SessionFactConfidence = z.infer<typeof SessionFactConfidenceSchema>;

/** sessionFacts 置信度语义。工具消费默认只信 high；prompt 会展示所有置信度。 */
export const SESSION_FACT_CONFIDENCE_DESCRIPTIONS: Record<SessionFactConfidence, string> = {
  high: '可程序化采用。仅来自收资表单办结或同等级业务确权。',
  medium: '未办结收资或表单外软事实，供推荐与模型参考；不得用于硬报名判断。',
};

/** sessionFacts 来源语义。source 说明事实出身，不等同于字段真假。 */
export const SESSION_FACT_SOURCE_DESCRIPTIONS: Record<CandidateFactProducer, string> = {
  candidate_quote: '候选人直接明示且经原话复算或答问绑定确认。',
  rule: '确定性规则、正则、白名单或别名表匹配得到。',
  model: 'LLM 根据对话做的结构化提取或模型工具入参。',
  system: '外部系统或平台接口补充得到。',
  manual: '真人经理带外裁决。',
  archive: '历史记忆或跨会话档案回放得到。',
};

/** 持久化 sessionFacts 字段值：字段自身携带置信度、来源和证据。 */
export interface SessionFactValue<T> {
  value: T;
  confidence: SessionFactConfidence;
  source: CandidateFactProducer;
  evidence: string;
  /** 该值被提取/写入的时刻（ISO8601）。时间敏感字段（如面试时间）渲染时据此标注陈旧度。 */
  extractedAt?: string;
}

export type SessionFactMaybeValue<T> = SessionFactValue<T | null> | null;

export interface SessionInterviewInfo {
  name: SessionFactMaybeValue<string>;
  phone: SessionFactMaybeValue<string>;
  gender: SessionFactMaybeValue<string>;
  age: SessionFactMaybeValue<string>;
  is_student: SessionFactMaybeValue<boolean>;
  education: SessionFactMaybeValue<string>;
  has_health_certificate: SessionFactMaybeValue<HealthCertificateState>;
  experience?: SessionFactMaybeValue<string>;
  upload_resume?: SessionFactMaybeValue<string>;
  height?: SessionFactMaybeValue<string>;
  weight?: SessionFactMaybeValue<string>;
  household_register_province?: SessionFactMaybeValue<string>;
}

export interface SessionPreferences {
  brand_ids?: SessionFactMaybeValue<number[]>;
  salary: SessionFactMaybeValue<string>;
  position: SessionFactMaybeValue<string[]>;
  schedule: SessionFactMaybeValue<string>;
  city: SessionFactMaybeValue<string>;
  district: SessionFactMaybeValue<string[]>;
  location: SessionFactMaybeValue<string[]>;
  labor_form: SessionFactMaybeValue<string>;
  delayed_intent: SessionFactMaybeValue<DelayedIntent>;
  short_term: SessionFactMaybeValue<boolean>;
  open_position: SessionFactMaybeValue<boolean>;
  time_windows: SessionFactMaybeValue<string[]>;
  schedule_constraint: SessionFactMaybeValue<ScheduleConstraintFact>;
  available_after: SessionFactMaybeValue<AvailableAfterFact>;
}

export const SessionBrandRefSchema = z.object({
  canonicalName: z.string(),
  brandId: z.number().int().nullable(),
});

/** facts.brand 的 Redis 落盘 schema；结构原样搬入，不套事实信封。 */
export const PersistedBrandStateSchema = z.object({
  currentBrand: SessionBrandRefSchema.nullable(),
  excludedBrands: z.array(SessionBrandRefSchema),
  updatedAtMs: z.number().nullable().optional(),
});

export type SessionFacts = Omit<EntityExtractionResult, 'interview_info' | 'preferences'> & {
  interview_info: SessionInterviewInfo;
  preferences: SessionPreferences;
  /** reducer 独占写入的会话品牌状态；不属于实体提取字段，不套 SessionFactValue 信封。 */
  brand: PersistedBrandState | null;
};

const SessionFactValueSchema = <T extends z.ZodTypeAny>(valueSchema: T) =>
  z.object({
    value: valueSchema,
    confidence: SessionFactConfidenceSchema,
    source: StoredCandidateFactProducerSchema,
    evidence: z.string().transform((value) => normalizeFactEvidence(value)),
    extractedAt: z.string().optional(),
  });

/**
 * 落盘字段的信封 schema。
 *
 * **只收信封或 null**：裸标量不被接受——它意味着一个没人为其置信度签名负责的值。
 * 写入方必须显式经 `toSessionFacts` 或自己构造 `SessionFactValue`。city 亦无例外。
 */
const NullableSessionFactSchema = <T extends z.ZodTypeAny>(valueSchema: T) =>
  z
    .union([SessionFactValueSchema(valueSchema), z.null()])
    .transform((value): SessionFactValue<z.infer<T>> | null =>
      // 空串不是事实：旧提取路径曾把 value:"" 连信封一起落库（09-02 核对 3 例籍贯），
      // 读写都经本 schema，统一在这里归 null，避免"有值"的假象进 Prompt/预填。
      value === null || isBlankStringValue((value as SessionFactValue<z.infer<T>>).value)
        ? null
        : (value as SessionFactValue<z.infer<T>>),
    );

function isBlankStringValue(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === '';
}

/** preferences 的信封允许 value=null，作为显式清空墓碑；外层 null 仍表示本轮缺席。 */
const NullableSessionPreferenceFactSchema = <T extends z.ZodTypeAny>(valueSchema: T) =>
  z
    .union([SessionFactValueSchema(valueSchema.nullable()), z.null()])
    .transform((value): SessionFactValue<z.infer<T> | null> | null =>
      value === null ? null : (value as SessionFactValue<z.infer<T> | null>),
    );

// 落盘态的 city 与其余 preferences 同形：只收信封（value 可为 null 墓碑）或 null。
// CityFact 的 confidence/evidence 在 toSessionFacts 写入信封时已折进 confidence/evidence 字段。
const NullableSessionCityFactSchema = NullableSessionPreferenceFactSchema(z.string());

export const SessionInterviewInfoSchema = z.object({
  name: NullableSessionFactSchema(z.string()),
  phone: NullableSessionFactSchema(z.string()),
  gender: NullableSessionFactSchema(z.string()),
  age: NullableSessionFactSchema(z.string()),
  is_student: NullableSessionFactSchema(z.boolean()),
  education: NullableSessionFactSchema(z.string()),
  has_health_certificate: NullableSessionFactSchema(StoredHealthCertificateStateSchema).transform(
    (fact) => (fact?.value == null ? null : fact),
  ),
  experience: NullableSessionFactSchema(z.string()).optional(),
  upload_resume: NullableSessionFactSchema(z.string()).optional(),
  height: NullableSessionFactSchema(z.string()).optional(),
  weight: NullableSessionFactSchema(z.string()).optional(),
  household_register_province: NullableSessionFactSchema(z.string()).optional(),
});

export const SessionPreferencesSchema = z.object({
  // 旧键只接受后丢弃，不把退役信封或墓碑重新写进 Redis。
  brand_ids: z
    .unknown()
    .transform(() => undefined)
    .optional(),
  salary: NullableSessionPreferenceFactSchema(z.string()),
  position: NullableSessionPreferenceFactSchema(z.array(z.string())),
  schedule: NullableSessionPreferenceFactSchema(z.string()),
  city: NullableSessionCityFactSchema,
  district: NullableSessionPreferenceFactSchema(z.array(z.string())),
  location: NullableSessionPreferenceFactSchema(z.array(z.string())),
  labor_form: NullableSessionPreferenceFactSchema(z.string()),
  delayed_intent: NullableSessionPreferenceFactSchema(DelayedIntentSchema).transform((fact) =>
    fact && isExpiredTemporalFact('delayed_intent', fact) ? null : fact,
  ),
  short_term: NullableSessionPreferenceFactSchema(z.boolean()),
  open_position: NullableSessionPreferenceFactSchema(z.boolean()),
  time_windows: NullableSessionPreferenceFactSchema(z.array(z.string())),
  schedule_constraint: NullableSessionPreferenceFactSchema(ScheduleConstraintFactSchema),
  available_after: NullableSessionPreferenceFactSchema(AvailableAfterFactSchema).transform(
    (fact) => (fact && isExpiredTemporalFact('available_after', fact) ? null : fact),
  ),
});

/**
 * Redis 落盘的会话事实形态。
 *
 * ⚠️ 刻意**不含 `reasoning`**：它曾随每次 saveFacts
 * 落盘，但全库零读消费者——`buildLlmFactEvidence` 收下它却返回常量，
 * `unwrapSessionFacts` 的下游（consolidation / tool-context / memory-block / context）
 * 一个都不读它。仓库外亦无消费：`memory_snapshot.sessionFacts` 由
 * `flattenSessionFacts` 生成，只收 interview_info 与 preferences 两组；
 * `extraction_accuracy_report_fn` 只读 `interview.name/phone/age/gender`。
 * 模型叙事仍留在 `EntityExtractionResult.reasoning`（提取提示词要求模型交代来源，
 * 是本轮 LLM 调用内部的反臆造装置），只是不再进 Redis。
 */
export const SessionFactsSchema = z.object({
  interview_info: SessionInterviewInfoSchema,
  preferences: SessionPreferencesSchema,
  // 兼容尚未携带 brand 的旧 facts；解析后统一补齐为 null。
  brand: PersistedBrandStateSchema.nullable().default(null),
});

/** 由字段清单生成"逐字段 null"对象（所有字段 schema 均 nullable，null 是合法降级值）。 */
function nullFieldRecord<K extends string>(keys: readonly K[]): Record<K, null> {
  return Object.fromEntries(keys.map((key) => [key, null])) as Record<K, null>;
}

/**
 * 实体提取失败时的降级结果。
 *
 * interview_info / preferences 的逐字段 null 由单一字段清单生成，不再手写；
 * 加载期 assertFieldKeysMirrorSchemas 保证清单与 schema 一致，因此生成结果与
 * 各 schema 的字段集完全对齐。`satisfies` 锁住整体形状仍符合 EntityExtractionResult。
 */
export const FALLBACK_EXTRACTION: EntityExtractionResult = {
  interview_info: nullFieldRecord(INTERVIEW_INFO_FIELD_KEYS),
  preferences: nullFieldRecord(PREFERENCE_FIELD_KEYS),
  reasoning: '实体提取失败，使用空值降级',
} satisfies EntityExtractionResult;

/**
 * 字段清单完备性自检（加载期执行）。
 *
 * 单一字段清单（INTERVIEW_INFO_FIELD_KEYS / PREFERENCE_FIELD_KEYS）驱动所有纯样板，
 * 但 `as const satisfies` 只能保证"列出的 key 合法"，不能保证"没漏字段"。
 * 这里把清单与所有承载同批字段的 zod schema 的 shape keys 做集合比对：
 * 任一 schema 多出或缺少字段、或清单漏字段，都会在模块加载（任意测试运行 / 启动）时抛错，
 * 把"新增字段漏改某处"从运行期静默丢字段提前到加载期失败。
 *
 * 参考 rule-track claim 注册表的完备性自检模式。
 */
function assertFieldKeysMirrorSchemas(): void {
  const sameKeySet = (expected: readonly string[], actual: readonly string[]): string[] => {
    const expectedSet = new Set(expected);
    const actualSet = new Set(actual);
    const missing = expected.filter((key) => !actualSet.has(key)).map((key) => `-${key}`);
    const extra = actual.filter((key) => !expectedSet.has(key)).map((key) => `+${key}`);
    return [...missing, ...extra];
  };

  const checks: { label: string; expected: readonly string[]; shape: Record<string, unknown> }[] = [
    {
      label: 'InterviewInfoSchema',
      expected: INTERVIEW_INFO_FIELD_KEYS,
      shape: InterviewInfoSchema.shape,
    },
    {
      label: 'SessionInterviewInfoSchema',
      expected: INTERVIEW_INFO_FIELD_KEYS,
      shape: SessionInterviewInfoSchema.shape,
    },
    {
      label: 'PreferencesSchema',
      expected: PREFERENCE_FIELD_KEYS,
      shape: PreferencesSchema.shape,
    },
    {
      label: 'LLMPreferencesSchema',
      // brand_ids 只兼容旧投影，模型不再生成；品牌唯一状态为 facts.brand。
      expected: PREFERENCE_FIELD_KEYS.filter((key) => key !== 'brand_ids'),
      shape: LLMPreferencesSchema.shape,
    },
    {
      label: 'SessionPreferencesSchema',
      expected: PREFERENCE_FIELD_KEYS,
      shape: SessionPreferencesSchema.shape,
    },
  ];

  const failures: string[] = [];
  for (const { label, expected, shape } of checks) {
    const diff = sameKeySet(expected, Object.keys(shape));
    if (diff.length > 0) failures.push(`${label}: ${diff.join(' ')}`);
  }

  if (failures.length > 0) {
    throw new Error(
      `[session-facts.types] 字段清单与 schema shape 失配（-缺失/+多余），新增字段须同步字段清单：\n${failures.join('\n')}`,
    );
  }
}

assertFieldKeysMirrorSchemas();

/** 置信度排序值。供跨轮合并守卫比较新旧事实的可信级别（权威定义见 confidence-rank.ts）。 */
export function sessionFactConfidenceRank(confidence: SessionFactConfidence): number {
  return factConfidenceRank(confidence);
}

export function isSessionFactValue<T = unknown>(value: unknown): value is SessionFactValue<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'value' in value &&
    'confidence' in value &&
    'source' in value &&
    'evidence' in value
  );
}

export function sessionFactValue<T>(
  value: T,
  meta: {
    confidence: SessionFactConfidence;
    source: CandidateFactProducer;
    evidence: string;
    extractedAt?: string;
  },
): SessionFactValue<T> {
  return { value, ...meta, evidence: normalizeFactEvidence(meta.evidence) };
}

export function unwrapSessionFactValue<T>(
  value: SessionFactValue<T> | T | null | undefined,
  options: { minConfidence?: SessionFactConfidence } = {},
): T | null {
  if (value === null || value === undefined) return null;
  if (!isSessionFactValue<T>(value)) return value;
  const minConfidence = options.minConfidence;
  if (minConfidence && factConfidenceRank(value.confidence) < factConfidenceRank(minConfidence)) {
    return null;
  }
  return value.value;
}

function cityFactFromSessionValue(value: SessionFactValue<string>): CityFact | null {
  if (!value.value.trim()) return null;
  return {
    value: value.value.trim().replace(/市$/, ''),
    confidence: value.confidence,
    evidence: 'explicit_city',
  };
}

export function unwrapSessionFacts(
  facts: SessionFacts | EntityExtractionResult | null | undefined,
  options: { minConfidence?: SessionFactConfidence } = {},
): EntityExtractionResult | null {
  if (!facts) return null;

  const city = facts.preferences.city;
  const unwrappedCity = isSessionFactValue<string>(city)
    ? unwrapSessionFactValue(city, options)
    : null;

  // 字段清单驱动：interview_info 全字段 + preferences 非 city 字段统一 unwrap；
  // city 携带 CityFact 结构（confidence/evidence），保留下方显式分支单独处理。
  const interviewInfoSource = facts.interview_info as Record<string, unknown>;
  const preferencesSource = facts.preferences as Record<string, unknown>;
  const interview_info = Object.fromEntries(
    INTERVIEW_INFO_FIELD_KEYS.map((key) => [
      key,
      unwrapSessionFactValue(interviewInfoSource[key], options),
    ]),
  );
  const preferences = Object.fromEntries(
    PREFERENCE_FIELD_KEYS.filter((key) => key !== 'city').map((key) => [
      key,
      unwrapSessionFactValue(preferencesSource[key], options),
    ]),
  );

  return EntityExtractionResultSchema.parse({
    interview_info,
    preferences: {
      ...preferences,
      city: isSessionFactValue<string>(city)
        ? unwrappedCity
          ? cityFactFromSessionValue({ ...city, value: unwrappedCity })
          : null
        : city,
    },
    // 落盘态不再持有 reasoning；回程只为满足 EntityExtractionResult 的形状。
    reasoning: '',
  });
}

export function toSessionFacts(
  facts: EntityExtractionResult,
  meta: {
    confidence: SessionFactConfidence;
    source: CandidateFactProducer;
    evidence: string;
    extractedAt?: string;
  },
): SessionFacts {
  const wrap = <T>(value: T | null): SessionFactMaybeValue<T> =>
    value === null || value === undefined ? null : sessionFactValue(value, meta);

  // 字段清单驱动：interview_info 全字段 + preferences 非 city 字段统一 wrap；
  // city 需要带上 CityFact 的 confidence/evidence 与 model→rule 来源改写，保留显式分支。
  const interviewInfoSource = facts.interview_info as Record<string, unknown>;
  const preferencesSource = facts.preferences as Record<string, unknown>;
  const interview_info = Object.fromEntries(
    INTERVIEW_INFO_FIELD_KEYS.map((key) => [key, wrap(interviewInfoSource[key] ?? null)]),
  );
  const preferences = Object.fromEntries(
    PREFERENCE_FIELD_KEYS.filter((key) => key !== 'city').map((key) => [
      key,
      wrap(preferencesSource[key] ?? null),
    ]),
  );

  return SessionFactsSchema.parse({
    interview_info,
    preferences: {
      ...preferences,
      city: facts.preferences.city
        ? sessionFactValue(facts.preferences.city.value, {
            ...meta,
            confidence: facts.preferences.city.confidence,
            source: meta.source === 'model' ? 'rule' : meta.source,
            evidence: facts.preferences.city.evidence,
          })
        : null,
    },
    // brand 不来自实体提取；通用事实写入方须保留已有值，不能借此入口改写。
    brand: null,
  }) as SessionFacts;
}

// ==================== 4. 业务状态（当前会话的结构化短期记忆） ====================

/** 已邀入的群记录 */
export interface InvitedGroupRecord {
  /** 群名称 */
  groupName: string;
  /** 城市 */
  city: string;
  /** 行业 */
  industry?: string;
  /** 邀请时间 */
  invitedAt: string;
}

/**
 * 会话终态（复聊停止条件的权威信号）。
 *
 * ⚠️ 加档必须走本常量：Redis 落盘校验 SessionFactsRedisContentSchema 用的就是它。
 * 写侧 interface 放行而读侧 z.enum 不认时，getSessionState 的 safeParse 失败会
 * **整份会话状态归 EMPTY_SESSION_STATE**（facts/池全丢）且只留一条
 * warn，终态随之丢失、复聊继续触达已终态候选人。
 */
export const SESSION_TERMINAL_STATES = ['booked', 'handed_off', 'rejected', 'onboarded'] as const;
export type SessionTerminalState = (typeof SESSION_TERMINAL_STATES)[number];

export const InvitedGroupRecordSchema = z.object({
  groupName: z.string(),
  city: z.string(),
  industry: z.string().optional(),
  invitedAt: z.string(),
});

export const WeworkSessionStateSchema = z.object({
  facts: SessionFactsSchema.nullable(),
  lastCandidatePool: SessionWorkbenchStateSchema.shape.lastCandidatePool,
  presentedJobs: SessionWorkbenchStateSchema.shape.presentedJobs,
  storePresentationRounds: SessionWorkbenchStateSchema.shape.storePresentationRounds,
  currentFocusJob: SessionWorkbenchStateSchema.shape.currentFocusJob,
  invitedGroups: z.array(InvitedGroupRecordSchema).nullable(),
  terminal: z.enum(SESSION_TERMINAL_STATES).nullable().optional(),
  lastCandidateMessageAt: z.string().nullable().optional(),
  lastProcessedCandidateMessageAt: z.string().nullable().optional(),
  lastJobListQuery: SessionWorkbenchStateSchema.shape.lastJobListQuery,
});

/** 当前会话没有任何结构化记忆时的空状态。 */
export const EMPTY_SESSION_STATE: WeworkSessionState = {
  facts: null,
  lastCandidatePool: null,
  presentedJobs: null,
  storePresentationRounds: null,
  currentFocusJob: null,
  invitedGroups: null,
  terminal: null,
  lastCandidateMessageAt: null,
  lastProcessedCandidateMessageAt: null,
  lastJobListQuery: null,
};

// ==================== 5. Redis 持久化结构 ====================

/** Redis 中 session-facts 层实际写入的 content 结构。 */
export type SessionFactsRedisContent = Partial<WeworkSessionState>;

export const SessionFactsRedisContentSchema = WeworkSessionStateSchema.partial();
