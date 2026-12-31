// ==================== 聊天会话类型 ====================

export interface ChatMessage {
  id: string;
  messageId?: string;
  chatId: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  candidateName?: string;
  managerName?: string;
  messageType?: string;
  payload?: Record<string, unknown>;
  source?: string;
  /** 后台依据 PeaShot 发送许可和回执补充的展示归属。 */
  replySender?: import('../../../../src/types/wecom-channel').ReplySender;
  channelType?: 'wecom-stride' | 'wecom-peashot' | null;
  contactType?: string;
  isSelf?: boolean;
  avatar?: string;
  /** 渠道回调提供的外部联系人 ID。 */
  externalUserId?: string;
}

export interface ChatMessagesResponse {
  messages: ChatMessage[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ChatSession {
  chatId: string;
  candidateName?: string;
  managerName?: string;
  messageCount: number;
  lastMessage?: string;
  lastTimestamp?: number;
  avatar?: string;
  contactType?: string;
}

/**
 * 会话列表游标。
 * 列表按 (lastTimestamp DESC, chatId DESC) 排序，新消息会把会话顶到列表头；
 * offset 分页会整体漂移导致翻页重复/漏项，所以锚在排序键本身上。
 */
export interface ChatSessionCursor {
  timestamp: string;
  chatId: string;
}

export interface ChatSessionPage {
  sessions: ChatSession[];
  /** 时间窗（叠加搜索条件）内的会话总数，与已加载条数无关 */
  total: number;
  /** 为 null 表示已到末页 */
  nextCursor: ChatSessionCursor | null;
}

export interface ChatDailyStatsItem {
  date: string;
  messageCount: number;
  sessionCount: number;
}

export interface ChatSummaryStats {
  totalSessions: number;
  totalMessages: number;
  activeSessions: number;
}

export interface ChatTrendItem {
  hour: string;
  message_count: number;
  active_users: number;
  active_chats: number;
}

export interface MessageStats {
  total: number;
  success: number;
  failed: number;
  avgDuration: number;
  avgTtft?: number;
}

// ==================== Agent 响应类型 ====================

export interface AgentTextPart {
  type: 'text';
  text: string;
  state?: 'done' | 'streaming';
}

export interface AgentDynamicToolPart {
  type: 'dynamic-tool';
  toolName: string;
  toolCallId: string;
  state: 'pending' | 'running' | 'output-available' | 'error';
  input?: Record<string, unknown>;
  output?: Record<string, unknown>;
  error?: string;
}

export type AgentMessagePart = AgentTextPart | AgentDynamicToolPart;

export interface AgentResponseMessage {
  id?: string;
  role: 'user' | 'assistant' | 'system';
  parts: AgentMessagePart[];
}

export interface AgentInvocationRecord {
  request?: Record<string, unknown> | null;
  response: Record<string, unknown> | null;
  isFallback: boolean;
}

export interface ExecutionEvent {
  observationReason?: string;
  id: number;
  type: string;
  traceId: string;
  userId?: string;
  corpId?: string;
  chatId?: string;
  scenario?: string;
  callerKind?: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

// ==================== 消息处理记录 ====================

/**
 * 与后端 `src/types/agent-telemetry.types.ts` 的 AgentToolCallStatus 对齐。
 *
 * 前后端物理隔离、无共享类型包，只能各写一份——所以由
 * `scripts/vocab/validate-vocab-parity.ts` 在 ci:check 里做一致性校验。
 * 本类型此前缺 'unknown'（后端 2026 年加档时前端没跟），已补齐。
 */
export type MessageRecordToolCallStatus = 'ok' | 'empty' | 'narrow' | 'unknown' | 'error';

export interface MessageRecordToolCall {
  toolCallId?: string;
  decisions?: Array<{ label: string; detail: string }>;
  toolName: string;
  args: Record<string, unknown>;
  result?: unknown;
  /** 结果条数：数组 length 或 items/data/total/count 推断；无法推断时省略 */
  resultCount?: number;
  status?: MessageRecordToolCallStatus;
  durationMs?: number;
  errorType?: string;
  apiCode?: string | number;
}

export interface MessageRecordAgentStep {
  stepIndex: number;
  /** 守卫 replan 合并两轮 steps 时的归属：first=被作废首版，replan=重生成；单轮无此字段 */
  generation?: 'first' | 'replan';
  text?: string;
  reasoning?: string;
  toolCalls: MessageRecordToolCall[];
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  durationMs?: number;
  finishReason?: string;
}

export type MessageRecordAnomalyFlag =
  | 'tool_loop'
  | 'tool_empty_result'
  | 'tool_narrow_result'
  | 'tool_chain_overlong'
  | 'no_tool_called';

export type MessageRecordAlertType =
  | 'agent'
  | 'message'
  | 'delivery'
  | 'system'
  | 'merge'
  | 'unknown';

export interface MessageRecordPostProcessingStepStatus {
  name: string;
  status: 'success' | 'failure' | 'skipped';
  success: boolean;
  durationMs: number;
  error?: string;
  reason?: string;
}

export interface MessageRecordPostProcessingStatus {
  status: 'running' | 'completed' | 'completed_with_errors' | 'skipped' | 'interrupted';
  startedAt: string;
  completedAt?: string;
  interruptedAt?: string;
  durationMs?: number;
  counts: {
    total: number;
    succeeded: number;
    failed: number;
    skipped: number;
  };
  steps: MessageRecordPostProcessingStepStatus[];
}

export interface MessageRecordMemorySnapshot {
  currentStage: string | null;
  presentedJobIds: number[] | null;
  recommendedJobIds: number[] | null;
  sessionFacts: Record<string, unknown> | null;
  profileKeys: string[] | null;
  /** 当前焦点岗位及精简记忆已具备的详情字段名单（对应后端 AgentFocusJobSnapshot） */
  currentFocusJob?: {
    jobId: number;
    availableDetailFields: string[];
  } | null;
}

// ==================== 出站/入站守卫 trace ====================

/**
 * `replan`：2026-09-09 起为同参数重生成档（首版作废、相同参数重进 generator）。
 * 2026-07-27 之前的老行也叫 replan，但是已删除的旧实现（带反馈 + 只读工具重写）——
 * 按 created_at 区分，新实现的行 reason_code 为 replanned / replan_exhausted。
 */
/** API 读取模型保留旧 revise/block 展示；运行时仅使用 pass/observe/repair/replan。 */
export type GuardrailDecision = 'pass' | 'observe' | 'repair' | 'replan' | 'revise' | 'block';

/** 入站守卫转人工摘要；block 仅兼容 guardrail_input 列的历史记录 */
export interface GuardrailInputTrace {
  decision: 'pass' | 'handoff' | 'block';
  riskType?: string;
  riskLabel?: string;
  reason?: string;
  reasonCode?: string;
}

/** 出站守卫单次审查摘要（first=首审，revised=修复后二审） */
export interface GuardrailReviewStepTrace {
  protocolLeak?: true;
  semanticReview?: {
    model: string;
    threshold: number;
    scores: Record<string, number>;
  };
  semanticFallback?: {
    errorKinds: string[];
    localRuleIds: string[];
    degradedRuleIds: string[];
    failedLocalRuleIds: string[];
  };
  stage: 'first' | 'revised';
  decision: GuardrailDecision;
  riskLevel: 'low' | 'medium' | 'high';
  ruleIds: string[];
  blockedRuleIds: string[];
  violationTypes: string[];
  repairMode: 'rewrite' | 'replan';
  reasonCode?: string;
}

/** 出站守卫全程 trace（guardrail_output 列）：首审 → 受控修复 → 二审 */
export interface GuardrailTurnTrace {
  steps: GuardrailReviewStepTrace[];
  repaired: boolean;
  finalOutcome?: 'reply' | 'handoff' | 'skipped';
  /** 只读兼容升级前 JSONB/API；不据此宣称人工已介入。 */
  finalDecision?: GuardrailDecision;
  legacyFinalDecision?: 'block';
  reasonCode?: string;
}

/** 出站守卫违规意见全文（guardrail_review_records 档案里的 GuardViolation） */
export interface GuardrailReviewViolation {
  type: string;
  evidence: string;
  suggestion: string;
  severity?: string;
  allowFailOpen?: boolean;
}

/** 出站守卫单次审查全文详情（档案版，含紧凑摘要裁掉的证据/反馈全文） */
export interface GuardrailReviewStepDetail {
  decision: GuardrailDecision;
  riskLevel: 'low' | 'medium' | 'high';
  ruleIds: string[];
  blockedRuleIds: string[];
  violations: GuardrailReviewViolation[];
  /** 注入重写 prompt 的违规反馈聚合文本 */
  feedback?: string;
}

export interface GuardrailSemanticFinding {
  code: string;
  evidenceQuote: string;
  userImpact: string;
  feedbackToGenerator: string;
}

export interface GuardrailSemanticReview {
  mode: 'shadow' | 'enforce' | 'confidence_downgraded';
  decision: GuardrailDecision;
  confidence: string;
  findings: GuardrailSemanticFinding[];
  draftReply: string;
  reviewedAt?: string;
}

/**
 * 出站守卫审查全程档案（guardrail_review_records 表，按 trace_id 关联）。
 * 仅守卫命中的回合存在；含首版全文/重写版全文，支撑详情页还原完整过程。
 */
export interface GuardrailReviewRecord {
  traceId: string;
  userMessage?: string;
  /** 首审对应的回复全文；是否采用由 Runner 最终处置决定 */
  firstReply: string;
  first: GuardrailReviewStepDetail;
  repairMode?: 'rewrite' | 'replan';
  repaired: boolean;
  /** 受控修复后的重写版全文 */
  revisedReply?: string;
  revised?: GuardrailReviewStepDetail;
  /** 重写时注入的既成副作用提示 */
  committedSideEffects?: string;
  finalOutcome?: 'reply' | 'handoff' | 'skipped';
  /** 只读兼容升级前 JSONB/API；不据此宣称人工已介入。 */
  finalDecision?: GuardrailDecision;
  legacyFinalDecision?: 'block';
  reasonCode?: string;
  semanticReviews: GuardrailSemanticReview[];
  createdAt?: string;
}

export interface MessageRecord {
  /** 处理流水标识，兼容 API 字段名 messageId。 */
  messageId?: string;
  receivedAt: string | number;
  userId?: string;
  userName?: string;
  managerName?: string;
  botImId?: string;
  chatId: string;
  messagePreview?: string;
  replyPreview?: string;
  totalDuration: number;
  aiDuration?: number;
  ttftMs?: number;
  sendDuration?: number;
  queueDuration?: number;
  prepDuration?: number;
  replySegments?: number;
  status: 'success' | 'failed' | 'failure' | 'processing' | 'timeout';
  error?: string;
  alertType?: MessageRecordAlertType;
  scenario?: string;
  tokenUsage?: number;
  isFallback?: boolean;
  fallbackSuccess?: boolean;
  agentInvocation?: AgentInvocationRecord | null;
  batchId?: string;
  /** 工具调用详情（取代旧的 tools string[]） */
  toolCalls?: MessageRecordToolCall[] | null;
  /** 每步循环快照（text/reasoning/toolCalls/usage） */
  agentSteps?: MessageRecordAgentStep[] | null;
  /** 异常信号标签，用于周报/巡检过滤 */
  anomalyFlags?: MessageRecordAnomalyFlag[];
  /** 本轮触发时的记忆上下文快照 */
  memorySnapshot?: MessageRecordMemorySnapshot;
  /** turn-end 后处理状态 */
  postProcessingStatus?: MessageRecordPostProcessingStatus;
  /** 入站守卫转人工摘要（旧 block 记录只读兼容，仅风险命中时非空） */
  guardrailInput?: GuardrailInputTrace;
  /** 出站守卫全程 trace（首审→repair→二审） */
  guardrailOutput?: GuardrailTurnTrace;
  /** 出站守卫审查全程档案（详情接口附带；仅守卫命中回合非空，历史数据无） */
  guardrailReview?: GuardrailReviewRecord;
  /** Agent 执行过程事件（详情接口按 created_at 升序附带，最多 200 条） */
  executionEvents?: ExecutionEvent[];
}
