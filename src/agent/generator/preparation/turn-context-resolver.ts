import { normalizeHealthCertificateState } from '@resolution/candidate/health-certificate-state';
import { MessageType } from '@enums/message-callback.enum';
import { inferCitiesFromGeoSignals } from '@resolution/geo/city-adjudicator';
import { isConcreteCityScope } from '@resolution/geo';
import { parseCandidateFieldsFromText } from '@resolution/candidate';
import {
  buildVisualSheetIndex,
  extractCandidateTextsFromCorpus,
} from '@resolution/signal/self-report';
import {
  isUserProfileFactValue,
  unwrapUserProfileFactValue,
  type UserProfileFacts,
} from '@memory/long-term/long-term.types';
import type {
  Preferences,
  SessionFacts,
  WeworkSessionState,
} from '@memory/short-term/short-term.types';
import { unwrapSessionFacts, unwrapSessionFactValue } from '@memory/short-term/short-term.types';
import type { RecommendedJobSummary } from '@resolution/job/types';
import { classifyStudentEligibility } from '@resolution/job';
import type {
  BrandResolutionSource,
  BrandResolution,
  SessionBrandState,
} from '@resolution/brand/brand-resolution.types';
import {
  isValidLaborForm,
  sanitizeJobDisplayText,
  type LaborFormIntentDecision,
} from '@resolution/labor-form';
import { projectTurnHints, resolveTurnHints } from '@resolution/turn-hints/reducer';
import type { TurnHintFieldPath, TurnHints } from '@resolution/turn-hints/turn-hint.types';
import type { CorpusBlock } from '@shared-types/corpus.types';
import type { ModelMessage } from 'ai';
import type { AgentMemorySnapshot, GeneratorInvokeParams } from '../generator.types';
import type {
  HardConstraintsPromptView,
  InterviewPromptView,
  PromptModel,
  PromptSecurityView,
  StudentJobVerdictView,
  TurnHintsPromptView,
} from '../context/context.types';
import { FINAL_CHECK_RULES } from '../context/sections/procedural/final-check.section';
import { formatCurrentTime } from '@infra/utils/date.util';
import type { PromptInjectionAssessment } from '../../guardrail/input/prompt-injection-detector';
import { PromptInjectionDetector } from '../../guardrail/input/prompt-injection-detector';
import {
  bookingFocusJobFallback,
  visibleBookingJobIds,
  visibleBookingWorkOrders,
  type MemoryPromptView,
} from '../context/sections/semantic/memory.section';
import type { CreateTurnLedgerInput } from './turn-ledger';
import type { NormalizedTurnInput } from './conversation-normalizer';
import type { TurnSourceSnapshot } from './turn-data-loader.service';
import { adjudicatePromptMemory, resolveActiveLaborForm } from './prompt-memory-adjudicator';
import { selectVisibleSessionJobs } from '@resolution/labor-form';
import { extractTextFromContent, HUMAN_AGENT_MESSAGE_MARKER } from './conversation-normalizer';
import { resolveToolContextModel, type ToolContextModel } from './tool-context.builder';
import type { LoadedGeoAnchor } from './turn-data-loader.service';
import { resolveBrands, resolveBrandMentionKeys } from '@resolution/brand/brand-matcher';
import { resolveContactCityHint } from './contact-city-hint';
import {
  hasPriorCandidateTurn as hasPriorTurn,
  selectEvidenceDialogueMessages,
} from '@resolution/signal/corpus';
import {
  stripFriendVerifyGreeting,
  stripTimeContext,
  isVisualSourcePart,
  stripLocationShareMarkup,
  stripMessageDecorations,
} from '@resolution/signal/markers';
import { visualJobNames, type VisualSheetIndex } from '@resolution/signal/visual';

const RETURNING_USER_ENTRY_STAGE = 'job_consultation';

export interface ResolvedTurnContext {
  entryStage: string | null;
  promptModel: PromptModel;
  toolModel: ToolContextModel;
  ledgerSeed: CreateTurnLedgerInput;
  initialGeoResolution?: LoadedGeoAnchor;
  memorySnapshot: AgentMemorySnapshot;
}

/**
 * 把原始源快照裁决成 Prompt 与工具共同消费的唯一回合视图。
 *
 * 这里不做 IO、不拼最终 Prompt，也不创建可变 Ledger；相同输入必然得到相同输出。
 */
export function resolveTurnContext(input: {
  params: GeneratorInvokeParams;
  normalizedInput: NormalizedTurnInput;
  sources: TurnSourceSnapshot;
  normalizedMessages: ModelMessage[];
  conversationCorpusBlocks: CorpusBlock[];
  /** 与 normalizedMessages 同批的「真人正在沟通」态（normalizeConversationWithCorpus 产出）。 */
  humanTakeoverActive?: boolean;
  injectionAssessment: PromptInjectionAssessment;
  /** 本轮统一时间锚点，避免纯裁决函数内部读取系统时钟。 */
  nowMs: number;
}): ResolvedTurnContext {
  const {
    params,
    normalizedInput,
    sources,
    normalizedMessages,
    conversationCorpusBlocks,
    injectionAssessment,
    nowMs,
  } = input;
  const dialogue = selectEvidenceDialogueMessages(conversationCorpusBlocks);
  const hasPriorCandidateTurn = hasPriorTurn(dialogue);
  const promptMemoryView = adjudicatePromptMemory(sources.memory, hasPriorCandidateTurn);
  const activeLaborForm = resolveActiveLaborForm(sources.memory, normalizedInput.laborFormIntent);

  const stageGoals = Object.fromEntries(
    sources.strategyConfig.stage_goals.stages.map((stage) => [stage.stage, stage]),
  );
  const persistedStage = sources.memory.shortTerm.stage.currentStage ?? undefined;
  const returningUserStage = persistedStage
    ? undefined
    : resolveReturningUserStage(sources.memory.longTerm.semantic.profile);
  const entryStage =
    persistedStage ??
    (returningUserStage && stageGoals[returningUserStage] ? returningUserStage : undefined) ??
    Object.keys(stageGoals)[0] ??
    null;
  const sessionState = sources.memory.shortTerm.sessionState;
  const hardConstraints = resolveHardConstraintsPromptView({
    sessionFacts: sessionState?.facts ?? null,
    turnHints: sources.memory.turnHints,
    laborFormIntent: normalizedInput.laborFormIntent,
    brandState: sources.turnBrandContext.state,
    // 与 [会话记忆] 同一道可见性门：用工形式切换后被隐藏的岗位也不进逐岗结论。
    sessionJobs: {
      presentedJobs: selectVisibleSessionJobs(
        sessionState?.presentedJobs,
        activeLaborForm,
        normalizedInput.laborFormIntent,
      ),
      currentFocusJob:
        selectVisibleSessionJobs(
          sessionState?.currentFocusJob ? [sessionState.currentFocusJob] : [],
          activeLaborForm,
          normalizedInput.laborFormIntent,
        )[0] ?? null,
    },
  });
  const memoryView: MemoryPromptView = {
    isOpening: !hasPriorCandidateTurn,
    adjudication: promptMemoryView,
    booking: sources.booking,
    realtimeGroups: sources.realtimeGroups,
    contactName: params.contactName,
    contactBrandAliases: sources.turnBrandContext.nicknameBrands,
    contactCityHint: resolveContactCityHint(
      params.contactName,
      hardConstraints.facts?.preferences.city?.value ?? null,
    ),
    currentLaborFormIntent: normalizedInput.laborFormIntent,
    activeLaborForm,
  };
  const turnHintsView = resolveTurnHintsPromptView({
    displayTurnHints: promptMemoryView.displayTurnHints,
    pendingFields: promptMemoryView.pendingTurnHintFields,
    currentTurnTexts: normalizedInput.currentTurnTexts,
  });
  const security: PromptSecurityView = injectionAssessment.detected
    ? {
        injectionWarning: {
          ruleId: injectionAssessment.ruleId ?? 'prompt_injection.unknown',
          category: injectionAssessment.category ?? 'system_marker',
          instruction: PromptInjectionDetector.GUARD_INSTRUCTION,
        },
      }
    : {};

  const visualSheetsByContent = buildVisualSheetIndex(sources.visualFacts ?? []);
  const candidateTexts = extractCandidateTextsFromCorpus(conversationCorpusBlocks, {
    includeVisualSelfReports: false,
  });
  const bookingWorkOrderJobIds = visibleBookingJobIds(sources.booking);
  const bookingWorkOrders = visibleBookingWorkOrders(sources.booking);
  const ledgerSeed: CreateTurnLedgerInput = {
    brandCatalog: sources.brandCatalog,
    initialVisualFacts: sources.visualFacts,
    imageMessageIds: params.imageMessageIds?.filter(
      (messageId) => params.visualMessageTypes?.[messageId] !== MessageType.EMOTION,
    ),
    candidateBrandSignals: resolveCandidateBrandSignals(
      normalizedInput.currentTurnTexts,
      sources.brandCatalog,
      params.contactName,
    ),
    mentionedBrands: collectMentionedBrands({
      sources,
      visualSheetsByContent,
      dialogue,
      hasPriorCandidateTurn,
      contactName: params.contactName,
    }),
    turnHints: sources.memory.turnHints,
    laborFormIntent: normalizedInput.laborFormIntent,
    collectedFields: parseCandidateFieldsFromText(
      normalizedInput.currentUserMessage ? [normalizedInput.currentUserMessage] : [],
      nowMs,
    ),
    geoSignalCities: inferCitiesFromGeoSignals(candidateTexts),
    // 焦点为空时用本轮预约快照里唯一的已约岗位兜底（J5/J6：已约候选人回头追问能按岗位 ID 重查）。
    currentFocusJob:
      sources.memory.shortTerm.sessionState?.currentFocusJob ??
      bookingFocusJobFallback(bookingWorkOrders),
  };
  // 历史阶段可能已从当前策略删除；保持旧 Context 行为：入口阶段继续写入工具/账本，
  // Prompt 的阶段策略回落当前配置首阶段，避免整个策略块静默消失。
  const currentStageConfig =
    (entryStage ? (stageGoals[entryStage] ?? null) : null) ??
    sources.strategyConfig.stage_goals.stages[0] ??
    null;
  const promptModel: PromptModel = {
    scenario: params.scenario ?? 'candidate-consultation',
    // 群聊判据只认 imRoomId（与渠道层 isGroupChat 同源）。apiType 是托管平台的
    // 企业级/小组级 API 档位，小组级账号的 1:1 私聊同样带 apiType='group'——
    // 用它判通道会给私聊注入「被 @ 才回复、隐私信息引导私聊」的群聊规范。
    channelType: params.imRoomId ? 'group' : 'private',
    currentTimeText: formatCurrentTime(nowMs),
    identity: {
      botUserId: params.botUserId,
      nickname: sources.accountIdentity.nickname ?? undefined,
      gender: sources.accountIdentity.gender ?? undefined,
    },
    strategy: {
      roleSetting: sources.strategyConfig.role_setting,
      persona: sources.strategyConfig.persona,
      redLines: sources.strategyConfig.red_lines,
      thresholds: sources.strategyConfig.red_lines.thresholds ?? [],
      stages: sources.strategyConfig.stage_goals.stages,
      currentStage: currentStageConfig,
    },
    memory: memoryView,
    groupInventory: sources.groupInventory,
    turnHints: turnHintsView,
    hardConstraints,
    security,
    criticalTurnInstructions: resolveCriticalTurnInstructions({
      currentUserMessage: normalizedInput.currentUserMessage,
      normalizedMessages,
    }),
  };
  const resolvedSessionFacts = hardConstraints.facts
    ? {
        interview_info: {
          ...hardConstraints.facts.interview,
          has_health_certificate: normalizeHealthCertificateState(
            hardConstraints.facts.interview.has_health_certificate,
          ),
        },
        preferences: hardConstraints.facts.preferences,
        reasoning: 'resolved turn constraints',
      }
    : null;
  const toolModel = resolveToolContextModel({
    params,
    memory: sources.memory,
    normalizedMessages,
    conversationCorpusBlocks,
    entryStage,
    stageGoals,
    thresholds: sources.strategyConfig.red_lines.thresholds ?? [],
    resolvedSessionFacts,
    contactBrandAliases: sources.turnBrandContext.nicknameBrands,
    sessionBrandState: sources.turnBrandContext.state,
    currentUserMessage: normalizedInput.currentUserMessage,
    currentLaborFormIntent: normalizedInput.laborFormIntent,
    bookingWorkOrderJobIds,
    bookingWorkOrders,
    recentPostInterviewEntries:
      sources.booking.state === 'hidden' ||
      (sources.booking.state === 'active' && sources.booking.syncing)
        ? undefined
        : sources.booking.recentPostInterviewEntries,
    humanTakeoverActive: input.humanTakeoverActive,
    realtimeGroupCities: sources.realtimeGroups
      .map((group) => group.city)
      .filter(isConcreteCityScope),
    availableGroupCities: sources.availableGroupCities,
  });

  return {
    entryStage,
    promptModel,
    toolModel,
    ledgerSeed,
    initialGeoResolution: sources.geoAnchor,
    memorySnapshot: buildMemorySnapshot(sources.memory, entryStage),
  };
}

/** 只提取本轮候选人原话的品牌信号，供账本与同期图片一起裁决。 */
function resolveCandidateBrandSignals(
  messages: readonly string[],
  catalog: TurnSourceSnapshot['brandCatalog'],
  contactName?: string,
): BrandResolution[] {
  return messages
    .filter((message) => !isVisualSourcePart(message))
    .flatMap((message) =>
      resolveBrands(stripMessageDecorations(message), 'user_text', catalog ?? [], contactName),
    );
}

/**
 * 只汇总本次业务上下文提及过的品牌，不裁定意向、不更新品牌状态。
 * 复用品牌域目录、词形归一与品类配置；负向/履历照收，教学、工具参数与 Agent 自产回复不入语料。
 */
function collectMentionedBrands(input: {
  sources: TurnSourceSnapshot;
  visualSheetsByContent: VisualSheetIndex;
  dialogue: Readonly<ReturnType<typeof selectEvidenceDialogueMessages>>;
  hasPriorCandidateTurn: boolean;
  contactName?: string;
}): ReadonlySet<string> | null {
  const { sources } = input;
  const catalog = sources.brandCatalog;
  if (
    !catalog?.length ||
    sources.memory._warnings?.length ||
    sources.booking.state === 'hidden' ||
    sources.warnings.some((warning) =>
      ['brand', 'brand_catalog', 'visual_facts'].includes(warning.source),
    )
  ) {
    return null;
  }

  const mentioned = new Set<string>();
  const collect = (value: unknown, source: BrandResolutionSource = 'user_text') => {
    const texts = Array.isArray(value) ? value : [value];
    for (const text of texts) {
      if (typeof text !== 'string' || !text.trim()) continue;
      for (const key of resolveBrandMentionKeys(text, source, catalog)) mentioned.add(key);
    }
  };
  const collectIds = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const id of value) {
      const brand = catalog.find((item) => item.id === id);
      if (brand) collect(brand.name);
    }
  };

  // 不剥引用块、不只选候选人自陈：本集合只回答“是否提及”，不负责归属或极性。
  // Agent 自产回复不构成出处（chat 6aaf831e）：其合法推荐由下方岗位池/工单/品牌状态承接；
  // 经理侧只认带来源标记的真人手动文本，经理发图走 visualSheetsByContent。
  for (const message of input.dialogue) {
    const text = extractTextFromContent(message.content);
    const body = text.startsWith(HUMAN_AGENT_MESSAGE_MARKER)
      ? text.slice(HUMAN_AGENT_MESSAGE_MARKER.length).trim()
      : text;
    const picture = input.visualSheetsByContent.get(stripTimeContext(body).trim());
    if (picture?.kind === 'job_posting' || picture === null) {
      // 已确认图片的品牌统一从下方消息事实读取。正文无法消歧时不把发布方当作候选人提及。
      continue;
    } else if (message.role !== 'assistant') {
      for (const key of resolveBrandMentionKeys(text, 'user_text', catalog, input.contactName))
        mentioned.add(key);
    } else if (text.startsWith(HUMAN_AGENT_MESSAGE_MARKER)) {
      collect(text.slice(HUMAN_AGENT_MESSAGE_MARKER.length));
    }
  }
  collect(input.contactName, 'contact_name');
  collect(sources.turnBrandContext.nicknameBrands);

  const session = sources.memory.shortTerm.sessionState;
  for (const state of [session?.facts?.brand, sources.turnBrandContext.state]) {
    collect(state?.currentBrand?.canonicalName);
    collectIds(state?.currentBrand?.brandId != null ? [state.currentBrand.brandId] : null);
    collect(state?.excludedBrands?.map((brand) => brand.canonicalName));
  }
  if (input.hasPriorCandidateTurn) {
    collect(unwrapUserProfileFactValue(sources.memory.longTerm.semantic.jobIntent?.brands));
  }

  // 与工具 archive.recentBrandPool 相同的三个历史岗位来源，额外承接岗位名中的品牌。
  const jobs = [
    ...(session?.presentedJobs ?? []),
    ...(session?.lastCandidatePool ?? []),
    ...(session?.currentFocusJob ? [session.currentFocusJob] : []),
  ];
  for (const job of jobs) {
    collect(job.brandName);
    collect(job.jobName);
  }
  if (sources.booking.state === 'active') {
    for (const { workOrder } of sources.booking.entries) {
      collect(workOrder.brandName);
      collect(workOrder.jobName);
      collectIds([workOrder.brandId]);
    }
  }
  for (const record of sources.booking.recentPostInterviewEntries ?? []) {
    collect(record.brandName);
    collect(record.jobName);
  }
  for (const { sheet } of sources.visualFacts ?? []) {
    collect(visualJobNames(sheet), 'image_description');
  }
  return mentioned;
}

function resolveReturningUserStage(profile: UserProfileFacts | null): string | undefined {
  if (!profile) return undefined;
  return profile.name?.value || profile.phone?.value ? RETURNING_USER_ENTRY_STAGE : undefined;
}

/** 关键轮规则裁决；Section 不读取原始消息或执行正则，只渲染确定性命中结果。 */
export function resolveCriticalTurnInstructions(input: {
  currentUserMessage?: string;
  normalizedMessages: readonly ModelMessage[];
}): string[] {
  const current = input.currentUserMessage ?? '';
  const recent = input.normalizedMessages
    .slice(-12)
    .map((message) => `${message.role}: ${extractTextFromContent(message.content)}`)
    .join('\n');
  const combined = `${recent}\n${current}`;
  const candidateSide = [
    ...input.normalizedMessages
      .slice(-12)
      .map((message) => toCandidateSideText(message))
      .filter(Boolean),
    stripNonCandidateMarkup(current),
  ].join('\n');
  const targets = { current, combined, candidate_side: candidateSide };

  return FINAL_CHECK_RULES.filter((rule) => {
    if (rule.trigger !== 'turn') return false;
    const text = targets[rule.target];
    return rule.patterns.every((pattern) => pattern.test(text));
  }).map((rule) => rule.text);
}

/** candidate_side 视图的单条投影：候选人原话与真人经理手动消息保留，Agent 自产文本丢弃。 */
function toCandidateSideText(message: ModelMessage): string {
  const text = extractTextFromContent(message.content);
  if (message.role === 'user') return stripNonCandidateMarkup(text);
  if (message.role === 'assistant' && text.includes(HUMAN_AGENT_MESSAGE_MARKER)) {
    return stripNonCandidateMarkup(text.replace(HUMAN_AGENT_MESSAGE_MARKER, ''));
  }
  return '';
}

/** 剥掉 user 消息里不是候选人打的字：引用块、时间后缀、位置分享 POI、加好友系统语。 */
function stripNonCandidateMarkup(text: string): string {
  return stripFriendVerifyGreeting(
    stripLocationShareMarkup(stripMessageDecorations(text), ' '),
    ' ',
  ).trim();
}

/** 把共享 TurnHints 裁决结果投影成 Section 可直接渲染的两档视图。 */
export function resolveTurnHintsPromptView(input: {
  displayTurnHints: TurnHints | null;
  pendingFields: readonly TurnHintFieldPath[];
  currentTurnTexts: readonly string[];
}): TurnHintsPromptView {
  const pending = new Set(input.pendingFields);
  const currentFields = new Set<TurnHintFieldPath>();
  for (const fact of resolveTurnHints(input.displayTurnHints)) {
    if (!pending.has(fact.field)) currentFields.add(fact.field);
  }
  return {
    current: selectClaims(input.displayTurnHints, currentFields),
    pendingConfirmation: selectClaims(input.displayTurnHints, pending),
    currentTurnTexts: input.currentTurnTexts,
  };
}

/** 合并会话事实与本轮高置信规则事实；同一份结果同时约束 Prompt 与工具模型。 */
export function resolveHardConstraintsPromptView(input: {
  sessionFacts: SessionFacts | null;
  turnHints: TurnHints | null;
  laborFormIntent: LaborFormIntentDecision;
  brandState: SessionBrandState | null;
  /** 已过 Prompt 可见性门的会话岗位记忆；学生身份逐岗结论只读已展示岗位与当前焦点岗位。 */
  sessionJobs?: {
    presentedJobs: readonly RecommendedJobSummary[];
    currentFocusJob: RecommendedJobSummary | null;
  };
}): HardConstraintsPromptView {
  const trusted = unwrapSessionFacts(input.sessionFacts, { minConfidence: 'high' });
  const current = projectTurnHints(input.turnHints, { minConfidence: 'high' });
  const hasFacts = Boolean(trusted || current || input.laborFormIntent.kind === 'set');
  if (!hasFacts) return { facts: null, brandState: input.brandState };

  const interview: InterviewPromptView = {
    ...emptyInterviewInfo(),
    ...dropNulls(trusted?.interview_info),
    ...dropNulls(current?.interview_info),
  };
  const previousLaborForm =
    current?.preferences.labor_form ?? trusted?.preferences.labor_form ?? null;
  const activeLaborForm =
    input.laborFormIntent.kind === 'set'
      ? input.laborFormIntent.value
      : input.laborFormIntent.kind === 'clear' &&
          isValidLaborForm(previousLaborForm) &&
          input.laborFormIntent.clearedValues.some((value) => value === previousLaborForm)
        ? null
        : previousLaborForm;

  const preferences: Preferences = {
    brand_ids: current?.preferences.brand_ids ?? trusted?.preferences.brand_ids ?? null,
    salary: current?.preferences.salary ?? trusted?.preferences.salary ?? null,
    position: current?.preferences.position ?? trusted?.preferences.position ?? null,
    schedule: current?.preferences.schedule ?? trusted?.preferences.schedule ?? null,
    city: current?.preferences.city ?? trusted?.preferences.city ?? null,
    district: current?.preferences.district ?? trusted?.preferences.district ?? null,
    location: current?.preferences.location ?? trusted?.preferences.location ?? null,
    labor_form: activeLaborForm,
    delayed_intent:
      current?.preferences.delayed_intent ?? trusted?.preferences.delayed_intent ?? null,
    short_term: current?.preferences.short_term ?? trusted?.preferences.short_term ?? null,
    open_position: current?.preferences.open_position ?? trusted?.preferences.open_position ?? null,
    time_windows: current?.preferences.time_windows ?? trusted?.preferences.time_windows ?? null,
    // 班次是可逆查岗偏好。轮末抽取保留 medium 证据等级，不能因此跨轮丢失；
    // 本轮日内变更由 Agent 提交带原话的工具参数，不能由规则轨覆盖已保存条件。
    schedule_constraint: unwrapSessionFactValue(
      input.sessionFacts?.preferences.schedule_constraint,
      { minConfidence: 'medium' },
    ),
    available_after:
      current?.preferences.available_after ?? trusted?.preferences.available_after ?? null,
  };

  // 学生能否安排在零工具轮也必须有结构化依据：is_student 合并为 true 时逐岗给出结论，
  // 不让模型从岗位摘要文案里自行推断（2026-10-09 批次 6ac85778：记忆写着不接受学生却答"这家接受学生"）。
  const studentJobVerdicts =
    interview.is_student === true ? buildStudentJobVerdicts(input.sessionJobs) : [];
  return {
    facts: { interview, preferences },
    brandState: input.brandState,
    ...(studentJobVerdicts.length > 0 ? { studentJobVerdicts } : {}),
  };
}

/**
 * 当前焦点岗位在前、已展示岗位在后，按 jobId 去重。同一岗位两处记录档位不一致时取已知档位
 * （焦点可能是旧版本写入、缺档）；全部缺档才是"未记录"，不回落到 studentRequirement 文本。
 */
function buildStudentJobVerdicts(
  jobs:
    | {
        presentedJobs: readonly RecommendedJobSummary[];
        currentFocusJob: RecommendedJobSummary | null;
      }
    | undefined,
): StudentJobVerdictView[] {
  if (!jobs) return [];
  const ordered = [
    ...(jobs.currentFocusJob ? [{ job: jobs.currentFocusJob, isFocus: true }] : []),
    ...jobs.presentedJobs.map((job) => ({ job, isFocus: false })),
  ];
  const byJobId = new Map<number, { job: RecommendedJobSummary; isFocus: boolean }>();
  for (const entry of ordered) {
    const existing = byJobId.get(entry.job.jobId);
    if (!existing) {
      byJobId.set(entry.job.jobId, entry);
    } else if (!existing.job.studentTier && entry.job.studentTier) {
      byJobId.set(entry.job.jobId, { job: entry.job, isFocus: existing.isFocus });
    }
  }
  return Array.from(byJobId.values()).map(({ job, isFocus }) => ({
    jobId: job.jobId,
    label: buildStudentVerdictJobLabel(job),
    isFocus,
    eligibility: classifyStudentEligibility(job.studentTier),
  }));
}

/**
 * 海绵 jobName 通常已是「品牌-门店-工种-用工形式」全称：已含品牌名时直接用，避免拼出
 * 「肯德基-狮山大学城店-肯德基-狮山大学城店-服务员」；只有工种短名时才补品牌与门店。
 */
function buildStudentVerdictJobLabel(job: RecommendedJobSummary): string {
  const jobName = sanitizeJobDisplayText(job.jobName);
  const brandName = job.brandName?.trim();
  if (jobName && (!brandName || jobName.includes(brandName))) return jobName;
  return (
    [brandName, job.storeName?.trim(), jobName]
      .filter((part): part is string => Boolean(part))
      .join('-') || '未命名岗位'
  );
}

function selectClaims(
  hints: TurnHints | null,
  fields: ReadonlySet<TurnHintFieldPath>,
): TurnHints | null {
  if (!hints) return null;
  const claims = hints.claims.filter((claim) => fields.has(claim.field));
  return claims.length > 0 ? { claims, reasoning: hints.reasoning } : null;
}

function dropNulls(obj: InterviewPromptView | undefined): Partial<InterviewPromptView> {
  if (!obj) return {};
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    result[key] = value;
  }
  return result as Partial<InterviewPromptView>;
}

function emptyInterviewInfo(): InterviewPromptView {
  return {
    name: null,
    phone: null,
    gender: null,
    age: null,
    is_student: null,
    education: null,
    has_health_certificate: null,
    upload_resume: null,
  };
}

function buildMemorySnapshot(
  memory: TurnSourceSnapshot['memory'],
  entryStage: string | null,
): AgentMemorySnapshot {
  const session = memory.shortTerm.sessionState;
  const presentedJobIds =
    session?.presentedJobs?.map((job) => job.jobId).filter((id): id is number => id != null) ??
    null;
  const recommendedJobIds =
    session?.lastCandidatePool?.map((job) => job.jobId).filter((id): id is number => id != null) ??
    null;
  const profile = memory.longTerm.semantic.profile;
  const profileKeys = profile
    ? Object.entries(profile)
        .filter(([, value]) => isUserProfileFactValue(value))
        .map(([key]) => key)
    : null;

  return {
    currentStage: entryStage,
    presentedJobIds: presentedJobIds?.length ? presentedJobIds : null,
    recommendedJobIds: recommendedJobIds?.length ? recommendedJobIds : null,
    sessionFacts: flattenSessionFacts(session?.facts ?? null),
    profileKeys: profileKeys?.length ? profileKeys : null,
    currentFocusJob: buildFocusJobSnapshot(session?.currentFocusJob ?? null),
  };
}

function buildFocusJobSnapshot(
  job: RecommendedJobSummary | null,
): AgentMemorySnapshot['currentFocusJob'] {
  if (!job) return null;
  const fields: NonNullable<AgentMemorySnapshot['currentFocusJob']>['availableDetailFields'] = [];
  if (job.salaryDesc) fields.push('salary');
  if (job.settlementSummary) fields.push('settlement');
  if (job.shiftSummary) fields.push('shift');
  if (job.welfareFacts) fields.push('welfare');
  if (job.ageRequirement) fields.push('age_requirement');
  if (job.educationRequirement) fields.push('education_requirement');
  if (job.healthCertificateRequirement) fields.push('health_certificate_requirement');
  if (job.studentRequirement) fields.push('student_requirement');
  if (job.storeAddress) fields.push('address');
  if (job.laborForm || job.partTimeJobType) fields.push('employment');
  return { jobId: job.jobId, availableDetailFields: fields };
}

function flattenSessionFacts(
  facts: WeworkSessionState['facts'] | null,
): Record<string, unknown> | null {
  if (!facts) return null;
  const flat: Record<string, unknown> = {};
  const collect = (group: Record<string, unknown> | null | undefined, prefix: string) => {
    if (!group) return;
    for (const [key, value] of Object.entries(group)) {
      if (value === null || value === undefined) continue;
      if (typeof value === 'string' && value.trim() === '') continue;
      if (Array.isArray(value) && value.length === 0) continue;
      flat[`${prefix}.${key}`] = value;
    }
  };
  collect(facts.interview_info as unknown as Record<string, unknown>, 'interview');
  collect(facts.preferences as unknown as Record<string, unknown>, 'pref');
  return Object.keys(flat).length > 0 ? flat : null;
}
