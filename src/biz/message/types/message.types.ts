import type { ModelInvocation } from '@observability/context/model-invocations';
import type {
  AgentMemorySnapshot,
  AgentStepDetail,
  AgentToolCall,
} from '@shared-types/agent-telemetry.types';
import type {} from '@shared-types/guardrail.contract';
import type {
  AlertErrorType,
  AnomalyFlag,
  PostProcessingStatus,
} from '@shared-types/tracking.types';
import type { GuardrailInputTrace, GuardrailTurnTrace } from '@shared-types/guardrail.contract';
import type { MessageProcessingStatus } from '@enums/message.enum';
import type { HistoryOnlyReason } from '@enums/message-filter.enum';
import type { HostingRoute } from '@/types/hosting-route';

/**
 * 聊天消息输入格式
 */
export interface ChatMessageInput {
  chatId: string;
  messageId: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  candidateName?: string;
  managerName?: string;
  messageType?: number;
  source?: number;
  isRoom?: boolean;
  imBotId?: string;
  hostingRoute?: HostingRoute;
  strideTarget?: import('@/types/wecom-channel').StrideTarget;
  identityPending?: boolean;
  imContactId?: string;
  contactType?: number;
  isSelf?: boolean;
  payload?: Record<string, unknown>;
  avatar?: string;
  /** 渠道提供的外部联系人 ID，与会话 ID、联系人系统 ID 分别保存。 */
  externalUserId?: string;
  /** 候选人消息只存历史、交给真人处理的原因；已交给 Agent 的消息不填。 */
  historyOnlyReason?: HistoryOnlyReason;
}

/** 会话最近一条候选人消息（复聊待答闸 / 已回话判定用）。 */
export interface LatestCandidateMessage {
  messageId: string;
  content: string;
  timestamp: number;
  historyOnlyReason?: HistoryOnlyReason;
}

/**
 * 会话摘要（分组后的结果）
 */
export interface ChatSessionSummary {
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
 *
 * 会话按 (lastTimestamp DESC, chatId DESC) 排序，新消息会把会话顶到列表头；
 * 用 offset 分页会整体漂移导致翻页重复/漏项，所以锚在排序键本身上。
 */
export interface ChatSessionCursor {
  timestamp: string;
  chatId: string;
}

export interface ChatSessionPageQuery {
  startDate: Date;
  endDate: Date;
  limit: number;
  search?: string;
  cursor?: ChatSessionCursor;
}

export interface ChatSessionPage {
  sessions: ChatSessionSummary[];
  /** 时间窗（叠加搜索条件）内的会话总数，与本页条数无关 */
  total: number;
  /** 为 null 表示已到末页 */
  nextCursor: ChatSessionCursor | null;
}

/**
 * 消息处理记录输入
 */
export interface MessageProcessingRecordInput {
  /** 本次处理的流水标识。渠道输入见调用快照 request.sourceMessageIds。 */
  messageId: string;
  chatId: string;
  userId?: string;
  userName?: string;
  managerName?: string;
  /** 托管账号系统 wxid（= bot_im_id），取自 botIdentity.imBotId */
  botImId?: string;
  sourceOccurredAt?: number;
  receivedAt: number;
  messagePreview?: string;
  replyPreview?: string;
  replySegments?: number;
  status: MessageProcessingStatus;
  error?: string;
  alertType?: AlertErrorType;
  scenario?: string;
  totalDuration?: number;
  queueDuration?: number;
  prepDuration?: number;
  aiDuration?: number;
  ttftMs?: number;
  sendDuration?: number;
  tokenUsage?: number;
  isFallback?: boolean;
  fallbackSuccess?: boolean;
  agentInvocation?: unknown;
  modelInvocations?: ModelInvocation[];
  batchId?: string;
  /** 工具调用详情：[{ name, args, result, resultCount, status, durationMs }, ...] */
  toolCalls?: AgentToolCall[];
  /** 每步循环快照 */
  agentSteps?: AgentStepDetail[];
  /** 异常信号标签（由 tracking 自动计算） */
  anomalyFlags?: AnomalyFlag[];
  /** 入站守卫拦截摘要（仅拦截命中时非空） */
  /** 出站守卫全程 trace（首审→repair→二审，紧凑摘要） */
  guardrailInput?: GuardrailInputTrace;
  guardrailOutput?: GuardrailTurnTrace;
  /** 本轮触发时的记忆上下文快照 */
  memorySnapshot?: AgentMemorySnapshot;
  /** turn-end 后处理状态 */
  postProcessingStatus?: PostProcessingStatus;
}
