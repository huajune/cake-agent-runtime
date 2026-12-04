import type { TurnJobsSnapshot, TurnLedger } from '@shared-types/turn.types';
import { toErrorMessage } from '@infra/utils/error.util';
import { Injectable, Logger } from '@nestjs/common';
import { AlertLevel } from '@enums/alert.enum';
import type { AgentMemorySnapshot, AgentToolCall } from '@agent/generator/generator.types';
import type { ActiveBookingEntry } from '@memory/long-term/long-term.types';
import type { RecommendedJobSummary } from '@resolution/job/types';
import { AlertNotifierService } from '@notification/services/alert-notifier.service';
import type {
  HardRuleOverrideMode,
  HardRuleOverrides,
} from '@biz/hosting-config/types/hosting-config.types';
import {
  GUARDRAIL_ACTION,
  GUARDRAIL_PRIORITY,
  GUARDRAIL_DATA_SENSITIVITY,
} from '@shared-types/guardrail.contract';
import { SemanticOutputGuardService } from '../semantic-output-guard.service';
import { detectSemanticOutputFindings } from './semantic-output.rule';
import type { TypesafeErrorKind } from '@infra/typesafe/typesafe.types';
import { detectInterviewSlotAvailabilityMismatch } from './interview-slot-availability.rule';
import { detectProactiveInsurancePolicyMention } from './insurance-policy-claims.rule';
import { detectUnwrappedMetaNarration } from './unwrapped-meta-narration.rule';
import {
  detectStudentAcceptanceContradiction,
  type StudentAcceptanceEvidence,
} from './student-acceptance.rule';
import { detectUnsupportedStoreStatusSpeculation } from './store-status-speculation.rule';
import { deriveRulePolicy, type RuleContradiction } from '../output-rule.types';
import { isOutputRuleId, type OutputRuleId } from '../output-rule-catalog';

export type { GuardrailRuleAction } from '../output-rule.types';
export {
  OUTPUT_RULE_CATALOG,
  OUTPUT_RULE_IDS,
  type OutputRuleCatalogMetadata,
} from '../output-rule-catalog';

export interface HardRuleOverrideHit {
  ruleId: OutputRuleId;
  mode: HardRuleOverrideMode;
}

export interface RuleCheckInput {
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

interface RuleCheckResult {
  hit: boolean;
  contradictions: RuleContradiction[];
  /** 仅 override 真正作用到命中时返回；off 命中即使被丢弃也保留此审计信号。 */
  overrideHits?: HardRuleOverrideHit[];
  semanticUnavailable?: TypesafeErrorKind;
}

/**
 * 出站规则执行器。汇总本地对账和 Jev 语义判断，统一应用目录处置和托管覆盖。
 * 命中结果交由 OutputGuardrailService 聚合，再由 runner 决定静默、重写或同参重生成；
 * 既有运行时 override 仍可把规则临时降为 observe 或关闭。catalog 还登记少量 observe 哨兵：只记录不拦截，
 * 供 badcase 发现与升档判例累计。
 *
 * 规则维护：检测器按领域拆在 `output/rules/*.rule.ts`，本 service 只负责调度和告警。
 */
@Injectable()
export class HardRulesService {
  private readonly logger = new Logger(HardRulesService.name);

  /** 同一脏 ruleId 每进程只告警一次，避免运行时配置在热路径持续刷屏。 */
  private readonly warnedUnknownOverrideRuleIds = new Set<string>();

  constructor(
    private readonly alertNotifier: AlertNotifierService,
    private readonly semanticGuard: SemanticOutputGuardService,
  ) {}

  /**
   * 检查待发正文的语义、格式与本轮工具事实。
   *
   * - observe：观察规则或 runtime override，内容仍可发送并保留审计结果
   * - repair：当前草稿不可发送，由 Runner 选择机械清理或无工具修复
   * - replan：当前草稿不可发送，按同参数重进 Generator；独立策略保留 fail-open 约束
   *
   * @returns 命中的规则与是否需要出站短路；调用方可记 anomaly_flag
   */
  async check(params: RuleCheckInput): Promise<RuleCheckResult> {
    const text = params.replyText?.trim();
    if (!text) return this.resolve(params, []);
    const toolCalls = params.toolCalls ?? [];
    const local = [
      detectUnwrappedMetaNarration(text),
      detectUnsupportedStoreStatusSpeculation(text, toolCalls),
      detectInterviewSlotAvailabilityMismatch(text, toolCalls),
      detectStudentAcceptanceContradiction(text, toolCalls, params.studentAcceptance),
      detectProactiveInsurancePolicyMention(
        text,
        params.userMessage,
        params.recentUserTexts,
        toolCalls,
      ),
    ].filter((rule): rule is RuleContradiction => rule !== null);
    const semantic = await this.semanticGuard.assess(params);
    const result = this.resolve(params, [
      ...local,
      ...detectSemanticOutputFindings(semantic.scores, toolCalls),
    ]);
    return semantic.status === 'unavailable'
      ? { ...result, semanticUnavailable: semantic.errorKind }
      : result;
  }

  private resolve(params: RuleCheckInput, contradictions: RuleContradiction[]): RuleCheckResult {
    const { effectiveContradictions, overrideHits } = this.applyHardRuleOverrides(
      contradictions,
      params.hardRuleOverrides,
    );
    if (effectiveContradictions.length === 0) {
      return overrideHits.length > 0
        ? { hit: false, contradictions: [], overrideHits }
        : { hit: false, contradictions: [] };
    }

    const hasNonSendable = effectiveContradictions.some((c) => c.currentReplySendable === false);
    const hasRepair = effectiveContradictions.some((c) => c.action === GUARDRAIL_ACTION.REPAIR);
    const preview = effectiveContradictions.some(
      (rule) => rule.dataSensitivity === GUARDRAIL_DATA_SENSITIVITY.HIGH,
    )
      ? '[已脱敏]'
      : params.replyText.slice(0, 80);
    const actionLabel = hasNonSendable ? 'veto_current_reply' : hasRepair ? 'repair' : 'warn';

    this.logger.warn(
      `[ReplyFactGuard] 命中事实矛盾: chatId=${params.chatId ?? '-'}, userId=${params.userId ?? '-'}, action=${
        actionLabel
      }, rules=${effectiveContradictions
        .map((c) => c.ruleId)
        .join(',')}, replyPreview="${preview}"${params.silent ? ' [silent]' : ''}`,
    );

    // silent（advisory 调试流量）：只返回裁决，runner 不写生产守卫日志。
    if (params.silent) {
      return overrideHits.length > 0
        ? { hit: true, contradictions: effectiveContradictions, overrideHits }
        : { hit: true, contradictions: effectiveContradictions };
    }

    const p0Contradictions = effectiveContradictions.filter(
      (contradiction) =>
        contradiction.severity === GUARDRAIL_PRIORITY.P0 &&
        contradiction.currentReplySendable === false,
    );
    if (p0Contradictions.length > 0) {
      void this.alertNotifier
        .sendAlert({
          code: 'output_guardrail_p0_intercepted',
          severity: AlertLevel.ERROR,
          summary: '出站守卫拦截 P0 回复事故',
          source: {
            subsystem: 'agent',
            component: 'output-guardrail',
            action: 'intercept_p0_reply',
          },
          scope: {
            messageId: params.traceId,
            chatId: params.chatId,
            userId: params.userId,
            contactName: params.contactName,
          },
          impact: {
            userVisible: false,
            requiresHumanIntervention: false,
          },
          diagnostics: {
            category: 'p0_guardrail_interception',
            payload: {
              ruleIds: p0Contradictions.map((contradiction) => contradiction.ruleId),
              currentReplySendable: false,
            },
          },
          dedupe: {
            key: `output_guardrail_p0_intercepted:${p0Contradictions
              .map((contradiction) => contradiction.ruleId)
              .sort()
              .join(',')}`,
          },
        })
        .catch((error: unknown) => {
          this.logger.warn(`[ReplyFactGuard] P0 告警发送失败: ${toErrorMessage(error)}`);
        });
    }

    // 所有 rule 命中与修复过程由 runner 统一归档到 guardrail_review_records。
    // 机器判例不自动创建 BadCase；BadCase 只接收人工确认需要修复的问题。
    return overrideHits.length > 0
      ? { hit: true, contradictions: effectiveContradictions, overrideHits }
      : { hit: true, contradictions: effectiveContradictions };
  }

  /**
   * 所有规则完成评估后统一收权。未知 ruleId 不参与匹配并告警；已判出的 off 命中从裁决里丢弃，
   * observe 命中重新派生 sendable policy。overrideHits 独立返回，确保 off 仍可归档取证。
   */
  private applyHardRuleOverrides(
    contradictions: RuleContradiction[],
    configuredOverrides: HardRuleOverrides | undefined,
  ): { effectiveContradictions: RuleContradiction[]; overrideHits: HardRuleOverrideHit[] } {
    if (!configuredOverrides || Object.keys(configuredOverrides).length === 0) {
      return { effectiveContradictions: contradictions, overrideHits: [] };
    }

    const overrides: HardRuleOverrides = {};
    for (const [ruleId, mode] of Object.entries(configuredOverrides)) {
      if (!isOutputRuleId(ruleId)) {
        if (!this.warnedUnknownOverrideRuleIds.has(ruleId)) {
          this.warnedUnknownOverrideRuleIds.add(ruleId);
          this.logger.warn(`[ReplyFactGuard] 忽略未知 hardRuleOverrides ruleId: ${ruleId}`);
        }
        continue;
      }
      if (mode === 'off' || mode === 'observe') overrides[ruleId] = mode;
    }

    const overrideHitsByKey = new Map<string, HardRuleOverrideHit>();
    const effectiveContradictions = contradictions.flatMap((contradiction) => {
      const mode = overrides[contradiction.ruleId];
      if (!mode) return [contradiction];

      const hit = { ruleId: contradiction.ruleId, mode };
      overrideHitsByKey.set(`${mode}:${contradiction.ruleId}`, hit);
      if (mode === 'off') return [];

      return [
        {
          ...contradiction,
          action: GUARDRAIL_ACTION.OBSERVE,
          ...deriveRulePolicy(GUARDRAIL_ACTION.OBSERVE),
          allowFailOpen: true,
        },
      ];
    });

    return {
      effectiveContradictions,
      overrideHits: Array.from(overrideHitsByKey.values()),
    };
  }
}
