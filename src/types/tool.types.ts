import type { JobListQueryRecord } from '@memory/short-term/short-term.types';
import { Tool, ToolSet } from 'ai';
import { StageGoalConfig, Threshold } from '@biz/strategy/types/strategy.types';
import type { CandidatePrefillHints } from '@resolution/candidate/types';
import type {
  EntityExtractionResult,
  InvitedGroupRecord,
} from '@memory/short-term/short-term.types';
import type { RecommendedJobSummary } from '@resolution/job/types';
import type { UserProfile } from '@memory/long-term/long-term.types';
import type { MessageType } from '@enums/message-callback.enum';
import type { LaborFormIntentDecision } from '@resolution/labor-form';
import type { SessionBrandState } from '@resolution/brand/brand-resolution.types';
import type { GeocodeLocationAnchor, ToolBookingWorkOrderRef, TurnLedger } from './turn.types';
import type { RecentPostInterviewEntry } from '@tools/booking/booking-snapshot.types';
export type { ToolBookingWorkOrderRef } from './turn.types';
import type { CorpusBlock } from './corpus.types';
import type { ToolActionContract } from './tool-action.contract';
import type { ToolSource } from '@shared-types/tool-action.contract';
import type { WecomApiType } from '@shared-types/wecom-api.types';

export type AiTool = Tool;
export type AiToolSet = ToolSet;

export interface ToolSessionContext {
  userId: string;
  corpId: string;
  sessionId: string;
  chatId?: string;
  token?: string;
  imContactId?: string;
  imRoomId?: string;
  apiType?: WecomApiType;
  botUserId?: string;
  botImId?: string;
  groupId?: string;
  turnId?: string;
  logicalTurnId?: string;
  inputOccurredAt?: string;
  contactName?: string;
}

export interface ToolArchiveContext {
  profile?: UserProfile | null;
  sessionFacts?: EntityExtractionResult | null;
  /** 从高置信会话事实读取；供门店简名跨城消歧。 */
  confirmedCity?: string | null;
  /** medium/system 值的只读确认视图；不得当作已确权事实消费。 */
  candidatePrefillHints?: CandidatePrefillHints;
  sessionBrandState?: SessionBrandState | null;
  currentStage?: string | null;
  availableStages?: string[];
  stageGoals?: Record<string, StageGoalConfig>;
  recalledJobIds?: number[];
  isRecalledJobId?: (jobId: number) => boolean;
  lastJobListQuery?: JobListQueryRecord | null;
  /** 兼容只有岗位号的旧预约来源；有号工单的岗位由有效工单视图派生。 */
  activeBookingJobIds?: number[];
  /** 与 [当前预约信息] 同门可见的工单引用（含来源）；带外工单只在这里可见，不进 active_booking。 */
  bookingWorkOrders?: ToolBookingWorkOrderRef[];
  /** 本人近期面后只读工单，供入职对接卡片核对，不并入在途工单。 */
  recentPostInterviewEntries?: readonly RecentPostInterviewEntry[];
  /** 最近候选池与已展示岗位；定位发送前核对候选人本轮点名的品牌/门店。 */
  candidatePool?: readonly RecommendedJobSummary[];
  recentBrandPool?: string[];
  bookingCandidateFacts?: EntityExtractionResult['interview_info'] | null;
  /** 已成功拉群事实；用于阻止重复拉群及 Agent 主动续推，候选人明确点名详情时不作永久封口。 */
  invitedGroups?: InvitedGroupRecord[];
  /**
   * 候选人当前已在的兼职群城市（与 prompt [候选人当前所在兼职群] 同源的实时核验结果，非记忆；
   * 核验失败/未核验为空数组）。城市出处门把它当作候选人所在城市的一档证据。
   */
  realtimeGroupCities?: string[];
}

export interface ToolTurnInputContext {
  messages: unknown[];
  /**
   * 候选人当前消息块之前最近一条经理侧消息是否为真人手动发送（见
   * conversation-normalizer.resolveHumanTakeoverActive）。skip_reply(scene=human_takeover)
   * 的确定性准入条件；缺省视为 false。
   */
  humanTakeoverActive?: boolean;
  /** 本批纯文本到达后，上一个主聊回合已有真实回复入库。 */
  deliveredReplyCount?: number;
  /** 事实相关消费方优先用此结构化旁路；messages 仅保留给对话语义判定与模型 transport。 */
  corpusBlocks?: CorpusBlock[];
  currentUserMessage?: string;
  currentLaborFormIntent?: LaborFormIntentDecision;
  /** 本轮整批消息，含文字。只用视觉消息 ID 无法排除混合输入。 */
  currentInputIds?: readonly string[];
  imageMessageIds?: string[];
  imageUrls?: string[];
  visualMessageTypes?: Record<string, MessageType.IMAGE | MessageType.EMOTION>;
  contactBrandAliases?: string[];
  geocodeLocationAnchor?: GeocodeLocationAnchor;
}

export interface ToolRuntimeContext {
  /** 本轮兼职群资源快照。空集合表示确实无可用群，undefined 表示未核实。 */
  availableGroupCities?: ReadonlySet<string>;
  hasNewerUserInput?: () => Promise<boolean>;
  strategySource?: 'released' | 'testing';
  thresholds?: Threshold[];
}

/** 工具输入工作包：档案、原始输入、回合账本和运行探针分组显式。 */
export interface ToolBuildContext {
  session: ToolSessionContext;
  archive: ToolArchiveContext;
  turnInput: ToolTurnInputContext;
  ledger: TurnLedger;
  runtime: ToolRuntimeContext;
}

/** 工具构建函数。 */
export type ToolBuilder = (context: ToolBuildContext) => AiTool;

/** 工具定义。 */
export interface ToolDefinition {
  name: string;
  description: string;
  contract: ToolActionContract;
  create: ToolBuilder;
}

/** 创建工具定义。 */
export function createToolDefinition(def: ToolDefinition): ToolDefinition {
  return def;
}

/** 运行时工具注册记录。 */
export interface ToolRegistration {
  name: string;
  contract: ToolActionContract;
  source: ToolSource;
  /** MCP 工具：预构建的 tool */
  tool?: AiTool;
  /** MCP 服务器名称 */
  mcpServer?: string;
}
