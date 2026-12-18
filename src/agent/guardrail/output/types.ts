import type {
  GuardViolation,
  GuardrailRepairMode,
  GuardrailRiskLevel,
  OutputDecision,
  OutputSemanticFallbackTrace,
  OutputSemanticReview,
} from '@shared-types/guardrail.contract';
import type { AgentToolCall, AgentMemorySnapshot } from '@agent/generator/generator.types';
import type { ActiveBookingEntry } from '@memory/long-term/long-term.types';
import type { RecommendedJobSummary } from '@resolution/job/types';
import type { TurnJobsSnapshot, TurnLedger } from '@shared-types/turn.types';
import type {
  HardRuleOverrideMode,
  HardRuleOverrides,
} from '@biz/hosting-config/types/hosting-config.types';
import type { TypesafeErrorKind } from '@infra/typesafe/typesafe.types';
import type { StudentAcceptanceEvidence } from './topics/jobs/student-acceptance.local';
import type { OutputRuleId } from './output-rule-catalog';
import type {
  GuardrailAction,
  GUARDRAIL_ACTION,
  GuardrailDataSensitivity,
  GuardrailFeedbackPolicy,
  GuardrailPriority,
} from '@shared-types/guardrail.contract';

export const OUTPUT_SEMANTIC_UNAVAILABLE = 'output_semantic_unavailable';

/**
 * 由草稿处理动作派生 currentReplySendable / repairMode。
 * allowFailOpen 由目录独立声明，不随 repair 动作放松。
 */
export function deriveRulePolicy(action: GuardrailRuleAction): {
  currentReplySendable: boolean;
  repairMode: GuardrailRepairMode;
} {
  switch (action) {
    case 'observe':
      return { currentReplySendable: true, repairMode: 'rewrite' };
    case 'repair':
      return { currentReplySendable: false, repairMode: 'rewrite' };
    case 'replan':
      return { currentReplySendable: false, repairMode: 'replan' };
  }
}

/**
 * 出站规则命中后的处理语义（`GuardrailAction` 的输出层子集）。
 *
 * 处理优先级：observe < repair < replan；风险等级和 fail-open 资格独立于处理方式。
 * - observe：发现软性问题，内容仍可发，只记录告警（发牌制缺省档，评估文档 §2.2）；
 * - repair：当前草稿不可发，由 Runner 选择机械清理或无工具改写；
 * - replan：内容不可发，且问题不在文案而在"该发生的查询没发生"（零工具轮编造岗位事实）；
 *   文本层修不出没发生过的查询，runner 用相同参数重进一次 generator；
 *
 * replan 档不带 repairToolNames：2026-07 的旧实现是"带守卫反馈 + 只读工具白名单"的重写器，改目标
 * 函数又裁工具，07-27 删除；现行实现只是同参重掷，规则不得再声明工具白名单。
 *
 * `currentReplySendable`、`repairMode` 由 action 派生，
 * `allowFailOpen` 独立描述未消除该违规时是否允许有条件放行。
 */
export type GuardrailRuleAction = Extract<
  GuardrailAction,
  typeof GUARDRAIL_ACTION.OBSERVE | typeof GUARDRAIL_ACTION.REPAIR | typeof GUARDRAIL_ACTION.REPLAN
>;

export interface OutputRulePolicy {
  allowFailOpen: boolean;
  severity: GuardrailPriority;
  dataSensitivity: GuardrailDataSensitivity;
  feedbackPolicy: GuardrailFeedbackPolicy;
  feedbackToGenerator: string;
  /** 当前恒为空；字段仅用于兼容历史档案与 §2.4 的未来扩展。 */
  repairToolNames?: readonly string[];
}

/**
 * 单条规则命中结果。
 *
 * label 面向研发/运营告警，应该写清楚“为什么命中”和“应改成什么口径”；
 * action 面向草稿处理；最终投递、静默或人工介入由 Runner 决定。
 */
export interface RuleContradiction<Id extends string = OutputRuleId> {
  ruleId: Id;
  label: string;
  action: GuardrailRuleAction;
  severity?: GuardrailPriority;
  dataSensitivity?: GuardrailDataSensitivity;
  allowFailOpen?: boolean;
  currentReplySendable?: boolean;
  feedbackPolicy?: GuardrailFeedbackPolicy;
  repairMode?: GuardrailRepairMode;
  feedbackToGenerator?: string;
  repairToolNames?: readonly string[];
}

export interface OutputRuleOverrideHit {
  ruleId: OutputRuleId;
  mode: HardRuleOverrideMode;
}

export interface OutputGuardContext {
  replyText: string;
  toolCalls: AgentToolCall[] | undefined;
  chatId?: string;
  /** 只有成功读到会话窗口（包括空窗口）才足以判定岗位数字缺少出处。 */
  historyAvailable?: boolean;
  userId?: string;
  traceId?: string;
  contactName?: string;
  botImId?: string;
  botUserName?: string;
  /** 本轮候选人输入，用于写 badcase 时构建对话上下文 */
  userMessage?: string;
  /** 最近几条候选人消息（时间序，含本轮），供跨轮豁免（如上轮问社保、本轮作答）。 */
  recentUserTexts?: string[];
  /** 最近会话消息（保留 role 与顺序），供身份二选一问答等上下文证据识别。 */
  recentMessages?: unknown[];
  /** 本轮入口记忆事实，用于跨轮身份红线对账。 */
  memorySnapshot?: AgentMemorySnapshot;
  /** 会话内 Agent 自己的历史回复（不含本轮、不含真人招聘经理消息），供“无来源岗位事实”对账。 */
  priorAssistantTexts?: readonly string[];
  /**
   * 会话内真人招聘经理手动发出的消息。只为距离/时段作证，不为 Agent 报出的薪资作证。
   */
  humanRecruiterTexts?: readonly string[];
  /** 工具产生的会话岗位事实，薪资、距离与班次保留各自所属岗位。 */
  sessionJobs?: readonly RecommendedJobSummary[];
  previousJobQuery?: TurnJobsSnapshot['lastQuery'] | null;
  lookupBrandName?: TurnLedger['lookupBrandName'];
  /** 本轮查岗/预检确认过的岗位（TurnLedger fetchedJobs + attestedFocusJob）；undefined=未知。 */
  turnJobs?: readonly RecommendedJobSummary[];
  /**
   * 候选人名下在途工单（长期记忆 active_booking）。undefined=未知（只落 observe），
   * []=确证没有任何工单——完成时态的“已帮你约好”此时是假回执，升 repair；有工单但都不是
   * 本轮焦点岗位时同样升 repair。
   */
  activeBookings?: readonly ActiveBookingEntry[];
  pendingAdditionalCandidateJobId?: number;
  submittedAdditionalCandidateBooking?: { jobId: number; workOrderId?: number };
  /**
   * 候选人学生身份（会话事实 + 本轮线索高置信合并）与已展示/焦点岗位的结构化社会身份档位，
   * 供零工具轮“这家接受学生”断言对账。读不到会话记忆时缺省，哨兵不运行。
   */
  studentAcceptance?: StudentAcceptanceEvidence;
  /** 静默模式（advisory）：只返回裁决，由调用方避免写生产守卫日志。 */
  silent?: boolean;
  /** 兼容既有托管配置的运行时降档；只允许 off/observe。 */
  hardRuleOverrides?: HardRuleOverrides;
}

export interface OutputFindings {
  hit: boolean;
  contradictions: RuleContradiction[];
  /** 仅 override 真正作用到命中时返回；off 命中即使被丢弃也保留此审计信号。 */
  overrideHits?: OutputRuleOverrideHit[];
  semanticUnavailable?: TypesafeErrorKind;
  semanticFallback?: OutputSemanticFallbackTrace;
  semanticReview?: OutputSemanticReview;
  protocolLeak?: true;
  reasoningOnly?: true;
}

export interface OutputGuardInput {
  reply: string;
  toolCalls: AgentToolCall[];
  turnLedger?: TurnLedger;
  memorySnapshot?: AgentMemorySnapshot;
  redLines?: string[];
  userMessage?: string;
  chatId?: string;
  /** 与生成和修复共享的企微入站批次上界。 */
  shortTermEndTimeInclusive?: number;
  currentInputIds?: readonly string[];
  userId?: string;
  /** 与 userId 一起定位长期记忆（在途工单对账）；缺省时不查。 */
  corpId?: string;
  /** 与 corpId/userId 一起定位会话记忆（岗位摘要出处对账）；缺省时不读。 */
  sessionId?: string;
  traceId?: string;
  contactName?: string;
  botImId?: string;
  botUserName?: string;
  silent?: boolean;
}

export interface OutputGuardDecision {
  decision: OutputDecision;
  riskLevel: GuardrailRiskLevel;
  violations: GuardViolation[];
  ruleIds: string[];
  blockedRuleIds: string[];
  repairMode: GuardrailRepairMode;
  repairToolNames?: string[];
  feedbackToGenerator?: string;
  reasonCode?: string;
  overrideMarkers?: string[];
  deterministicReply?: string;
  semanticFallback?: OutputSemanticFallbackTrace;
  semanticReview?: OutputSemanticReview;
  protocolLeak?: true;
  /** Jev 判整条草稿只有内部独白，供 Runner 处置无可用正文的首版。 */
  reasoningOnly?: true;
}
