import type { ReplyTurn } from '@biz/reply-execution/reply-execution.types';
import type {
  ActionDenialReason,
  PermittedAction,
} from '@biz/action-permit/services/action-permit.service';
import type {
  AgentMemorySnapshot,
  AgentStepDetail,
  AgentToolCall,
} from '@shared-types/agent-telemetry.types';
import type { GuardrailTurnTrace } from '@shared-types/guardrail.contract';
import type { TurnOutcome } from '@agent/runner/agent-runner.types';
import type { TurnFinalizer } from '@agent/runner/turn-finalizer';
import type { WecomApiType, WecomSendFailureReason } from '@shared-types/wecom-api.types';

export { AlertErrorType } from '@shared-types/tracking.types';

export interface FilterResult {
  pass: boolean;
  reason?: string;
  content?: string;
  details?: unknown;
  historyOnly?: boolean;
}

export interface PipelineResult<T = unknown> {
  continue: boolean;
  data?: T;
  reason?: string;
  response?: {
    success: boolean;
    message: string;
  };
}

export interface FallbackMessageOptions {
  customMessage?: string;
  random?: boolean;
}

export interface AgentReply {
  content: string;
  reasoning?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

export interface AgentInvokeResult {
  /** SDK input prepared for this generation, used by the durable ordinary-reply checkpoint. */
  preparedRequest?: Record<string, unknown>;
  reply: AgentReply;
  isFallback: boolean;
  /** 本轮为非 reply 终态（skip_reply 主动沉默/handoff/工具短路），reply.content 可能为空 */
  isSkipped?: boolean;
  /** 守卫入站 handoff、出站 handoff 或 skipped 的归因；reply.content 仅供观测留痕，不得发送给候选人。 */
  guardrail?: TurnOutcome['guardrail'];
  processingTime: number;
  /** 扁平化的工具调用序列（含 resultCount/status/durationMs） */
  toolCalls?: AgentToolCall[];
  /** 每步循环快照 */
  agentSteps?: AgentStepDetail[];
  /** 出站守卫全程 trace（首审→repair→二审，写入 message_processing_records.guardrail_output 列） */
  guardrailOutput?: GuardrailTurnTrace;
  /** 本轮触发时的记忆上下文快照 */
  memorySnapshot?: AgentMemorySnapshot;
  responseMessages?: Array<Record<string, unknown>>;
  /**
   * 渠道无关的回合终态（由 runner 共享分类器 classifyReviewedOutcome 计算）：
   * reply→可投递，skipped/handoff→不投递。投递/沉默分支据此判定，与 runner 主动链路同源。
   */
  outcome?: TurnOutcome;
  /**
   * 回合记忆收尾句柄（agent 层封装 turn-end 触发的编排不变式）。渠道只需在已知投递结局后调
   * `settle({ delivered })`、replay 丢弃时调 `discard()`、处理锁释放前 `await whenSettled()`，
   * 不再直接持有/编排 runTurnEnd 闭包。
   */
  turnFinalizer?: TurnFinalizer;
}

export interface DeliveryContext {
  strideTarget?: import('@/types/wecom-channel').StrideTarget;
  acceptedScope?: import('./inbound-message').InboundMessage['acceptedScope'];
  connectionId?: string;
  corpId?: string;
  logicalTurnId?: string;
  inputOccurredAt?: string;
  replyTurn?: ReplyTurn;
  /** Return the committed turn to the caller without including it in delivery telemetry. */
  onSettled?: (turn: ReplyTurn) => void;
  /** Whitelisted task metadata only; never credentials or message history. */
  assertOwned?: () => Promise<void>;
  action?: PermittedAction;
  groupId?: string;
  token: string;
  imBotId: string;
  imContactId: string;
  externalUserId?: string;
  imRoomId: string;
  contactName: string;
  messageId: string;
  chatId: string;
  /**
   * 渠道侧幂等/回调关联键。仅在调用方有稳定出站身份时提供；分段投递会追加段序号。
   * 普通被动回复不能直接复用 messageId，因为它通常等于候选人入站 messageId。
   */
  externalRequestId?: string;
  _apiType?: WecomApiType;
}

/** A completed action can be reconciled without credentials for another send. */
export type RecoveryDeliveryContext = Omit<DeliveryContext, 'token'> & {
  resolveToken: () => Promise<string>;
};

export interface DeliveryResult {
  /** 仅携带已确认的渠道失败分类；续发还必须检查已发送/未知片段数。 */
  failureReason?: WecomSendFailureReason;
  /** Exact text accepted by the send API. Never includes unsent/unknown segments. */
  acceptedText?: string;
  unknownSegments?: number;
  success: boolean;
  segmentCount: number;
  failedSegments: number;
  deliveredSegments?: number;
  totalTime: number;
  error?: string;
  /** 投递层主动跳过本次发送（内部实现泄漏 / 已暂停托管）。 */
  skipped?: boolean;
  /** 跳过原因，用于排障。 */
  skipReason?: 'output_leak' | ActionDenialReason;
}

export class DeliveryFailureError extends Error {
  constructor(
    message: string,
    public readonly result: DeliveryResult,
  ) {
    super(message);
    this.name = 'DeliveryFailureError';
  }
}

export interface MessageSegment {
  content: string;
  index: number;
  total: number;
  isFirst: boolean;
  isLast: boolean;
}

export interface MessageHistoryItem {
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
}

export interface EnhancedMessageHistoryItem extends MessageHistoryItem {
  messageId: string;
  chatId: string;
  candidateName?: string;
  managerName?: string;
  orgId?: string;
  botId?: string;
}
