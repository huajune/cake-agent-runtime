// business-rules: IB-06, IB-09, IB-10, IB-12, HO-03
import { formatStoredScheduleConstraint } from '@resolution/schedule/format';
// 知识归类：semantic —— 本段渲染候选人档案、会话事实、岗位与预约上下文。
import { formatExtractionFactLines } from '@memory/fact-lines.formatter';
import {
  type LaborFormIntentDecision,
  sanitizeJobDisplayText,
  sanitizeLaborFormForDisplay,
  selectVisibleSessionJobs,
} from '@resolution/labor-form';
import {
  type JobIntentFacts,
  type JobIntentFieldKey,
  type UserProfileFacts,
  type SummaryEntry,
} from '@memory/long-term/long-term.types';
import {
  type EntityExtractionResult,
  type WeworkSessionState,
  unwrapSessionFacts,
} from '@memory/short-term/short-term.types';
import type { RecommendedJobSummary } from '@resolution/job/types';
import { normalizeJobId } from '@resolution/job';
import type { SignupWorkOrderItem } from '@sponge/sponge.types';
import type { RecentPostInterviewEntry } from '@tools/booking/booking-snapshot.types';
import type {
  PromptMemoryAdjudication,
  PromptMemoryConflict,
} from '@agent/generator/preparation/prompt-memory-adjudicator';
import type { PromptCorpusBlock } from '@shared-types/corpus.types';
import type { PromptModel } from '../../context.types';
import type { PromptSection } from '../section';

export interface RealtimeGroupStatus {
  groupName: string;
  city: string;
}

export interface BookingLocationDetails {
  storeAddress?: string;
  /** 门店所在城市（岗位详情 storeInfo.storeCityName），供城市出处门消费；prompt 不单独渲染。 */
  storeCity?: string;
  interviewMethod?: string;
  processRemark?: string;
  secondInterviewMethod?: string;
  interviewAddress?: string;
}

export interface BookingPromptEntry {
  workOrder: SignupWorkOrderItem;
  location?: BookingLocationDetails;
  /** 海绵 signupSource：SUPPLIER=供应商后台（真人）建单，即带外工单；快照路径必有。 */
  signupSource?: 'AI' | 'SUPPLIER' | null;
  /**
   * 本人校验：海绵登记姓名与会话/档案姓名一致。false 只渲染、不放行取消改约；
   * undefined 表示来自 active_booking 指针（归属由指针保证）。
   */
  ownedByCandidate?: boolean;
}

/**
 * 预约读取结果；hidden 表示源异常，none 表示权威源明确无进行中预约。
 * source：snapshot=每轮按手机号从海绵查得的快照（含自建与带外）；active_booking=指针回落路径；
 * out_of_band=旧带外查询路径（保留类型兼容，快照上线后不再产出）。
 */
export type BookingPromptSnapshot =
  | { state: 'hidden' }
  | { state: 'none'; recentPostInterviewEntries?: RecentPostInterviewEntry[] }
  | {
      state: 'active';
      source: 'active_booking' | 'out_of_band' | 'snapshot';
      entries: BookingPromptEntry[];
      syncing: boolean;
      recentPostInterviewEntries?: RecentPostInterviewEntry[];
    };

/** MemorySection 消费的类型化视图；所有事实已经在 preparation/resolution 层裁决。 */
export interface MemoryPromptView {
  isOpening?: boolean;
  recentSessionSummary?: SummaryEntry | null;
  adjudication: PromptMemoryAdjudication;
  booking: BookingPromptSnapshot;
  realtimeGroups: RealtimeGroupStatus[];
  contactName?: string;
  contactBrandAliases: string[];
  /** 联系人名称里的城市线索；仅在会话尚无城市事实时由准备层给出。 */
  contactCityHint?: string | null;
  currentLaborFormIntent: LaborFormIntentDecision;
  activeLaborForm: string | null;
}

/** 记忆相关模型视图的唯一渲染入口；不做 IO 或事实裁决。 */
export class MemorySection implements PromptSection {
  readonly id = 'memory';
  readonly domain = 'evidence' as const;
  readonly slot = 'evidence' as const;
  readonly dynamic = true;

  build(model: PromptModel): PromptCorpusBlock[] {
    if (!model.memory) return [];
    const core = buildMemoryCoreBlock(model.memory);
    const realtimeGroups = formatRealtimeGroups(model.memory.realtimeGroups);
    const booking = renderBookingPrompt(model.memory.booking);
    return [
      promptEvidenceBlock('candidate-memory', core),
      promptEvidenceBlock('realtime-group-status', realtimeGroups),
      promptEvidenceBlock('booking-context', booking),
    ].filter((block): block is PromptCorpusBlock => block !== null);
  }
}

function promptEvidenceBlock(id: string, content: string): PromptCorpusBlock | null {
  const normalized = content.trim();
  return normalized ? { id, domain: 'evidence', role: 'system', content: normalized } : null;
}

function buildMemoryCoreBlock(memory: MemoryPromptView): string {
  const { adjudication } = memory;
  return (
    (memory.isOpening
      ? '\n\n[本次对话开场]\n只使用本轮消息、经核实的备注或当前工具事实。未提供求职地点时直接询问城市和区域，不能替候选人填入城市、偏好或面试安排。\n'
      : '') +
    formatContactNamePreferenceHint(memory.contactName, memory.contactBrandAliases) +
    formatContactCityHint(memory.contactCityHint) +
    formatProfile(adjudication.profile) +
    formatLongTermJobIntent(adjudication.jobIntent) +
    (memory.recentSessionSummary
      ? `\n\n[最近一次咨询摘要]\n上一段会话的记录。只有候选人本次确认后，才可据此描述其当前意向或安排。\n[${memory.recentSessionSummary.endTime?.slice(0, 10) ?? '历史'}] ${memory.recentSessionSummary.summary}\n`
      : '') +
    formatConflictAnnotations(adjudication.conflicts) +
    (adjudication.sessionState
      ? formatSessionFacts(
          adjudication.sessionState,
          memory.activeLaborForm,
          memory.currentLaborFormIntent,
        )
      : '')
  );
}

function formatConflictAnnotations(conflicts: readonly PromptMemoryConflict[]): string {
  if (conflicts.length === 0) return '';
  const lines = conflicts.map((conflict) => {
    return (
      `- ${conflict.label}：档案记 ${renderConflictValue(conflict.archivedValue)}，` +
      `本次称 ${renderConflictValue(conflict.sessionValue)}；按档案域权威链采用本次会话。`
    );
  });
  return (
    `\n\n[记忆冲突裁决]\n\n` +
    `_以下字段存在跨层异值。保留双方原值用于解释冲突，但只有标明的胜者可作为当前事实。` +
    `本段只裁决事实，不改变本轮应答义务；仍须正常回答候选人当前问题，不得因存在冲突而留空或静默。_\n` +
    lines.join('\n')
  );
}

function renderConflictValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join('、');
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    if (typeof record.raw === 'string' && record.raw.trim()) return record.raw.trim();
    return JSON.stringify(value);
  }
  return String(value);
}

/**
 * 企微显示名称/备注常被运营改成「姓名 城市品牌门店」结构，标记这位候选人是
 * 冲着哪个品牌/门店来的——这是运营给本会话指定的目标品牌，不是可有可无的背景。
 *
 * contactName 先由 deriveContactBrandAliases 做品牌库确定性校验：
 * - 命中：只渲染标准品牌，原文仅用于帮助理解门店/城市；
 * - 未命中：整段不渲染，避免把普通微信昵称误当品牌。
 */
function formatContactNamePreferenceHint(
  contactName: string | undefined,
  contactBrandAliases: string[],
): string {
  const normalized = contactName
    ?.replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // 品牌库未命中时，contactName 只是普通微信昵称：不注入、不让模型自由猜品牌。
  if (!normalized || contactBrandAliases.length === 0) return '';

  const clipped = normalized.length > 80 ? `${normalized.slice(0, 80)}...` : normalized;
  return (
    `\n\n[企微名称备注｜运营给本会话指定的目标品牌/门店]\n\n` +
    `- 企微显示名称/备注：${clipped}\n` +
    `- 品牌库高置信命中：${contactBrandAliases.join(' / ')}。只允许把这些标准品牌名当作本会话的目标品牌，不得从原始昵称中猜测其它品牌。\n` +
    `- **默认按上述已验证品牌召回**：调用 duliday_job_list 时使用 brandIdList/brandAliasList，推荐时优先该品牌的门店——**不要因为别的品牌门店离得更近就改推别家**。能同时读出门店的，在该品牌结果里优先挑这家门店或最近门店（备注门店名常与库内实名对不上，别直接塞 storeNameList 硬过滤，而是召回该品牌后在结果里挑）。\n` +
    `- 例外（以候选人为准）：候选人本轮主动指定了别的品牌、明确拒绝这个品牌、或要求扩大品牌范围时跟随候选人；带该品牌召回为空时再放宽到不限品牌。\n` +
    `- 品牌名本身含城市词不代表候选人所在城市，不要仅凭品牌名推断城市。\n` +
    `- 这是内部线索：回复里禁止提及“备注/企微名称/昵称显示”，也不要称呼候选人昵称。`
  );
}

/** 联系人名称里的城市线索（用法唯一居所：手册「昵称识别规则」）；会话已有城市事实时不渲染。 */
function formatContactCityHint(city: string | null | undefined): string {
  if (!city) return '';
  return (
    `\n\n[企微名称里的城市线索]\n\n` +
    `- 企微显示名称/备注含城市：${city}（来自昵称或运营备注，不是候选人陈述）`
  );
}

/** 渲染实时群状态段；空数组（含核验失败）不渲染。 */
function formatRealtimeGroups(groups: RealtimeGroupStatus[]): string {
  if (groups.length === 0) return '';
  const lines = groups.map(
    (group, index) => `${index + 1}. ${group.groupName}（城市: ${group.city}）`,
  );
  return (
    `\n\n[候选人当前所在兼职群]\n\n` +
    `_以下为实时核验结果（非记忆）。候选人已在这些群内：禁止调用 invite_to_group 再次邀请，` +
    `也不要承诺再次拉群；候选人问群相关问题时，直接按实际群名说明已在群内。_\n` +
    lines.join('\n')
  );
}

/** [预约状态] 空态接地块；与“源读取失败所以隐藏”严格区分。 */
export const NO_BOOKING_STATUS_BLOCK =
  '\n\n[预约状态]\n\n当前候选人没有任何进行中的报名/预约工单。' +
  '严禁使用完成口径描述尚未发生的报名或预约；' +
  '只有本轮 duliday_interview_booking 返回 success 后，才能向候选人确认报名成功。\n' +
  '若候选人声称已约好面试、或追问某场面试是否有变动/怎么走/找谁（该安排可能由人工顾问' +
  '带外沟通产生，系统查不到），你无法核实其真实性：严禁确认安排有效、没有变动或到店有人接待，' +
  '也严禁编造面试时间、门店或接待流程；应自然说明需要核实，' +
  '并调用 request_handoff(reasonCode="other", reason=说明候选人声称的面试安排详情) 转人工核实。\n' +
  '候选人要取消或改约时同理：工单号是系统内部编号，严禁向候选人索要工单号；' +
  '这里查不到工单就调用 request_handoff(reasonCode="modify_appointment") 交人工处理，不要自行调取消/改约工具。';

const BOOKING_SYNCING_BLOCK = [
  '预约信息同步中：候选人存在进行中的预约工单，但暂时查询不到最新详情。',
  '禁止使用历史记忆猜测该预约的品牌、门店、岗位、面试时间、地址或状态；禁止对同一工单/同一岗位重复提交报名（候选人报名其它岗位不受影响，正常推进）。',
  '候选人询问该预约、要求改约或取消时，只能自然说明正在确认最新预约信息、请其稍等；不得提及工单、海绵、缓存或系统同步。',
].join('\n');

/**
 * 可见预约条目：单一判据，渲染、带外核验闸门与 jobId provenance 都从这里派生。
 *
 * 三者过去各自「渲染一遍再看字符串空不空」，等于把「有没有预约」这件事寄存在文案的
 * 空串上——改一句 Prompt 文案就会顺带改掉带外查询是否触发、以及闸门放行哪些 jobId。
 * 编号也在这里定：按**渲染后**的序号连续编号，工单缺展示字段被跳过时不留空号。
 */
export function visibleBookingEntries(
  snapshot: BookingPromptSnapshot,
): Array<{ entry: BookingPromptEntry; rendered: string }> {
  if (snapshot.state !== 'active') return [];
  const visible: Array<{ entry: BookingPromptEntry; rendered: string }> = [];
  for (const entry of snapshot.entries) {
    const base = formatBookingContext(entry.workOrder, visible.length + 1, entry.location);
    if (!base) continue;
    const notes = formatBookingEntryNotes(entry);
    visible.push({ entry, rendered: notes ? `${base}\n${notes}` : base });
  }
  return visible;
}

/**
 * 快照条目的来源/归属附注：带外（供应商后台建单）与本人校验未通过的工单要让模型知道
 * 它不是本会话经手的、也不能替候选人自助改动，只能如实转述或转人工。
 */
function formatBookingEntryNotes(entry: BookingPromptEntry): string {
  const lines: string[] = [];
  if (entry.signupSource === 'SUPPLIER') {
    lines.push('来源: 招聘顾问后台登记（非本会话提交），候选人问起时可如实转述预约信息。');
  }
  if (entry.ownedByCandidate === false) {
    lines.push(
      '归属: 工单登记姓名与候选人自报姓名不一致，只可转述、不得自助改约或取消；候选人要求改动时按 request_handoff(reasonCode="modify_appointment") 转人工。',
    );
  }
  return lines.join('\n');
}

/** 把类型化预约快照渲染成模型证据，不在加载层拼 Prompt 文案。 */
export function renderBookingPrompt(snapshot: BookingPromptSnapshot): string {
  if (snapshot.state === 'hidden') return '';
  const postInterview = formatPostInterviewEntries(snapshot.recentPostInterviewEntries ?? []);
  if (snapshot.state === 'none') return postInterview || NO_BOOKING_STATUS_BLOCK;

  const visible = visibleBookingEntries(snapshot);
  const parts = [
    ...(snapshot.source === 'out_of_band' && visible.length > 0
      ? ['_以下预约按候选人手机号从工单系统实时查得，非本会话提交（多为人工顾问或其它渠道登记）。_']
      : []),
    ...visible.map(({ rendered }) => rendered),
    ...(visible.length > 0 ? [BOOKING_CONTEXT_SHARED_RULES] : []),
    ...(snapshot.syncing ? [BOOKING_SYNCING_BLOCK] : []),
  ];
  const active = parts.length > 0 ? `\n\n[当前预约信息]\n\n${parts.join('\n\n')}` : '';
  return active + postInterview;
}

function formatPostInterviewEntries(entries: readonly RecentPostInterviewEntry[]): string {
  if (!entries.length) return '';
  const labels = entries.map(
    ({ brandName, projectName, jobName }) =>
      [brandName, projectName, sanitizeJobDisplayText(jobName ?? null)]
        .filter(Boolean)
        .join(' · ') || '岗位名称未提供',
  );
  return (
    '\n\n[近期已通过/待入职工单]\n\n' +
    labels.map((label) => `- ${label}`).join('\n') +
    '\n以上是本人已进入试工或入职跟进阶段的只读记录。不得重复报名、改约或取消。候选人询问其中岗位的面试结果、试工安排、报到改期或入职手续时，调用 request_handoff(reasonCode="onboarding_paperwork") 请真人对接；不得播报录用结果或自行安排到店。'
  );
}

/** 当前快照是否真的会向模型暴露 [当前预约信息]。 */
export function hasCurrentBookingInformation(snapshot: BookingPromptSnapshot): boolean {
  return (
    snapshot.state === 'active' && (visibleBookingEntries(snapshot).length > 0 || snapshot.syncing)
  );
}

export interface VisibleBookingWorkOrderRef {
  workOrderId: number;
  jobId: number | null;
  /**
   * active_booking：蛋糕自建（AI 建单或指针路径）；out_of_band：供应商后台建单
   * （快照 signupSource=SUPPLIER）或旧带外查询路径。
   */
  source: 'active_booking' | 'out_of_band';
  signupSource?: 'AI' | 'SUPPLIER' | null;
  ownedByCandidate?: boolean;
  brandName?: string | null;
  jobName?: string | null;
  interviewTime?: string | null;
  signUpTime?: string | null;
  /** 门店所在城市；只在本轮加载了预约地址详情时存在。 */
  storeCity?: string | null;
}

/**
 * 与 Prompt 可见性同门的工单引用：模型在 [当前预约信息] 里看得到的每一张工单，
 * 工具侧也能拿到同一份工单号、来源与归属（取消/改约放行、查重、转人工卡片都读这一份）。
 */
export function visibleBookingWorkOrders(
  snapshot: BookingPromptSnapshot,
): VisibleBookingWorkOrderRef[] {
  if (snapshot.state !== 'active') return [];
  return visibleBookingEntries(snapshot)
    .map(({ entry }): VisibleBookingWorkOrderRef => {
      const { workOrder } = entry;
      const source: VisibleBookingWorkOrderRef['source'] =
        snapshot.source === 'snapshot'
          ? entry.signupSource === 'SUPPLIER'
            ? 'out_of_band'
            : 'active_booking'
          : snapshot.source;
      return {
        workOrderId: workOrder.workOrderId,
        jobId: normalizeJobId(workOrder.jobId),
        source,
        ...(snapshot.source === 'snapshot'
          ? {
              signupSource: entry.signupSource ?? null,
              ownedByCandidate: entry.ownedByCandidate ?? false,
            }
          : {}),
        brandName: typeof workOrder.brandName === 'string' ? workOrder.brandName : null,
        jobName: typeof workOrder.jobName === 'string' ? workOrder.jobName : null,
        interviewTime: typeof workOrder.interviewTime === 'string' ? workOrder.interviewTime : null,
        signUpTime: typeof workOrder.signUpTime === 'string' ? workOrder.signUpTime : null,
        ...(entry.location?.storeCity ? { storeCity: entry.location.storeCity } : {}),
      };
    })
    .filter((ref) => typeof ref.workOrderId === 'number');
}

/**
 * 焦点岗位兜底（J5/J6）：会话焦点为空、而本轮预约快照里恰有一张带岗位 ID 的可见工单时，
 * 把该工单岗位视为合法焦点——候选人回头追问"我约的那个岗位"时，工具与出站守卫才有岗位 ID 可用。
 * 多张工单时不猜（焦点仍为空，由模型按 [当前预约信息] 的岗位ID 按 jobIdList 重查）。
 * 本人校验未通过的工单（同号代报同行人）不参与兜底：别人的岗位不能成为本人的焦点。
 */
export function bookingFocusJobFallback(
  refs: readonly VisibleBookingWorkOrderRef[],
): RecommendedJobSummary | null {
  const withJob = refs.filter((ref) => ref.jobId != null && ref.ownedByCandidate !== false);
  if (withJob.length !== 1) return null;
  const [ref] = withJob;
  return {
    jobId: ref.jobId as number,
    brandName: ref.brandName ?? null,
    jobName: ref.jobName ?? null,
    storeName: null,
    cityName: null,
    regionName: null,
    laborForm: null,
    salaryDesc: null,
    jobCategoryName: null,
  };
}

/** 与 Prompt 可见性同门的预约岗位 provenance。 */
export function visibleBookingJobIds(snapshot: BookingPromptSnapshot): number[] {
  return visibleBookingEntries(snapshot)
    .map(({ entry }) => normalizeJobId(entry.workOrder.jobId))
    .filter((jobId): jobId is number => jobId !== null);
}

/**
 * 把长期档案渲染成 prompt 片段。
 *
 * 跨层重复/冲突已经由 preparation 的共享裁决视图预处理；本函数只渲染留下的长期值。
 */
function formatProfile(profile: UserProfileFacts | null): string {
  if (!profile) return '';

  const fieldRows: Array<{
    label: string;
    fact: UserProfileFacts[keyof UserProfileFacts];
  }> = [
    { label: '姓名', fact: profile.name },
    { label: '联系方式', fact: profile.phone },
    { label: '性别', fact: profile.gender },
    { label: '年龄', fact: profile.age },
    { label: '是否学生', fact: profile.is_student },
    { label: '学历', fact: profile.education },
    { label: '健康证', fact: profile.has_health_certificate },
    { label: '身高', fact: profile.height },
    { label: '体重', fact: profile.weight },
  ];

  const lines: string[] = [];
  for (const { label, fact } of fieldRows) {
    if (!fact) continue;
    const rendered =
      typeof fact.value === 'boolean' ? (fact.value ? '是' : '否') : String(fact.value);
    lines.push(`- ${label}: ${rendered}${formatProfileFactMeta(fact)}`);
  }

  if (lines.length === 0) return '';
  // 展示出处门：历史档案被整张预填进报名表甩给候选人、旧档案被当断言复述（"哪里看出来
  // 之前在上海的"）都会引发投诉。
  // 历史沉淀字段对候选人只能以"披露 + 请确认"口径使用，不得当作本次已确认的事实。
  return (
    `\n\n[用户档案]\n\n` +
    `_以下字段来自**历史会话沉淀**，未经本次会话确认。使用规则：\n` +
    `- 预填报名表/提交预约前，必须说明信息来自此前登记并逐项请候选人确认，不得不加说明地当作候选人本次刚提供的信息直接使用；\n` +
    `- 向候选人复述这些信息时，说明是此前提供的内容并确认现在是否仍然适用，不得说成候选人本次已确认；\n` +
    `- 候选人表示某项不对/不认识时，立即弃用该历史值，按候选人本次说法重新收集。_\n\n` +
    lines.join('\n')
  );
}

function formatProfileFactMeta(value: {
  confidence: string;
  source: string;
  evidence: string;
  updatedAt: string;
}): string {
  // evidence 是排障字段，不注入 prompt：提取 reasoning 全文曾随每个字段重复注入，
  // 单轮 system prompt 被撑到 27K+ 字符（张漪 case）。更新时间保留日期部分，
  // 让模型能判断档案信息的新旧。
  const updatedDate = value.updatedAt?.slice(0, 10) || value.updatedAt;
  return `（置信度: ${value.confidence}，来源: ${value.source}，更新于: ${updatedDate}）`;
}

/**
 * 把长期求职意向渲染成 prompt 片段。
 *
 * 这是 consolidation 沉淀的上一段求职会话的意向快照——历史参考，不是当前事实：
 * 标注记录日期并明确"以本次会话为准"，避免重蹈旧会话事实复活的覆辙。
 * available_after 已过期（日期早于今天）的直接不渲染。
 */
function formatLongTermJobIntent(preferences: JobIntentFacts | null): string {
  if (!preferences) return '';

  // 穷尽映射：本表就是 [历史求职意向] 区块的渲染白名单（下方按 Object.entries 遍历），
  // 往 LONG_TERM_JOB_INTENT_FIELD_KEYS 加字段而漏登记，该意向会沉淀入库却永不进
  // prompt。收成 Record<JobIntentFieldKey, …> 让这种遗漏在编译期就失败。
  const labels: Record<JobIntentFieldKey, string> = {
    city: '意向城市',
    district: '意向区域',
    location: '意向地点',
    brands: '意向品牌',
    position: '意向岗位',
    schedule: '意向班次',
    salary: '意向薪资',
    labor_form: '用工形式',
    schedule_constraint: '排班硬约束',
    delayed_intent: '推迟意向',
    available_after: '最早可面日期',
  };

  const lines: string[] = [];
  let latestUpdatedAt = '';
  for (const [key, label] of Object.entries(labels)) {
    const fact = preferences[key as keyof JobIntentFacts];
    if (!fact || fact.value === null || fact.value === undefined) continue;

    const rendered = renderPreferenceValue(key, fact.value);
    if (!rendered) continue;

    lines.push(`- ${label}: ${rendered}`);
    if (fact.updatedAt > latestUpdatedAt) latestUpdatedAt = fact.updatedAt;
  }

  if (lines.length === 0) return '';
  const recordedDate = latestUpdatedAt ? latestUpdatedAt.slice(0, 10) : '未知时间';
  return (
    `\n\n[历史求职意向]\n\n` +
    `_以下是候选人上一段求职会话沉淀的意向（记录于 ${recordedDate}），仅供参考承接；` +
    `未经候选人在本次对话确认，不能用旧意向开场或说成候选人本次已提过。本次表达优先。_\n` +
    lines.join('\n')
  );
}

/** 渲染单个长期意向值；返回 null 表示该字段不应注入（如已过期）。 */
function renderPreferenceValue(key: string, value: unknown): string | null {
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map(String).join('、') : null;
  }
  if (key === 'available_after' && typeof value === 'object' && value !== null) {
    const fact = value as { date?: string; raw?: string };
    if (!fact.date) return null;
    // 过期的"最早可面日期"不再注入
    const today = new Date().toISOString().slice(0, 10);
    if (fact.date < today) return null;
    return `${fact.date}（原话: ${fact.raw ?? ''}）`;
  }
  if (key === 'delayed_intent' && typeof value === 'object' && value !== null) {
    const fact = value as { until?: string; raw?: string };
    if (!fact.until) return null;
    return `${fact.until}（原话: ${fact.raw ?? ''}）`;
  }
  if (key === 'schedule_constraint' && typeof value === 'object' && value !== null) {
    return formatStoredScheduleConstraint(value);
  }
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return null;
}

/** 把会话记忆渲染成 prompt 片段。 */
function formatSessionFacts(
  state: WeworkSessionState,
  activeLaborForm: string | null,
  currentIntent: LaborFormIntentDecision = { kind: 'ignore' },
): string {
  const sections: string[] = [];
  const visibleJobs = (jobs: RecommendedJobSummary[] | null | undefined) =>
    selectVisibleSessionJobs(jobs, activeLaborForm, currentIntent);

  if (state.facts) {
    // set 型 turnHint 只在增量块展示：与既有 facts 同值时去重，异值时标「待确认更新」，
    // 不再把尚未落盘的本轮值伪装成会话事实。clear 是显式撤销，仍从展示副本移除旧值。
    const persistedLaborForm = unwrapSessionFacts(state.facts, { minConfidence: 'medium' })
      ?.preferences.labor_form;
    const shouldClearPersistedLaborForm =
      currentIntent.kind === 'clear' &&
      Boolean(
        persistedLaborForm &&
          currentIntent.clearedValues.some((value) => value === persistedLaborForm),
      );
    const factsForPrompt = shouldClearPersistedLaborForm
      ? ({
          ...state.facts,
          preferences: {
            ...state.facts.preferences,
            labor_form: null,
          },
        } as unknown as EntityExtractionResult)
      : state.facts;
    const factLines = formatExtractionFactLines(factsForPrompt);

    if (factLines.length > 0) {
      sections.push(`## 候选人已知信息\n${factLines.join('\n')}`);
    }
  }

  const candidatePool = visibleJobs(state.lastCandidatePool);
  if (candidatePool.length > 0) {
    // 渲染上限对齐 presentedJobs 的 slice(0,10)：候选池是唯一写入端无 cap 的池子
    // （工具单页 20 条且可能放宽），全量渲染会让模型记忆上下文无界膨胀。
    // Redis 中仍保留全量池供 jobId 复用/品牌回指匹配。
    const MAX_POOL_LINES = 10;
    const pool = candidatePool.slice(0, MAX_POOL_LINES);
    const jobLines = pool.map((j, i) => formatJobMemoryLine(j, i + 1));
    const omitted = candidatePool.length - pool.length;
    const omittedNote =
      omitted > 0 ? `\n（另有 ${omitted} 个候选岗位未展示，可通过工具重新查询）` : '';
    sections.push(`## 上轮候选岗位池\n${jobLines.join('\n')}${omittedNote}`);
  }

  const presentedJobs = visibleJobs(state.presentedJobs);
  if (presentedJobs.length > 0) {
    const jobLines = presentedJobs.map((j, i) => formatJobMemoryLine(j, i + 1));
    sections.push(`## 最近已展示岗位\n${jobLines.join('\n')}`);
  }

  if (state.currentFocusJob && visibleJobs([state.currentFocusJob]).length > 0) {
    sections.push(`## 当前焦点岗位\n${formatJobMemoryLine(state.currentFocusJob)}`);
  }

  if (state.invitedGroups?.length) {
    // 历史 badcase 3g1ruov9 / 6vzw8oh3：本会话拉过群但记忆里漏渲染，Agent 看不到导致重复拉群。
    // 触发 invite_to_group 工具时本字段已写入 session 记忆，这里把它注入 prompt 让 Agent 主动避让。
    const groupLines = state.invitedGroups.map((g, i) => {
      const industry = g.industry ? `（${g.industry}）` : '';
      return `${i + 1}. ${g.groupName}${industry} - 城市: ${g.city}, 邀请时间: ${g.invitedAt}`;
    });
    sections.push(
      `## 本会话已邀入的兼职群（禁止重复拉群）\n${groupLines.join('\n')}\n\n_命中以上任一群时，禁止再次调用 invite_to_group；候选人本轮再次同意入群/暗示想进群时，按实际群名说明此前已邀请，并提醒查看手机微信即可。_`,
    );
  }

  if (sections.length === 0) return '';
  const detailLookupRule =
    '_岗位详情使用规则：精简记忆只负责承接已有字段和定位 jobId。候选人追问的字段未在「当前焦点岗位」中明确出现时，必须按该 jobId 调用 duliday_job_list 补查后再回答，禁止从综合薪资单位、岗位名、品牌常识或历史助手回复推断。薪资、结算周期/发薪日和具体福利即使摘要有值，也必须实时重查。_';
  return `\n\n[会话记忆]\n\n${detailLookupRule}\n\n${sections.join('\n\n')}`;
}

export function formatBookingContext(
  workOrder: SignupWorkOrderItem,
  index = 1,
  location?: BookingLocationDetails,
): string {
  const displayJobName = sanitizeJobDisplayText(workOrder.jobName ?? null);
  const isAiInterview = location?.interviewMethod === 'AI面试';
  const businessLines = [
    workOrder.brandName ? `品牌: ${workOrder.brandName}` : null,
    workOrder.projectName ? `门店/项目: ${workOrder.projectName}` : null,
    displayJobName ? `岗位: ${displayJobName}` : null,
    // 「当前状态」「面试通过时间」不再渲染：海绵状态字段由运营手工维护、严重滞后（2026-09-16 裁定），
    // 模型据此播报过面试结果并安排报到（chat 6a9f7db6）。面试后环节不归 Agent，字段留给确定性逻辑。
    workOrder.signUpTime ? `报名时间: ${workOrder.signUpTime}` : null,
    // 海绵下发；缺了它模型只看到「约面待确认」这个无日期状态词，
    // 会把"已排期"语义补全成"还在等门店确认排期"。
    workOrder.interviewTime && !isAiInterview ? `面试时间: ${workOrder.interviewTime}` : null,
    isAiInterview
      ? 'AI 面试登记时段仅用于调度。通知未给出截止时间时，收到入口即可按通知完成，不要用历史登记时段建议最晚何时完成。'
      : null,
    location?.storeAddress && !isAiInterview ? `工作门店地址: ${location.storeAddress}` : null,
    location?.interviewMethod ? `面试形式: ${location.interviewMethod}` : null,
    location?.processRemark ? `本岗位公开面试流程: ${location.processRemark}` : null,
    location?.secondInterviewMethod
      ? `第一轮通过后的复试形式（时间等通知）: ${location.secondInterviewMethod}`
      : null,
    location?.interviewAddress ? `面试地址: ${location.interviewAddress}` : null,
  ].filter((line): line is string => Boolean(line));

  // 仅有标题行 + 工单号（无任何业务字段）时不渲染，避免给 Agent 一个空壳 case。
  if (businessLines.length === 0) return '';

  // 岗位ID 单独渲染：改约前 Agent 要用它调 duliday_interview_precheck 校验新日期。
  // 通用处理规则不在此逐条渲染：N 条 booking 会把同一段 ~1.5-2KB
  // 教学文字重复 N 次，统一由 BOOKING_CONTEXT_SHARED_RULES 在 [当前预约信息] 末尾渲染一次。
  const lines = [
    `预约 ${index}：当前存在一个仍在进行中的面试/上岗跟进 case（状态实时取自海绵工单系统）。`,
    `工单号: ${workOrder.workOrderId}`,
    workOrder.jobId != null ? `岗位ID: ${workOrder.jobId}` : null,
    ...businessLines,
  ].filter((line): line is string => Boolean(line));

  return lines.join('\n');
}

/**
 * [当前预约信息] 的通用处理规则：对所有 booking 生效，整段只渲染一次
 * （由 preparation.loadBookingContext 在全部预约块之后拼接）。
 * 文案与原逐条渲染版本逐字一致；这里只改渲染次数，不改语义。
 */
// 程序记忆层·booking 共享规则（代码动态注入居所）；总目录：docs/prompt-rule-ledger.md
export const BOOKING_CONTEXT_SHARED_RULES = [
  '以上预约统一按下列规则处理：',
  '候选人可同时报名多个不同岗位；已有预约不妨碍继续报名其他岗位。但同一工单/同一岗位不要重复提交报名。',
  '候选人只说会晚到或早到、到达时刻仍落在已约面试的时间窗口内时，不算改约：直接答复在窗口内到都可以，不调用任何工具、不改约、不转人工。时间窗口只认上下文明确给出的起止时段（precheck 回执里的面试时段、此前回复里写明的起止时间）；上方「面试时间」只是开始时刻，不得据此推断结束时刻——看不到明确窗口时先按下面的改约流程调 precheck 核对，回执显示的面试时段包含到达时刻就直接答复可以。' +
    '候选人要改到窗口外的时刻或换日期（主动要求改约面时间）时：先用上面的「岗位ID」调 duliday_interview_precheck(requestedDate=候选人想改到的新日期) 校验新日期是否可约——只有返回 interview.requestedDate.status=available（nextAction 不是 date_unavailable）时，才用「工单号」调 duliday_modify_interview_time 自助改约；若 precheck 判该日期不可约，则把 precheck 返回的可约时段（scheduleRule / upcomingTimeOptions）抛给候选人继续协商重选，不要转人工。候选人在**面试开始之前**明确放弃这次已约面试/岗位时，无论是否使用取消一词，都必须调 duliday_cancel_work_order 自助取消——工单不会因口头放弃自动失效，不取消门店会空等、候选人留爽约记录。**但「面试时间」已经到了/过了，候选人才表示未能赴约，这是爽约不是取消，禁止再调 duliday_cancel_work_order**：过时未到属门店与人工跟单处理的爽约事件，只承接候选人（问下原因/是否还想找），有继续找工意向就按新流程推进。改约/取消工具自身提交失败时，再按 request_handoff(modify_appointment) 转人工。',
  '「面试时间」已在上方给出时：不得声称还在等门店确认时间、等排期或时间未定。若该时间已早于当前日期，说明面试已过、结果只能由真人告知——必须先向候选人核实当天是否到场面试，再按其回答推进或改约，禁止臆断已面试/未面试或编造后续流程。',
  '预约可能来自候选人此前与另一位招聘顾问的沟通，不一定是你经手的。仅当候选人主动问起它、或主动要求改约/取消时才可提及；候选人在咨询其他品牌/门店/岗位时，不得主动插入该预约的状态，也不得暗示该预约由本人经手。',
  '当 case 出现无法推进的阻塞（找不到门店/到店无人接待/预约信息冲突/入职办理异常等）时，必须调用 request_handoff 工具触发人工介入。',
  '必须先核对「面试形式」：只有明确为线下/到店/现场面试才允许告知或发送面试地址。线上、AI、视频、电话面试不需要到店，禁止发送任何面试定位；面试形式未明确时也不得猜测为线下。仅在明确线下面试且「面试地址」与「工作门店地址」不同时，候选人询问赴约地址/定位才优先面试地址。',
  '面试结束之后的环节不归你：面试结果和入职对接（报到、入职、上岗、培训、手续、到店安排）只由真人处理，你手里没有任何能代表门店安排的信息源。候选人追问结果或询问入职对接时，无论工单信息或岗位数据里写了什么，都不作答、不安排、不推测，一律 request_handoff（结果追问 interview_result_inquiry，入职对接 onboarding_paperwork）。预约成功后由你主动发出的面试前提醒（面试时间、到店脚本、证件）不受本条影响。',
].join('\n');

function formatJobMemoryLine(job: RecommendedJobSummary, index?: number): string {
  const head = index ? `${index}. [jobId:${job.jobId}]` : `[jobId:${job.jobId}]`;
  const parts = [
    head,
    `品牌:${job.brandName ?? ''} - 岗位:${sanitizeJobDisplayText(job.jobName) ?? ''}`,
  ];

  if (job.storeName) parts.push(`门店:${job.storeName}`);
  if (job.storeAddress) parts.push(`地址:${job.storeAddress}`);
  if (job.cityName || job.regionName) {
    parts.push(`地区:${[job.cityName, job.regionName].filter(Boolean).join('')}`);
  }
  if (job.distanceKm != null) parts.push(`距离:${job.distanceKm.toFixed(1)}km`);
  const displayLaborForm = sanitizeLaborFormForDisplay(job.laborForm);
  const displayPartTimeJobType = sanitizeLaborFormForDisplay(job.partTimeJobType);
  if (displayLaborForm) {
    parts.push(
      displayPartTimeJobType && displayPartTimeJobType !== displayLaborForm
        ? `用工:${displayLaborForm}(${displayPartTimeJobType})`
        : `用工:${displayLaborForm}`,
    );
  }
  if (job.salaryDesc) parts.push(`薪资:${job.salaryDesc}`);
  if (job.settlementSummary) parts.push(`结算:${job.settlementSummary}`);
  if (job.shiftSummary) parts.push(`班次:${job.shiftSummary}`);

  const welfareSummary = formatJobWelfareFacts(job);
  if (welfareSummary) parts.push(`福利:${welfareSummary}`);

  const bookingConstraint = formatBookingConstraint(job);
  if (bookingConstraint) parts.push(`约面要求:${bookingConstraint}`);

  return parts.join(' | ');
}

function formatJobWelfareFacts(job: RecommendedJobSummary): string | null {
  const welfare = job.welfareFacts;
  if (!welfare) return null;

  const labels = {
    company: '公司提供',
    allowance: '仅补贴（不直接提供）',
    self_or_none: '无（员工自理/公司不提供）',
    unspecified: '未明确',
  } as const;
  const facts = [
    `员工餐${labels[welfare.meals]}`,
    `住宿${labels[welfare.accommodation]}`,
    welfare.hasTrafficAllowance ? '有交通补贴' : null,
    welfare.hasPromotionWelfare ? '有晋升福利说明' : null,
    welfare.otherWelfareItems.length > 0
      ? `其他福利:${welfare.otherWelfareItems.join('、')}`
      : null,
  ].filter((fact): fact is string => Boolean(fact));

  return facts.join('，') || null;
}

function formatBookingConstraint(job: RecommendedJobSummary): string | null {
  const constraints: string[] = [];

  if (job.ageRequirement && job.ageRequirement !== '不限') {
    constraints.push(`年龄${job.ageRequirement}`);
  }
  if (job.educationRequirement && job.educationRequirement !== '不限') {
    constraints.push(`学历${job.educationRequirement}`);
  }
  if (
    job.healthCertificateRequirement &&
    job.healthCertificateRequirement !== '未明确要求' &&
    job.healthCertificateRequirement !== '不限'
  ) {
    constraints.push(`健康证${job.healthCertificateRequirement}`);
  }
  // 字段名与取值分开写：取值本身是完整结论（"不接受学生（仅限社会人士）"），
  // 直接拼「学生」前缀会读成「学生不接受学生」，被模型误读成相反结论。
  if (job.studentRequirement) {
    constraints.push(`学生身份:${job.studentRequirement}`);
  }

  if (constraints.length === 0) return null;
  return constraints.join('，');
}
