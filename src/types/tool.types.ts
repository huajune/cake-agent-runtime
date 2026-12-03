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
import type { SessionBrandRef, SessionBrandState } from '@resolution/brand/brand-resolution.types';
import type { GeocodeLocationAnchor, TurnLedger } from './turn.types';
import type { CorpusBlock } from './corpus.types';
import type { FinalizedVisualFactSheet } from '@resolution/signal/visual';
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

export interface ToolBookingWorkOrderRef {
  workOrderId: number;
  jobId: number | null;
  /**
   * active_booking：蛋糕自建（AI 建单或指针路径）；out_of_band：供应商后台建单（signupSource=SUPPLIER）
   * 或旧带外查询路径。工具只据此决定措辞，归属判定看 ownedByCandidate。
   */
  source: 'active_booking' | 'out_of_band';
  /** 海绵 signupSource；快照路径必有，指针路径为 undefined。 */
  signupSource?: 'AI' | 'SUPPLIER' | null;
  /**
   * 本人校验：海绵登记姓名与会话/档案姓名一致。true 视同自有工单（取消/改约放行、排提醒）；
   * false 只渲染；undefined 表示该引用来自指针路径（归属由 active_booking 保证）。
   */
  ownedByCandidate?: boolean;
  brandName?: string | null;
  jobName?: string | null;
  /** 海绵 `yyyy-MM-dd HH:mm`；等通知单为 null。 */
  interviewTime?: string | null;
  signUpTime?: string | null;
  /**
   * 门店所在城市（岗位详情 storeInfo.storeCityName）；只在本轮加载了预约地址详情时有值。
   * 城市出处门（invite/geocode）据此把在途预约门店城市当作候选人所在城市的一档证据。
   */
  storeCity?: string | null;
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
  activeBookingJobIds?: number[];
  /** 与 [当前预约信息] 同门可见的工单引用（含来源）；带外工单只在这里可见，不进 active_booking。 */
  bookingWorkOrders?: ToolBookingWorkOrderRef[];
  currentFocusJob?: RecommendedJobSummary | null;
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
  /** 本轮兼职群资源快照。空集合表示确实无可用群，undefined 表示未核实。 */
  availableGroupCities?: ReadonlySet<string>;
  /**
   * 候选人当前消息块之前最近一条经理侧消息是否为真人手动发送（见
   * conversation-normalizer.resolveHumanTakeoverActive）。skip_reply(scene=human_takeover)
   * 的确定性准入条件；缺省视为 false。
   */
  humanTakeoverActive?: boolean;
  /** 事实相关消费方优先用此结构化旁路；messages 仅保留给对话语义判定与模型 transport。 */
  corpusBlocks?: CorpusBlock[];
  currentUserMessage?: string;
  /** 本轮候选人本人唯一、无歧义且逐字命中目录的正向品牌。 */
  currentCandidateBrand?: SessionBrandRef | string;
  currentLaborFormIntent?: LaborFormIntentDecision;
  imageMessageIds?: string[];
  imageUrls?: string[];
  visualMessageTypes?: Record<string, MessageType.IMAGE | MessageType.EMOTION>;
  contactBrandAliases?: string[];
  geocodeLocationAnchor?: GeocodeLocationAnchor;
  /**
   * 剥时间后缀内容 → 视觉事实 sheet（visual-fact-structuring 消费侧读路径）。
   * 出处公证按 sheet kind 认候选人自陈材料（简历/证件），缺此映射则回落文本兜底、
   * 证件类自陈原话会被排除出出处池。prep 每轮装配一次，工具只读。
   */
  visualSheetsByContent?: ReadonlyMap<string, FinalizedVisualFactSheet>;
}

export interface ToolRuntimeContext {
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
