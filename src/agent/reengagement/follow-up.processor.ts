import { parseShanghaiTimestamp } from '@infra/utils/date.util';
import { StrideSenders } from '@biz/hosting-config/services/stride-senders.service';
import { StrideAddresses } from '@channels/gateway/contracts/channel-capabilities';
import { BusinessTenantResolver, runForTenant } from '@infra/supabase/business-tenant';
import {
  captureReplyGeneration,
  takeModelInvocations,
  withProcessingTurn,
  type ModelInvocation,
} from '@observability/context/model-invocations';
import { isHumanHandledHistoryReason } from '@enums/message-filter.enum';
import { CandidateProgressService } from '@biz/candidate-progress/services/candidate-progress.service';
import { ActionPermitService } from '@biz/action-permit/services/action-permit.service';
import { toErrorMessage } from '@infra/utils/error.util';
import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { Job, Queue } from 'bull';
import { SystemConfigService } from '@biz/hosting-config/services/system-config.service';
import { ConfigService } from '@nestjs/config';
import {
  ReengagementTrackingService,
  type ReengagementTouchIdentity,
} from '@biz/monitoring/services/tracking/reengagement-tracking.service';
import type { ReengagementStopContext } from '@biz/monitoring/entities/reengagement-touch.entity';
import { redactCandidatePhones } from '@resolution/candidate/phone';
import { MessageTrackingService } from '@biz/monitoring/services/tracking/message-tracking.service';
import type {
  LatestCandidateMessage,
  MessageProcessingRecordInput,
} from '@biz/message/types/message.types';
import { ChatSessionService } from '@biz/message/services/chat-session.service';
import { MessageProcessingService } from '@biz/message/services/message-processing.service';
import {
  GroupInviteService,
  type GroupInviteResult,
} from '@biz/group-task/services/group-invite.service';
import { HandoffRecorderService } from '@biz/handoff-events/handoff-recorder.service';
import { GeneralHandoffNotifierService } from '@notification/services/general-handoff-notifier.service';
import { SessionStateService } from '@memory/short-term/session-state.service';
import { unwrapSessionFactValue } from '@memory/short-term/short-term.types';
import { LongTermService } from '@memory/long-term/long-term.service';
import { SpongeService } from '@sponge/sponge.service';
import { isLegacyPostBookingActive } from '@biz/candidate-progress/policies/legacy-progress.policies';
import type { ReengagementSessionState } from '@memory/recall.types';
import { MessageDeliveryService } from '@channels/gateway/delivery/delivery.service';
import {
  DeliveryFailureError,
  type DeliveryContext,
  type DeliveryResult,
} from '@channels/gateway/contracts';
import type { TurnOutcome } from '../runner/agent-runner.types';
import {
  FollowUpSchedulerService,
  REENGAGEMENT_JOB_NAME,
  REENGAGEMENT_QUEUE,
  type FollowUpJob,
} from './follow-up-scheduler.service';
import {
  bookingFollowUpAnchorId,
  computeFireAt,
  FOLLOW_UP_SCENARIOS,
  getScenario,
  resolveRolloutEnabled,
  resolveVariantConfigKey,
  shouldStop,
} from './scenario-registry';
import { TouchLedgerService } from './touch-ledger.service';
import { ReengagementHostingRecoveryService } from './hosting-recovery.service';
import { ReengagementAgent } from './reengagement.agent';
import type { ChatInterviewTimeMismatch, ReengagementAgentExecution } from './reengagement.agent';
import {
  resolveReengagementBookingContext,
  type ReengagementBookingContext,
} from './booking-context';
import { CallerKind } from '@enums/agent.enum';
import { RequestContextService } from '@observability/context/request-context.service';
import { formatShanghaiTime, shanghaiDayNumber } from './reengagement-datetime.util';

import { TOUCH_RESERVE_RESULT, TOUCH_SLOT_STATE } from './touch-ledger.types';
import { OPS_EVENT_WRITE_RESULT } from '@biz/ops-events/types/ops-events.types';
import { ACTION_DENIAL_REASON, PERMITTED_ACTION } from '@shared-types/action-permit.types';
import { PROGRESS_READ_MODE, PROGRESS_TRUTH } from '@shared-types/candidate-progress.types';
import { WECOM_API_TYPE, WECOM_SEND_FAILURE_REASON } from '@shared-types/wecom-api.types';

export const REENGAGEMENT_DELIVERY_PORT = Symbol('REENGAGEMENT_DELIVERY_PORT');

export interface ReengagementDeliveryPort<TOutcome = unknown, TResult = unknown> {
  deliver(
    outcome: TOutcome,
    options?: { idempotencyKey?: string; context?: unknown },
  ): Promise<TResult>;
}

@Injectable()
export class ReengagementDeliveryService
  implements ReengagementDeliveryPort<TurnOutcome, DeliveryResult>
{
  constructor(
    private readonly delivery: MessageDeliveryService,
    private readonly actionPermit: ActionPermitService,
  ) {}

  async deliver(
    outcome: TurnOutcome,
    options?: { idempotencyKey?: string; context?: DeliveryContext },
  ): Promise<DeliveryResult> {
    const text = outcome.reply?.text?.trim();
    if (outcome.kind !== 'reply' || !text) {
      throw new Error(`reengagement_delivery_non_reply:${outcome.kind}`);
    }
    const context = options?.context;
    if (!context?.token || !context.imBotId || !context.imContactId) {
      throw new Error('reengagement_delivery_missing_context');
    }

    const permit = await this.actionPermit.evaluate({
      chatId: context.chatId,
      action: PERMITTED_ACTION.PROACTIVE,
      botImId: context.imBotId,
      candidateIds: [context.imContactId],
    });
    if (!permit.allowed) {
      return {
        success: true,
        segmentCount: 0,
        failedSegments: 0,
        deliveredSegments: 0,
        totalTime: 0,
        skipped: true,
        skipReason: permit.reason,
      };
    }

    return this.delivery.deliverReply(
      { content: text, reasoning: outcome.reasoning },
      { ...context, action: PERMITTED_ACTION.PROACTIVE },
      false,
    );
  }
}

const BOOKING_SCHEDULE_TOLERANCE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

type ProactiveTurnExecution = ReengagementAgentExecution & { modelInvocations?: ModelInvocation[] };

interface ProactiveDeliveryResult {
  success: boolean;
  segmentCount: number;
  failedSegments: number;
  deliveredSegments?: number;
  totalTime: number;
  error?: string;
  skipped?: boolean;
  skipReason?: string;
}

/**
 * 复聊 TaskProcessor：到点 → 代码校验停止条件 → 复聊 agent 生成 → 投递。
 *
 * 开关走 Dashboard 运行时配置（DB 动态读，即时生效）：`reengagementEnabled` 是急刹车——
 * 关闭后在途 job 到点直接丢弃；`reengagementShadow` 走完 shouldStop + agent.compose
 * 但**不 deliver**，只记"本应发 X / 命中场景 Y / 停止原因 Z"。
 * 复聊 agent 当前不开放工具，shadow 再叠加"不投递"。
 */
@Injectable()
export class FollowUpProcessor implements OnModuleInit {
  private readonly logger = new Logger(FollowUpProcessor.name);

  constructor(
    @InjectQueue(REENGAGEMENT_QUEUE) private readonly queue: Queue<FollowUpJob>,
    private readonly session: SessionStateService,
    private readonly reengagementAgent: ReengagementAgent,
    private readonly touchLedger: TouchLedgerService,
    private readonly systemConfig: SystemConfigService,
    private readonly tracking: ReengagementTrackingService,
    private readonly messageTracking: MessageTrackingService,
    private readonly chatSession: ChatSessionService,
    private readonly messageProcessing: MessageProcessingService,
    private readonly sponge: SpongeService,
    private readonly longTerm: LongTermService,
    private readonly scheduler: FollowUpSchedulerService,
    private readonly groupInvite: GroupInviteService,
    private readonly handoffRecorder: HandoffRecorderService,
    private readonly handoffNotifier: GeneralHandoffNotifierService,
    private readonly configService: ConfigService,
    private readonly actionPermit: ActionPermitService,
    private readonly candidateProgress: CandidateProgressService,
    private readonly hostingRecovery: ReengagementHostingRecoveryService,
    private readonly tenants: BusinessTenantResolver,
    private readonly senders: StrideSenders,
    private readonly addresses: StrideAddresses,
    @Optional()
    @Inject(REENGAGEMENT_DELIVERY_PORT)
    private readonly delivery?: ReengagementDeliveryPort<TurnOutcome>,
    @Optional()
    private readonly requestContext?: RequestContextService,
  ) {}

  onModuleInit(): void {
    this.queue.process(REENGAGEMENT_JOB_NAME, 2, (job: Job<FollowUpJob>) => this.process(job));
    this.logger.log(
      `[reengagement] processor 已注册（delivery=${this.delivery ? 'bound' : 'none'}，enabled/shadow 由运行时配置动态控制）`,
    );
  }

  async process(job: Job<FollowUpJob>): Promise<void> {
    const { anchorAt } = job.data;
    if (!Number.isFinite(anchorAt) || anchorAt <= 0) return;
    const botId =
      job.data.strideScope?.imBotId ||
      job.data.channelIdentity?.botImId ||
      (await this.tenants.historicalBot(job.data.sessionRef.sessionId, anchorAt));
    if (!botId) return;
    const owner =
      job.data.strideScope?.tenantId ?? (await this.tenants.resolve([{ botId, at: anchorAt }]))[0];
    if (owner) await runForTenant(owner, () => this.processOwned(job, botId));
  }

  private async processOwned(job: Job<FollowUpJob>, botImId: string): Promise<void> {
    const { sessionRef, scenarioCode, anchorAt, anchorEventId } = job.data;
    const scenario = getScenario(scenarioCode);
    if (!scenario) {
      this.logger.warn(`[reengagement] 未知场景 ${scenarioCode}，跳过`);
      return;
    }
    const channelIdentity = {
      ...(await this.resolveJobChannelIdentity(job.data, botImId)),
      botImId,
    };
    const identity: ReengagementTouchIdentity = {
      sessionId: sessionRef.sessionId,
      userId: sessionRef.userId,
      corpId: sessionRef.corpId,
      scenarioCode,
      anchorEventId,
      anchorAt,
      ...channelIdentity,
    };

    // 0) 总开关急刹车：Dashboard 关闭后，在途 job 到点直接丢弃（不生成、不投递、不重排）
    const runtime = await this.systemConfig.getAgentReplyConfig();
    if (!runtime.reengagementEnabled) {
      this.logger.log(
        `[reengagement] 总开关关闭，丢弃到点任务 ${scenarioCode} sessionId=${sessionRef.sessionId}`,
      );
      this.tracking.trackDisabledAtFire(identity);
      return;
    }

    // 已发消息的本地收尾不再经过触达冷却/频控，也不依赖再次查到工单。
    // 复核 job 到点仍会按最新工单裁决；总开关关闭仍按上面的急刹车规则停止。
    if (
      scenarioCode === 'post_interview_onboarding' &&
      job.data.onboardingTouchAcceptedAt != null &&
      job.data.workOrderId != null
    ) {
      await this.touchLedger.markSent(
        ReengagementTrackingService.touchKey(identity),
        sessionRef.sessionId,
        job.data.onboardingTouchAcceptedAt,
      );
      this.tracking.trackSent(identity);
      await this.scheduleAcceptedOnboardingCheck(job.data);
      return;
    }

    const stillAllowed = async () => {
      if (await this.senders.resolve(botImId, job.data.strideScope)) return true;
      if (job.data.hostingRecovery)
        await this.touchLedger.cancelWaitingForHosting(
          ReengagementTrackingService.touchKey(identity),
          job.data.hostingRecovery.attempt,
        );
      this.tracking.trackStopped(identity, 'stride_sender_unavailable');
      return false;
    };
    if (!job.data.onboardingCheck && !job.data.interviewSlotCheck && !(await stillAllowed()))
      return;
    if (await this.hostingRecovery.continuePending(job, identity)) return;

    const now = Date.now();
    let bookingContext: ReengagementBookingContext | undefined;
    if (scenario.anchorEvent === 'interview.passed') {
      if (job.data.workOrderId == null) {
        this.tracking.trackStopped(identity, 'missing_authoritative_work_order_id');
        return;
      }
      bookingContext =
        (await resolveReengagementBookingContext(this.longTerm, this.sponge, {
          corpId: sessionRef.corpId,
          userId: sessionRef.userId,
          preferredWorkOrderId: job.data.workOrderId,
          botImId: channelIdentity?.botImId,
        })) ?? undefined;
      if (!bookingContext) {
        throw new Error(`reengagement_booking_context_unavailable:${job.data.workOrderId}`);
      }

      if (job.data.onboardingCheck) {
        await this.handleOnboardingCheck(job.data, identity, bookingContext);
        return;
      }

      const onboardingVerdict = await this.handleOnboardingAtFire(
        job.data,
        identity,
        bookingContext,
      );
      if (onboardingVerdict) {
        this.tracking.trackStopped(identity, onboardingVerdict);
        return;
      }
    }

    const loadedState = await this.session.getReengagementState(
      sessionRef.corpId,
      sessionRef.userId,
      sessionRef.sessionId,
    );
    if (scenario.anchorEvent === 'booking.succeeded') {
      if (job.data.workOrderId == null) {
        this.tracking.trackStopped(identity, 'missing_authoritative_work_order_id');
        return;
      }
      bookingContext =
        (await resolveReengagementBookingContext(this.longTerm, this.sponge, {
          corpId: sessionRef.corpId,
          userId: sessionRef.userId,
          preferredWorkOrderId: job.data.workOrderId,
          botImId: channelIdentity?.botImId,
        })) ?? undefined;

      // 等通知岗报名满 3 天复核：不走触达闸，只查工单并按需给运营发任务提醒。
      if (job.data.interviewSlotCheck) {
        if (!bookingContext) {
          throw new Error(`reengagement_booking_context_unavailable:${job.data.workOrderId}`);
        }
        await this.handleInterviewSlotCheck(job.data, identity, bookingContext);
        return;
      }

      // 面试排程解析任务只保存工单引用；拿到海绵实时工单后才创建正式 delayed job。
      // 查询失败抛错交给 Bull backoff 重试，绝不使用预约工具参数兜底。
      if (job.data.resolveBookingAtFire) {
        if (!bookingContext || !job.data.workOrderId) {
          throw new Error(
            `reengagement_booking_context_unavailable:${job.data.workOrderId ?? '-'}`,
          );
        }
        const invalidReason = this.checkBookingInvalidAtFire(bookingContext);
        if (invalidReason) {
          this.tracking.trackStopped(identity, invalidReason);
          return;
        }
        if (!bookingContext.interviewAt) {
          // 等通知岗：工单在途但没有面试时间。不再抛错重试后静默消失——走 scheduler 现成的
          // missing_interview_time 落库分支正常结束；面试时间由空变有值的重排交后续对账。
          // 报名满 3 天仍无面试时间由复核任务给运营发协调提醒（只从提醒场景排一次）。
          await this.scheduler.scheduleFollowUp({
            sessionRef,
            scenarioCode,
            anchorEventId,
            anchorAt,
            state: {
              ...loadedState,
              terminal: 'booked',
              interviewAt: undefined,
            } as ReengagementSessionState,
            workOrderId: bookingContext.workOrderId,
            channelIdentity,
          });
          if (scenarioCode === 'interview_reminder') {
            await this.scheduler.scheduleInterviewSlotCheck({
              sessionRef,
              workOrderId: bookingContext.workOrderId,
              signUpAt: parseShanghaiTimestamp(bookingContext.signUpTime) ?? now,
              channelIdentity,
            });
          }
          return;
        }
        const resolvedState = {
          ...loadedState,
          terminal: 'booked',
          interviewAt: bookingContext.interviewAt,
        } as ReengagementSessionState;
        await this.scheduler.scheduleFollowUp({
          sessionRef,
          scenarioCode,
          anchorEventId: bookingFollowUpAnchorId(
            bookingContext.workOrderId,
            bookingContext.interviewAt,
            scenarioCode,
            bookingContext.interviewType,
          ),
          anchorAt: now,
          state: resolvedState,
          workOrderId: bookingContext.workOrderId,
          expectedInterviewAt: bookingContext.interviewAt,
          interviewType: bookingContext.interviewType,
          channelIdentity,
        });
        if (scenarioCode === 'interview_reminder') {
          const d2AnchorEventId = bookingFollowUpAnchorId(
            bookingContext.workOrderId,
            bookingContext.interviewAt,
            scenarioCode,
            bookingContext.interviewType,
            'd2_confirm',
          );
          if (!this.isD2ConfirmEligible(bookingContext)) {
            this.tracking.trackScheduleSkipped(
              { ...identity, anchorEventId: d2AnchorEventId, anchorAt: now },
              'signup_interview_gap_lt_3d',
            );
          } else {
            await this.scheduler.scheduleFollowUp({
              sessionRef,
              scenarioCode,
              anchorEventId: d2AnchorEventId,
              anchorAt: now,
              state: resolvedState,
              workOrderId: bookingContext.workOrderId,
              expectedInterviewAt: bookingContext.interviewAt,
              interviewType: bookingContext.interviewType,
              channelIdentity,
              touchVariant: 'd2_confirm',
            });
          }
        }
        return;
      }

      if (!bookingContext) {
        throw new Error(`reengagement_booking_context_unavailable:${job.data.workOrderId ?? '-'}`);
      }
      if (!bookingContext.interviewAt) {
        const invalidReason = this.checkBookingInvalidAtFire(bookingContext);
        if (invalidReason) {
          this.tracking.trackStopped(identity, invalidReason);
          return;
        }
        throw new Error(`reengagement_booking_time_unavailable:${job.data.workOrderId}`);
      }
    }

    const permit = await this.actionPermit.evaluate({
      chatId: sessionRef.sessionId,
      action: PERMITTED_ACTION.PROACTIVE,
      botImId: channelIdentity?.botImId,
      candidateIds: [
        sessionRef.userId,
        channelIdentity?.imContactId,
        channelIdentity?.externalUserId,
      ],
    });
    if (!permit.allowed) {
      if (
        job.data.hostingRecovery &&
        (permit.reason === ACTION_DENIAL_REASON.RECEIVING_BOT_NOT_HOSTED ||
          permit.reason === ACTION_DENIAL_REASON.PERMIT_UNAVAILABLE)
      ) {
        await this.hostingRecovery.defer(job, identity);
        return;
      }
      this.tracking.trackStopped(identity, `action_permit:${permit.reason}`);
      return;
    }

    const state = bookingContext?.interviewAt
      ? ({ ...loadedState, interviewAt: bookingContext.interviewAt } as ReengagementSessionState)
      : loadedState;

    const progress =
      scenario.phase === 'pre_booking'
        ? await this.candidateProgress.read(
            {
              corpId: sessionRef.corpId,
              userId: sessionRef.userId,
              chatId: sessionRef.sessionId,
              botImId: channelIdentity?.botImId,
              botUserId: channelIdentity?.managerName,
            },
            PROGRESS_READ_MODE.FRESH,
          )
        : undefined;
    // booked 继续作为兼容投影写入；新鲜事实可推导停发，未知时保留旧终态，不能清空。
    if (progress?.active === PROGRESS_TRUTH.YES) {
      this.tracking.trackStopped(
        identity,
        progress.outOfBandVerdict?.reason ?? 'candidate_progress:active',
      );
      return;
    }

    // 最近一条候选人消息：转给真人处理（只存历史）的回话，报名前场景算已回话（1），
    // 待答闸也不把它当主链丢消息（1.4）。
    const latestCandidateMessage = await this.loadLatestCandidateMessage(sessionRef.sessionId);

    // 1) 停止条件（代码，调 LLM 之前）
    const stop = shouldStop(scenario, state, anchorAt, {
      externallyVerifiable: job.data.workOrderId != null,
      now,
      humanHandledCandidateMessageAt: isHumanHandledHistoryReason(
        latestCandidateMessage?.historyOnlyReason,
      )
        ? latestCandidateMessage.timestamp
        : undefined,
    });
    if (stop.stop) {
      this.logger.log(
        `[reengagement] 停止 ${scenarioCode} sessionId=${sessionRef.sessionId} 原因=${stop.reason}`,
      );
      this.tracking.trackStopped(identity, stop.reason ?? 'stopped');
      return;
    }

    // 报名后场景不设「真人手打过就停」的闸：面试提醒/回访只看工单与聊天记录
    // （待答闸、到点核验、复聊 Agent 的语义停止条件）。真人几分钟前刚手打过话也不顺延。
    // 真人拒面/取消/改约等结论由复聊 Agent 按对话语义判定，不以「真人说过话」为停发信号。

    // 1.4) 候选人待答前置闸：候选人最后一条消息晚于我方最后一条消息，且从未进过
    // 处理管道（无对应 message_processing_record）时，说明该轮被静默丢弃、候选人
    // 还在等回复——任何主动触达都不该压在未答消息上面（
    // 候选人 7/24 自曝暑假工身份的三条消息被丢，7/27 面试提醒照发触怒候选人）。
    // 与"Agent 主动沉默"区分：主动沉默的轮次有处理记录，本闸不拦。
    // 与"转给真人处理"区分：托管暂停等期间的消息只存历史、按设计没有处理记录，
    // 由真人负责，本闸不拦；是否压着候选人的提问由复聊 Agent 的语义停止条件判断。
    // 命中即停止并落触达底账（reason=pending_candidate_message），该信号同时是
    // 主链丢消息的显性化探针，值得告警排查。
    const pendingCandidateMessage = await this.detectPendingCandidateMessage(
      sessionRef.sessionId,
      now,
      latestCandidateMessage,
    );
    if (pendingCandidateMessage) {
      this.logger.warn(
        `[reengagement] 候选人待答闸命中，停止 ${scenarioCode} sessionId=${sessionRef.sessionId} ` +
          `候选人最后消息 ${new Date(pendingCandidateMessage.candidateMessageAt).toISOString()} 未被处理（疑似主链丢 turn）`,
      );
      this.tracking.trackStopped(identity, 'pending_candidate_message', {
        kind: 'pending_candidate_message',
        ...pendingCandidateMessage,
      });
      return;
    }

    // 1.5) 报名后场景到点核验：向海绵查工单现状（外部取消/已面试）并按实时面试时间校准排程。
    // 查询或关键时间缺失会在上方抛错重试，严格 fail closed，不使用旧任务/记忆快照放行。
    if (scenario.anchorEvent === 'booking.succeeded' && bookingContext) {
      const invalidReason = this.checkBookingInvalidAtFire(bookingContext);
      if (invalidReason) {
        this.logger.log(
          `[reengagement] 停止 ${scenarioCode} sessionId=${sessionRef.sessionId} 原因=${invalidReason}`,
        );
        this.tracking.trackStopped(identity, invalidReason);
        return;
      }

      if (job.data.touchVariant === 'd2_confirm') {
        if (!this.isD2ConfirmEligible(bookingContext)) {
          this.tracking.trackStopped(identity, 'signup_interview_gap_lt_3d');
          return;
        }
        if (bookingContext.interviewAt! - now < DAY_MS) {
          this.tracking.trackStopped(identity, 'interview_too_close');
          return;
        }
      }

      const variantConfigKey = resolveVariantConfigKey(scenario.code, job.data.touchVariant);
      const expectedFireAt = computeFireAt(
        scenario,
        {
          anchorAt: now,
          state,
          interviewType: bookingContext.interviewType,
        },
        runtime.reengagementScenarioDelayMinutes?.[variantConfigKey ?? scenario.code],
        job.data.touchVariant,
      );
      if (expectedFireAt - now > BOOKING_SCHEDULE_TOLERANCE_MS) {
        await this.scheduleTimeChangedReplacement(
          job.data,
          state,
          bookingContext.interviewAt!,
          bookingContext,
        );
        this.tracking.trackStopped(identity, 'interview_time_changed');
        return;
      }
      if (scenarioCode === 'interview_reminder' && bookingContext.interviewAt! <= now) {
        this.tracking.trackStopped(identity, 'interview_time_passed');
        return;
      }
    }

    // 1.6) 同 session 触达冷却：跨场景兜底互斥，避免候选人短时间内收到**连续无回应**
    // 追问。候选人在上次触达后已回话时冷却不适用（对话恢复过，本次锚点是新一段
    // 沉默）——否则开场唤醒会把 booking_incomplete 等深漏斗跟进一并压住
    // 。
    if (
      !scenario.sessionCooldownExempt &&
      (await this.touchLedger.isInSessionTouchCooldown(sessionRef.sessionId, now, {
        candidateRepliedAt: state.lastCandidateMessageAt ?? null,
      }))
    ) {
      this.logger.log(
        `[reengagement] 同会话触达冷却，丢弃 ${scenarioCode} sessionId=${sessionRef.sessionId}`,
      );
      this.tracking.trackStopped(identity, 'session_touch_cooldown');
      return;
    }

    // 2) 频控：24h ≤ 2（只数 sent）
    if (await this.touchLedger.isOverFrequencyLimit(sessionRef.sessionId, now)) {
      this.logger.log(`[reengagement] 频控丢弃 ${scenarioCode} sessionId=${sessionRef.sessionId}`);
      this.tracking.trackFrequencyBlocked(identity);
      return;
    }

    // 3) 投递 + 触达底账（shadow 只记不发）。真实发送前由统一投递层再次检查
    // 当前会话是否仍处于托管状态；已暂停/取消托管则整条跳过。
    // 无投递端口绑定时强制 shadow；否则读运行时配置（与开头的总开关同一次读取）。
    // 所有未投递分支都不把生成文本写进记忆（复聊链路不走 runner，本 processor 全程不投影助手轮次）：
    // 候选人没收到这条文本，若被投影成助手轮次，下一轮真实对话会引用一段候选人从未见过的"跟进"（HC-4 幽灵回复）。
    // 场景级灰度（Dashboard 可配）：场景开关 × 报名后大开关叠加
    const rolloutEnabled = resolveRolloutEnabled(scenario, runtime, job.data.touchVariant);
    const inviteRolloutEnabled =
      job.data.escalateToGroupInvite === true &&
      resolveRolloutEnabled(scenario, runtime, undefined, 'invite');
    const effectiveJobData: FollowUpJob = inviteRolloutEnabled
      ? job.data
      : { ...job.data, escalateToGroupInvite: false };
    if (!(await stillAllowed())) return;
    const shadow = !this.delivery || runtime.reengagementShadow;
    if (shadow || !rolloutEnabled || !this.delivery) {
      const batchId = `batch_${sessionRef.sessionId}_${now}`;
      const execution = await this.runProactiveTurn(
        effectiveJobData,
        state,
        scenario,
        batchId,
        { rolloutEnabled, shadow },
        bookingContext,
      );
      const { outcome } = execution;
      this.logger.log(
        `[reengagement][SHADOW] 本应发: scenario=${scenarioCode} sessionId=${sessionRef.sessionId} ` +
          `text="${outcome.kind === 'reply' ? outcome.reply?.text.slice(0, 60) : `[${outcome.kind}]`}"` +
          `（shadow=${shadow}, rollout=${rolloutEnabled}）`,
      );
      this.tracking.trackShadow(identity, {
        outcomeKind: outcome.kind,
        generatedText:
          outcome.generatedText ?? (outcome.kind === 'reply' ? outcome.reply?.text : undefined),
        reason:
          execution.validationReason ??
          (!this.delivery
            ? 'no_delivery_port'
            : !rolloutEnabled
              ? 'rollout_disabled'
              : 'shadow_mode'),
        batchId,
        stopContext: this.toMismatchStopContext(execution),
      });
      this.messageTracking.recordProactiveTurn(
        this.buildProactiveTurnRecord({
          batchId,
          identity,
          scenario,
          receivedAt: now,
          status: 'success',
          replyPreview:
            outcome.generatedText ?? (outcome.kind === 'reply' ? outcome.reply?.text : undefined),
          execution,
          completedAt: Date.now(),
          deliveryResult: {
            success: true,
            segmentCount: 0,
            failedSegments: 0,
            deliveredSegments: 0,
            totalTime: 0,
          },
        }),
      );
      return;
    }

    // 与 Bull job / 追踪底账共用稳定锚点。anchorAt 可能在两个并发工单解析时落在同一
    // 毫秒，不能作为多面试场景的幂等身份，否则第二场提醒会被误判成重复触达。
    if (await this.hostingRecovery.deferIfUnavailable(job, identity)) return;
    if (!(await stillAllowed())) return;
    const key = ReengagementTrackingService.touchKey(identity);
    const slot = job.data.hostingRecovery
      ? await this.touchLedger.reserve(key, job.data.hostingRecovery.attempt)
      : await this.touchLedger.reserve(key);
    if (slot === TOUCH_RESERVE_RESULT.DUPLICATE_SENT) {
      // 之前那次触达已送达，但**本次生成的文本**没发出去——不投影本次文本。
      this.logger.log(`[reengagement] 已发过，跳过 key=${key}`);
      this.tracking.trackDuplicate(identity, slot);
      return;
    }
    if (slot === TOUCH_RESERVE_RESULT.DUPLICATE_INFLIGHT) {
      this.logger.warn(`[reengagement] 触达已在途/状态不明，跳过重投 key=${key}`);
      this.tracking.trackDuplicate(identity, slot);
      return;
    }
    this.tracking.trackReserved(identity);

    // 投递路径的主动回合在消息处理流水落一行（message_id = batchId），
    // 追溯页凭触达记录上的 batch_id 直接跳到该回合的完整生成轨迹。
    const batchId = `batch_${sessionRef.sessionId}_${now}`;
    const execution = await this.runProactiveTurn(
      effectiveJobData,
      state,
      scenario,
      batchId,
      { rolloutEnabled, shadow },
      bookingContext,
    );
    const { outcome } = execution;
    if (outcome.kind !== 'reply' || !outcome.reply) {
      this.logger.log(
        `[reengagement] 回合非 reply（${outcome.kind}）→ 不投递 ${scenarioCode} sessionId=${sessionRef.sessionId}`,
      );
      // 聊天约定时间≠工单时间：真发链路才给运营发「请改工单」提醒；shadow/灰度关只记录不打扰运营。
      if (execution.chatInterviewTimeMismatch && bookingContext) {
        await this.dispatchInterviewTimeMismatchNotice(
          effectiveJobData,
          identity,
          bookingContext,
          execution.chatInterviewTimeMismatch,
        );
      }
      this.tracking.trackOutcomeNotReply(
        identity,
        outcome.kind,
        batchId,
        execution.validationReason,
        this.toMismatchStopContext(execution),
      );
      this.messageTracking.recordProactiveTurn(
        this.buildProactiveTurnRecord({
          batchId,
          identity,
          scenario,
          receivedAt: now,
          status: 'success',
          replyPreview: `[未投递:${outcome.kind}]`,
          execution,
          completedAt: Date.now(),
          deliveryResult: {
            success: true,
            segmentCount: 0,
            failedSegments: 0,
            deliveredSegments: 0,
            totalTime: 0,
          },
        }),
      );
      await this.touchLedger.markFailedOrUnknown(key, TOUCH_SLOT_STATE.FAILED);
      return;
    }
    await this.outboxDeliverReserved(
      execution,
      key,
      sessionRef.sessionId,
      now,
      identity,
      batchId,
      effectiveJobData,
      job,
    );
  }

  /**
   * 渠道身份：优先 job payload（排程时冻结）；存量任务（部署窗口前入队）payload 缺失时
   * 到点从锚点已核实的组织和 Bot 的聊天快照补充昵称、联系人。不兜底则该
   * 触达行 candidate_name 恒为 NULL 且无法自愈——后续所有事件同样来自无身份的 job.data，
   * record_reengagement_touch 的 COALESCE 只认非空入参。兜底失败按空身份放行不阻断。
   */
  private async resolveJobChannelIdentity(
    jobData: FollowUpJob,
    botImId: string,
  ): Promise<FollowUpJob['channelIdentity']> {
    const fromJob = jobData.channelIdentity;
    const needsOnboardingIdentityCompletion =
      jobData.scenarioCode === 'post_interview_onboarding' &&
      !fromJob?.imContactId &&
      !fromJob?.externalUserId;
    if (
      fromJob &&
      !needsOnboardingIdentityCompletion &&
      (fromJob.candidateName ||
        fromJob.managerName ||
        fromJob.botImId ||
        fromJob.imContactId ||
        fromJob.externalUserId)
    ) {
      return fromJob;
    }
    try {
      const resolved = await this.tracking.resolveChannelIdentity(
        jobData.sessionRef.sessionId,
        botImId,
      );
      if (resolved) return { ...resolved, ...fromJob };
    } catch (error) {
      this.logger.warn(
        `[reengagement] 渠道身份兜底查询失败，按空身份落库 sessionId=${jobData.sessionRef.sessionId}: ${this.errorMessage(error)}`,
      );
      return fromJob;
    }
    this.logger.warn(
      `[reengagement] 渠道身份兜底无结果，按空身份落库 sessionId=${jobData.sessionRef.sessionId}`,
    );
    return fromJob;
  }

  /** 最近一条候选人消息；查询失败按无消息处理（停止判定与待答闸均 fail open）。 */
  private async loadLatestCandidateMessage(
    sessionId: string,
  ): Promise<LatestCandidateMessage | null> {
    try {
      return await this.chatSession.getLatestCandidateMessage(sessionId);
    } catch (error) {
      this.logger.warn(
        `[reengagement] 最近候选人消息查询失败，按无消息处理 sessionId=${sessionId}: ${this.errorMessage(error)}`,
      );
      return null;
    }
  }

  /**
   * 候选人待答检测（触达前置闸 1.4 的实现）。
   *
   * 判定条件（全部满足才算"待答"，返回候选人最后消息时间戳；否则 null）：
   * 1. 会话最后一条消息是候选人的（role=user；AI 回复与真人手打均落 role=assistant，
   *    任一方说了最后一句都不算待答）；
   * 2. 该消息已超过宽限期（避免把在途 debounce/处理中的轮次误判为丢失）；
   * 3. 该消息从未进入处理管道——chat 最近一条 message_processing_record 的
   *    received_at 早于该消息（留合并批次锚点容差）。**有处理记录即不拦**：
   *    Agent 主动沉默是合法出站结果，其轮次有记录；
   * 4. 该消息不是转给真人处理的只存历史消息（chat_messages.history_only_reason 为空）。
   *
   * 历史/流水查询失败一律 fail open（返回 null 放行触达）——本闸是体验加固，
   * 不能因观测数据不可用把复聊整体憋死。
   *
   * 命中时连同那条候选人消息（时间 + 脱敏预览）返回，写进触达记录 stop_context 供运营核对。
   */
  private async detectPendingCandidateMessage(
    sessionId: string,
    now: number,
    latestCandidateMessage: LatestCandidateMessage | null,
  ): Promise<{ candidateMessageAt: number; candidateMessagePreview: string } | null> {
    const GRACE_MS = 10 * 60 * 1000;
    // received_at 是 debounce 合并批次的锚点，可能略早于批内最后一条消息的存储时间戳
    const MERGE_TOLERANCE_MS = 2 * 60 * 1000;
    const PREVIEW_MAX_CHARS = 120;
    if (!latestCandidateMessage) return null;
    if (isHumanHandledHistoryReason(latestCandidateMessage.historyOnlyReason)) {
      this.logger.log(
        `[reengagement] 最近候选人消息已转真人处理（${latestCandidateMessage.historyOnlyReason}），` +
          `不按待答停发 sessionId=${sessionId}`,
      );
      return null;
    }
    const lastUserAt = latestCandidateMessage.timestamp;
    if (!Number.isFinite(lastUserAt)) return null;
    if (now - lastUserAt < GRACE_MS) return null;
    try {
      // 候选人消息之后已有人回应（Agent 或真人），不算待答
      const lastMessage = (await this.chatSession.getChatHistory(sessionId, 1)).at(-1);
      if (!lastMessage || lastMessage.role !== 'user') return null;
      const latestProcessedAt = await this.messageProcessing.getLatestReceivedAtByChatId(sessionId);
      if (latestProcessedAt != null && latestProcessedAt >= lastUserAt - MERGE_TOLERANCE_MS) {
        return null;
      }
      return {
        candidateMessageAt: lastUserAt,
        candidateMessagePreview: redactCandidatePhones(
          Array.from(latestCandidateMessage.content ?? '')
            .slice(0, PREVIEW_MAX_CHARS)
            .join(''),
          '（手机号已省略）',
        ),
      };
    } catch (error) {
      this.logger.warn(
        `[reengagement] 候选人待答检测失败，按放行处理 sessionId=${sessionId}: ${this.errorMessage(error)}`,
      );
      return null;
    }
  }

  /**
   * 报名后场景到点核验（shouldStop 之后、生成之前）。返回失效原因；仍有效返回 null。
   *
   * - 海绵实时工单现状（source of truth）：只有约面待确认/约面成功是进行中报名；
   *   取消、失败、面试结果已出及上岗后状态均停止提醒和回访。
   * - 工单或面试时间拿不到时，上游直接抛错重试并 fail closed，不允许旧快照兜底发送。
   */
  private checkBookingInvalidAtFire(bookingContext: ReengagementBookingContext): string | null {
    const currentStatus = bookingContext.currentStatus ?? null;
    if (!currentStatus) return 'work_order_status_unavailable';
    return isLegacyPostBookingActive(currentStatus)
      ? null
      : `work_order_not_active:${currentStatus}`;
  }

  /**
   * 改期后的替代任务：按新面试时间重排同场景跟进。
   *
   * 锚点用 bookingFollowUpAnchorId（wo:iv:scenario）——聊天改约走 anchor.service 已排过时
   * Bull 同 jobId 去重，本次排程 no-op；后台改时间（无聊天锚点）时这里是唯一的补排入口。
   * 面试提醒仅在新时间未过期时补排（给已过期的面试发提醒有害无益）；回访不受此限
   * （面试已发生正是回访时机）。排程失败只告警不阻断停止决策：宁可少发不误发。
   */
  private async scheduleTimeChangedReplacement(
    jobData: FollowUpJob,
    state: ReengagementSessionState,
    newInterviewAt: number,
    bookingContext: ReengagementBookingContext,
  ): Promise<void> {
    const { sessionRef, scenarioCode, workOrderId } = jobData;
    if (workOrderId == null) return;
    if (scenarioCode === 'interview_reminder' && newInterviewAt <= Date.now()) return;
    if (jobData.touchVariant === 'd2_confirm' && !this.isD2ConfirmEligible(bookingContext)) return;
    try {
      await this.scheduler.scheduleFollowUp({
        sessionRef,
        scenarioCode,
        anchorEventId: bookingFollowUpAnchorId(
          workOrderId,
          newInterviewAt,
          scenarioCode,
          bookingContext.interviewType,
          jobData.touchVariant,
        ),
        // 保留原报名锚点。替代任务仅因工单面试时间变化而重排；若改成当前时间，
        // Agent 状态摘要会把重排时间误标为“报名完成时间”，也会改变候选人回复停止边界。
        anchorAt: jobData.anchorAt,
        state: {
          ...state,
          terminal: 'booked',
          interviewAt: newInterviewAt,
        } as ReengagementSessionState,
        workOrderId,
        expectedInterviewAt: newInterviewAt,
        interviewType: bookingContext.interviewType,
        channelIdentity: jobData.channelIdentity,
        touchVariant: jobData.touchVariant,
      });
    } catch (error) {
      this.logger.warn(
        `[reengagement] 改期替代任务排程失败 workOrderId=${workOrderId} scenario=${scenarioCode}: ${this.errorMessage(error)}`,
      );
    }
  }

  private isD2ConfirmEligible(bookingContext: ReengagementBookingContext): boolean {
    const signUpAt = parseShanghaiTimestamp(bookingContext.signUpTime);
    const interviewAt = bookingContext.interviewAt;
    if (signUpAt == null || interviewAt == null) return false;
    return shanghaiDayNumber(interviewAt) - shanghaiDayNumber(signUpAt) >= 3;
  }

  private async runProactiveTurn(
    jobData: FollowUpJob,
    state: ReengagementSessionState,
    scenario: NonNullable<ReturnType<typeof getScenario>>,
    messageId: string,
    options?: { rolloutEnabled?: boolean; shadow?: boolean },
    bookingContext?: ReengagementBookingContext,
  ): Promise<ProactiveTurnExecution> {
    const compose = () =>
      this.reengagementAgent.compose({
        sessionRef: jobData.sessionRef,
        scenario,
        jobData,
        state,
        messageId,
        rolloutEnabled: options?.rolloutEnabled,
        shadow: options?.shadow,
        bookingContext,
      });
    // 主动回合不经 Runner，没有人替它进请求上下文：复聊的 llm_execution 等事件此前
    // trace/chat/user 三维全空。traceId = batchId，与主动回合流水行（message_id = batchId）同源。
    return withProcessingTurn(messageId, async () => {
      const generate = () => captureReplyGeneration(compose);
      const result = this.requestContext
        ? await this.requestContext.run(
            {
              traceId: messageId,
              chatId: jobData.sessionRef.sessionId,
              userId: jobData.sessionRef.userId,
              corpId: jobData.sessionRef.corpId,
              scenario: scenario.code,
              callerKind: CallerKind.REENGAGEMENT,
            },
            generate,
          )
        : await generate();
      const modelInvocations = takeModelInvocations(messageId);
      if ((result as ProactiveTurnExecution).outcome) return { ...result, modelInvocations };

      return {
        outcome: result as unknown as TurnOutcome,
        aiStartAt: Date.now(),
        aiEndAt: Date.now(),
        modelInvocations,
      };
    });
  }

  /** 主动回合的消息处理流水行（message_id = batchId，供追溯页跳转排障） */
  private buildProactiveTurnRecord(params: {
    batchId: string;
    identity: ReengagementTouchIdentity;
    scenario: NonNullable<ReturnType<typeof getScenario>>;
    receivedAt: number;
    status: 'success' | 'failure';
    replyPreview?: string;
    error?: string;
    execution: ProactiveTurnExecution;
    completedAt: number;
    deliveryResult?: ProactiveDeliveryResult;
  }): MessageProcessingRecordInput {
    const { batchId, identity, scenario, execution } = params;
    const { outcome } = execution;
    const replyText = outcome.reply?.text ?? outcome.generatedText;
    const aiDuration = Math.max(execution.aiEndAt - execution.aiStartAt, 0);
    const totalDuration = Math.max(params.completedAt - params.receivedAt, 0);
    const deliveryStartAt = params.deliveryResult ? execution.aiEndAt : undefined;
    const deliveryEndAt = params.deliveryResult ? params.completedAt : undefined;
    const deliveryDuration =
      params.deliveryResult?.totalTime ??
      (deliveryStartAt !== undefined
        ? Math.max(params.completedAt - deliveryStartAt, 0)
        : undefined);
    const agentInvocation = {
      request: {
        traceId: batchId,
        messageId: batchId,
        chatId: identity.sessionId,
        userId: identity.userId,
        userName: identity.candidateName,
        managerName: identity.managerName,
        imBotId: identity.botImId,
        sourceOccurredAt: identity.anchorAt,
        scenario: `reengagement:${scenario.code}`,
        content: `[系统主动跟进:${scenario.code}]`,
        proactiveDirective: `${scenario.objective}。生成要求：${scenario.generationPolicy}`,
        dispatchMode: 'proactive',
        batchId,
        acceptedAt: params.receivedAt,
        sourceMessageIds: [],
        sourceMessageCount: 0,
        imageCount: 0,
        agentRequest: execution.agentRequest,
      },
      response: {
        status: params.status,
        error: params.error,
        reply: {
          content: replyText,
          reasoning: outcome.reasoning,
          usage: outcome.usage,
        },
        messages: outcome.responseMessages,
        delivery: params.deliveryResult,
        timings: {
          timestamps: {
            acceptedAt: params.receivedAt,
            workerStartAt: params.receivedAt,
            aiStartAt: execution.aiStartAt,
            aiEndAt: execution.aiEndAt,
            deliveryStartAt,
            firstSegmentSentAt: replyText ? deliveryEndAt : undefined,
            deliveryEndAt,
            completedAt: params.completedAt,
          },
          durations: {
            acceptedToWorkerStartMs: 0,
            quietWindowWaitMs: 0,
            queueWaitMs: 0,
            prepMs: Math.max(execution.aiStartAt - params.receivedAt, 0),
            queueMs: 0,
            workerStartToAiStartMs: Math.max(execution.aiStartAt - params.receivedAt, 0),
            aiStartToAiEndMs: aiDuration,
            acceptedToAiStartMs: Math.max(execution.aiStartAt - params.receivedAt, 0),
            acceptedToAiEndMs: Math.max(execution.aiEndAt - params.receivedAt, 0),
            acceptedToFirstSegmentSentMs:
              deliveryEndAt !== undefined
                ? Math.max(deliveryEndAt - params.receivedAt, 0)
                : undefined,
            acceptedToDeliveryStartMs:
              deliveryStartAt !== undefined
                ? Math.max(deliveryStartAt - params.receivedAt, 0)
                : undefined,
            acceptedToDeliveryEndMs:
              deliveryEndAt !== undefined
                ? Math.max(deliveryEndAt - params.receivedAt, 0)
                : undefined,
            aiEndToDeliveryStartMs:
              deliveryStartAt !== undefined
                ? Math.max(deliveryStartAt - execution.aiEndAt, 0)
                : undefined,
            // 观测 P1-5：主动回合是一次性 generate，没有首字时刻；此前用"整轮生成耗时"
            // 冒充 TTFT，把仪表盘 avg_ttft 系统性拉高。不写即 NULL，聚合自动排除。
            // （仓储层 ttft_ms 兜底读的就是这个键，两处必须一起不写。）
            deliveryDurationMs: deliveryDuration,
            totalMs: totalDuration,
          },
        },
      },
      isFallback: false,
    };
    return {
      messageId: batchId,
      modelInvocations: execution.modelInvocations,
      batchId,
      chatId: identity.sessionId,
      userId: identity.userId,
      userName: identity.candidateName,
      managerName: identity.managerName,
      botImId: identity.botImId,
      sourceOccurredAt: identity.anchorAt,
      receivedAt: params.receivedAt,
      status: params.status,
      scenario: `reengagement:${scenario.code}`,
      messagePreview: `[主动跟进] ${scenario.displayName}`,
      replyPreview: params.replyPreview,
      error: params.error,
      totalDuration,
      queueDuration: 0,
      prepDuration: Math.max(execution.aiStartAt - params.receivedAt, 0),
      aiDuration,
      sendDuration: deliveryDuration,
      toolCalls: outcome.toolCalls,
      agentSteps: outcome.agentSteps,
      memorySnapshot: outcome.memorySnapshot,
      guardrailOutput: outcome.guardrailTrace,
      tokenUsage: outcome.usage?.totalTokens,
      isFallback: false,
      fallbackSuccess: false,
      agentInvocation,
    };
  }

  /** outbox 状态机投递：reserved → attempted → sent / unknown。 */
  private async outboxDeliverReserved(
    execution: ProactiveTurnExecution,
    key: string,
    sessionId: string,
    now: number,
    identity: ReengagementTouchIdentity,
    batchId: string,
    jobData: FollowUpJob,
    job: Job<FollowUpJob>,
  ): Promise<void> {
    const { outcome } = execution;
    const scenario = getScenario(identity.scenarioCode as FollowUpJob['scenarioCode']);
    let deliveryStartAt = 0;
    let confirmedResult: ProactiveDeliveryResult | undefined;
    let touchRecorded = false;
    const bot = identity.botImId ?? '';
    const sender = await this.senders.resolve(bot, jobData.strideScope).catch(() => undefined);
    const history =
      sender && (!identity.imContactId || !identity.externalUserId)
        ? await this.tracking.resolveChannelIdentity(sessionId, bot).catch(() => undefined)
        : undefined;
    const contact = identity.imContactId ?? history?.imContactId ?? identity.userId;
    const external = identity.externalUserId ?? history?.externalUserId ?? '';
    const strideTarget =
      sender &&
      (await this.addresses.target(
        sender,
        sessionId,
        contact,
        external,
        WECOM_API_TYPE.ENTERPRISE,
      ));
    if (!strideTarget || !(await this.senders.resolve(bot, sender).catch(() => undefined))) {
      await this.touchLedger.releaseUnsent(key);
      this.tracking.trackStopped(identity, 'stride_sender_or_target_unavailable');
      return;
    }
    try {
      await this.touchLedger.markDeliveryAttempted(key);
      this.tracking.trackDeliveryAttempted(identity);
      deliveryStartAt = Date.now();
      const deliveryResult = (await this.delivery!.deliver(outcome, {
        idempotencyKey: key,
        context: {
          ...this.buildDeliveryContext(identity, sessionId, batchId),
          imContactId: contact,
          strideTarget: { ...strideTarget, revision: sender.revision },
        },
      })) as ProactiveDeliveryResult;
      const deliveryEndAt = Date.now();
      const deliveredSegments = deliveryResult.deliveredSegments ?? deliveryResult.segmentCount;
      if (deliveryResult.skipped || deliveredSegments <= 0) {
        const reason = deliveryResult.skipReason
          ? `delivery_skipped:${deliveryResult.skipReason}`
          : 'delivery_skipped';
        this.tracking.trackOutcomeNotReply(identity, 'delivery_skipped', batchId, reason);
        await this.touchLedger.markFailedOrUnknown(key, TOUCH_SLOT_STATE.FAILED);
        if (scenario) {
          this.messageTracking.recordProactiveTurn(
            this.buildProactiveTurnRecord({
              batchId,
              identity,
              scenario,
              receivedAt: now,
              status: 'success',
              replyPreview: `[未投递:${reason}]`,
              execution,
              completedAt: deliveryEndAt,
              deliveryResult,
            }),
          );
        }
        return;
      }
      if (
        !deliveryResult.success ||
        deliveryResult.failedSegments > 0 ||
        deliveredSegments < deliveryResult.segmentCount
      )
        throw new Error('proactive_delivery_incomplete');
      confirmedResult = deliveryResult;
      if (scenario?.code === 'post_interview_onboarding' && jobData.workOrderId != null) {
        // 先把成功回执交给现有 Bull job 保存；后续入队/频控失败可重试本地工作。
        // 保存本身失败仍按未知结局告警，不猜测发送失败，也不重新发送。
        jobData = { ...jobData, onboardingTouchAcceptedAt: deliveryEndAt };
        await job.update(jobData);
      }
      await this.touchLedger.markSent(key, sessionId, jobData.onboardingTouchAcceptedAt ?? now);
      touchRecorded = true;
      this.tracking.trackSent(identity, outcome.reply?.text, batchId);
      if (scenario?.code === 'post_interview_onboarding' && jobData.workOrderId != null) {
        await this.scheduleAcceptedOnboardingCheck(jobData);
      }
      if (jobData.escalateToGroupInvite === true) {
        await this.handleEscalatedGroupInvite(jobData, identity, batchId);
      }
      if (scenario) {
        this.messageTracking.recordProactiveTurn(
          this.buildProactiveTurnRecord({
            batchId,
            identity,
            scenario,
            receivedAt: now,
            status: 'success',
            replyPreview: outcome.reply?.text,
            execution,
            completedAt: deliveryEndAt,
            deliveryResult: {
              ...deliveryResult,
              totalTime: deliveryResult.totalTime ?? Math.max(deliveryEndAt - deliveryStartAt, 0),
            },
          }),
        );
      }
    } catch (error) {
      const deliveryEndAt = Date.now();
      if (
        !confirmedResult &&
        error instanceof DeliveryFailureError &&
        error.result.failureReason === WECOM_SEND_FAILURE_REASON.HOSTING_UNAVAILABLE &&
        error.result.deliveredSegments === 0 &&
        error.result.unknownSegments === 0
      ) {
        // 明确拒收整条消息才可恢复；部分受理、超时与本地补账错误仍走 unknown。
        if (scenario) {
          this.messageTracking.recordProactiveTurn(
            this.buildProactiveTurnRecord({
              batchId,
              identity,
              scenario,
              receivedAt: now,
              status: 'failure',
              replyPreview: outcome.reply?.text,
              error: this.errorMessage(error),
              execution,
              completedAt: deliveryEndAt,
              deliveryResult: error.result,
            }),
          );
        }
        await this.hostingRecovery.defer(job, identity, true);
        return;
      }
      // deliver 后状态不明 → unknown，交补偿，不盲重投。送达与否未知时按未送达处理：
      // 宁可下一轮重复跟进语气，也不能让记忆引用候选人可能没收到的文本（HC-4）。
      this.tracking.trackDeliveryUnknown(
        identity,
        confirmedResult ? 'local_sync_pending' : this.errorMessage(error),
        batchId,
      );
      if (scenario) {
        this.messageTracking.recordProactiveTurn(
          this.buildProactiveTurnRecord({
            batchId,
            identity,
            scenario,
            receivedAt: now,
            status: 'failure',
            replyPreview: outcome.reply?.text,
            error: this.errorMessage(error),
            execution,
            completedAt: deliveryEndAt,
            deliveryResult:
              confirmedResult ??
              (error instanceof DeliveryFailureError
                ? error.result
                : {
                    success: false,
                    segmentCount: 1,
                    failedSegments: 1,
                    deliveredSegments: 0,
                    totalTime:
                      deliveryStartAt > 0 ? Math.max(deliveryEndAt - deliveryStartAt, 0) : 0,
                    error: this.errorMessage(error),
                  }),
          }),
        );
      }
      // 投递状态不明时不写助手历史：候选人可能没看到这条复聊。
      if (!touchRecorded) await this.touchLedger.markFailedOrUnknown(key, TOUCH_SLOT_STATE.UNKNOWN);
      throw error;
    }
    this.logger.log(`[reengagement] 已投递 key=${key}`);
  }

  private async scheduleAcceptedOnboardingCheck(jobData: FollowUpJob): Promise<void> {
    const scheduled = await this.scheduler.scheduleOnboardingCheck({
      sessionRef: jobData.sessionRef,
      workOrderId: jobData.workOrderId!,
      anchorAt: jobData.onboardingTouchAcceptedAt!,
      channelIdentity: jobData.channelIdentity,
    });
    if (scheduled.reason === 'enqueue_error')
      throw new Error('Onboarding follow-up scheduling not persisted');
  }

  private async handleEscalatedGroupInvite(
    jobData: FollowUpJob,
    identity: ReengagementTouchIdentity,
    batchId: string,
  ): Promise<void> {
    try {
      const state = await this.session.getSessionState(
        jobData.sessionRef.corpId,
        jobData.sessionRef.userId,
        jobData.sessionRef.sessionId,
      );
      const cityValue = unwrapSessionFactValue(state.facts?.preferences.city);
      const city = typeof cityValue === 'string' ? cityValue.trim() : '';
      if (!city) {
        this.tracking.trackGroupInviteResult(identity, {
          success: false,
          skipped: true,
          reason: 'no_city',
        });
        return;
      }

      const result = await this.groupInvite.invite({
        action: PERMITTED_ACTION.PROACTIVE,
        corpId: jobData.sessionRef.corpId,
        userId: jobData.sessionRef.userId,
        sessionId: jobData.sessionRef.sessionId,
        botImId: identity.botImId ?? '',
        botUserId: identity.managerName ?? '',
        contactWxid: jobData.sessionRef.userId,
        city,
        turnKey: batchId,
        messageId: batchId,
        contactName: identity.candidateName,
        chatId: jobData.sessionRef.sessionId,
      });
      this.tracking.trackGroupInviteResult(identity, result);
      if (!result.success) return;

      for (const pendingScenario of FOLLOW_UP_SCENARIOS.filter(
        (candidate) => candidate.phase === 'pre_booking',
      )) {
        await this.scheduler.stopPendingJobsForSessionScenario({
          sessionRef: jobData.sessionRef,
          scenarioCode: pendingScenario.code,
          reason: result.alreadyInGroup
            ? 'candidate_already_in_group'
            : 'candidate_invited_to_group',
        });
      }
    } catch (error) {
      const result: GroupInviteResult = {
        success: false,
        reason: 'api_failed',
        rejectionReason: this.errorMessage(error),
      };
      this.tracking.trackGroupInviteResult(identity, result);
      this.logger.warn(
        `[reengagement] 升档拉群失败且不重试 sessionId=${jobData.sessionRef.sessionId}: ${this.errorMessage(error)}`,
      );
    }
  }

  /** D+3 工单状态分派；返回非空即停止本次候选人触达。 */
  private async handleOnboardingAtFire(
    jobData: FollowUpJob,
    identity: ReengagementTouchIdentity,
    bookingContext: ReengagementBookingContext,
  ): Promise<string | null> {
    switch (bookingContext.currentStatus) {
      case '面试成功':
        return null;
      case '上岗成功':
        return 'already_onboarded';
      case '上岗失败':
      case '已离职':
        await this.dispatchOnboardingHandoff(
          jobData,
          identity,
          bookingContext,
          'onboarding_failed',
        );
        return 'onboarding_intervention_dispatched';
      default:
        return 'work_order_regressed';
    }
  }

  /**
   * 等通知岗报名满 3 天复核（PRD R1 改动 6）：
   * - 工单已不在途 → 按原因停止；
   * - 面试时间已出现 → 静默结束（正式提醒的重排由后续对账负责，不在此重排）；
   * - 仍无面试时间 → 给运营发 interview_slot_coordination 任务提醒（不暂停托管，幂等）。
   */
  private async handleInterviewSlotCheck(
    jobData: FollowUpJob,
    identity: ReengagementTouchIdentity,
    bookingContext: ReengagementBookingContext,
  ): Promise<void> {
    const invalidReason = this.checkBookingInvalidAtFire(bookingContext);
    if (invalidReason) {
      this.tracking.trackStopped(identity, invalidReason);
      return;
    }
    if (bookingContext.interviewAt != null) {
      this.tracking.trackStopped(identity, 'interview_time_resolved');
      return;
    }
    const onceKey = `interview_slot_coordination:wo${bookingContext.workOrderId}`;
    if (!(await this.touchLedger.acquireOnce(onceKey))) {
      this.tracking.trackStopped(identity, 'interview_slot_coordination_already_dispatched');
      return;
    }
    const jobLabel = this.formatJobLabel(bookingContext);
    const signUpLabel = bookingContext.signUpTime ? `报名时间 ${bookingContext.signUpTime}，` : '';
    await this.dispatchOpsTask({
      jobData,
      identity,
      bookingContext,
      reasonCode: 'interview_slot_coordination',
      reason: `等通知岗报名已满 3 天，海绵工单 ${bookingContext.workOrderId} 仍未登记面试时间，候选人尚未收到任何面试安排`,
      actionAdvice:
        '请与门店协调面试时间并回填到海绵工单；工单有面试时间后系统会自动安排提醒。本提醒不会暂停 AI 托管',
      alertLabel: '复聊 · 等通知岗满 3 天未定面试时间，请协调',
      stage: 'interview_reminder',
      idempotencyKey: `${jobData.sessionRef.sessionId}:${onceKey}`,
      currentMessageContent: `工单 ${bookingContext.workOrderId}${jobLabel ? `（${jobLabel}）` : ''}：${signUpLabel}当前状态 ${bookingContext.currentStatus ?? '未知'}，面试时间为空`,
      diagnostics: { signUpTime: bookingContext.signUpTime ?? null },
    });
    this.tracking.trackStopped(identity, 'interview_slot_coordination_dispatched');
  }

  /** +48h 复核不经过触达闸；已上岗静默，其余状态统一交人工判断。 */
  private async handleOnboardingCheck(
    jobData: FollowUpJob,
    identity: ReengagementTouchIdentity,
    bookingContext: ReengagementBookingContext,
  ): Promise<void> {
    if (bookingContext.currentStatus === '上岗成功') {
      this.tracking.trackStopped(identity, 'already_onboarded');
      return;
    }
    await this.dispatchOnboardingHandoff(
      jobData,
      identity,
      bookingContext,
      'onboarding_follow_up_required',
    );
    this.tracking.trackStopped(identity, 'onboarding_intervention_dispatched');
  }

  /** 入职异常出口：复用不暂停托管的运营任务通道。 */
  private async dispatchOnboardingHandoff(
    jobData: FollowUpJob,
    identity: ReengagementTouchIdentity,
    bookingContext: ReengagementBookingContext,
    reasonCode: 'onboarding_failed' | 'onboarding_follow_up_required',
  ): Promise<void> {
    const { sessionRef, workOrderId } = jobData;
    if (workOrderId == null) return;
    const reason =
      reasonCode === 'onboarding_failed'
        ? `面试通过后工单已变为${bookingContext.currentStatus ?? '上岗失败'}，需要人工确认候选人后续安排`
        : `入职跟进触达 48 小时后工单仍未到上岗成功，需要人工确认入职进展`;
    const jobLabel = this.formatJobLabel(bookingContext);
    await this.dispatchOpsTask({
      jobData,
      identity,
      bookingContext,
      reasonCode,
      reason,
      actionAdvice: '请核实候选人是否已入职及遇到的问题；本告警不会暂停 AI 托管',
      alertLabel: '面试后回访 · 入职跟进',
      stage: 'post_interview_onboarding',
      idempotencyKey: `${sessionRef.sessionId}:post_interview_onboarding:wo${workOrderId}:${reasonCode}`,
      currentMessageContent: `入职跟进巡检：工单 ${workOrderId}${jobLabel ? `（${jobLabel}）` : ''} 当前状态 ${bookingContext.currentStatus ?? '未知'}`,
    });
  }

  /**
   * 聊天约定时间≠工单时间（PRD R1 改动 3）：本次不发，给运营一条「请改工单」提醒。
   * 不暂停托管；Redis 按工单 + 两个时间幂等（同一差异只提醒一次），handoff_events 再按
   * idempotencyKey 兜底去重。工单改正后到点核验会按新时间重排，这里不重排。
   */
  private async dispatchInterviewTimeMismatchNotice(
    jobData: FollowUpJob,
    identity: ReengagementTouchIdentity,
    bookingContext: ReengagementBookingContext,
    mismatch: ChatInterviewTimeMismatch,
  ): Promise<void> {
    const onceKey = `chat_interview_time_mismatch:wo${mismatch.workOrderId}:iv${mismatch.workOrderInterviewAt}:chat${mismatch.chatAgreedInterviewAt}`;
    if (!(await this.touchLedger.acquireOnce(onceKey))) {
      this.logger.log(`[reengagement] 聊天/工单时间不一致提醒已发过，跳过 key=${onceKey}`);
      return;
    }
    const workOrderTime = formatShanghaiTime(mismatch.workOrderInterviewAt);
    const chatTime = formatShanghaiTime(mismatch.chatAgreedInterviewAt);
    const jobLabel = this.formatJobLabel(bookingContext);
    await this.dispatchOpsTask({
      jobData,
      identity,
      bookingContext,
      reasonCode: 'chat_interview_time_mismatch',
      reason: `聊天约定的面试时间（${chatTime}）与海绵工单 ${mismatch.workOrderId} 登记的面试时间（${workOrderTime}）不一致，本次${jobData.scenarioCode === 'post_interview_followup' ? '回访' : '面试提醒'}未发送`,
      actionAdvice:
        '请核对聊天记录后把海绵工单的面试时间改成实际约定时间；工单改正后系统会按新时间重排提醒。本提醒不会暂停 AI 托管',
      alertLabel: '复聊 · 聊天约定时间与海绵工单不一致，请改工单',
      stage: jobData.scenarioCode,
      idempotencyKey: `${jobData.sessionRef.sessionId}:${onceKey}`,
      currentMessageContent: `工单 ${mismatch.workOrderId}${jobLabel ? `（${jobLabel}）` : ''}：工单面试时间 ${workOrderTime}，聊天约定 ${chatTime}（${mismatch.chatAgreedInterviewTime}）`,
      diagnostics: {
        scenarioCode: jobData.scenarioCode,
        touchVariant: jobData.touchVariant ?? null,
        workOrderInterviewAt: mismatch.workOrderInterviewAt,
        chatAgreedInterviewAt: mismatch.chatAgreedInterviewAt,
        chatAgreedInterviewTime: mismatch.chatAgreedInterviewTime,
        evidence: mismatch.evidence,
      },
    });
  }

  /** 聊天约定时间≠工单时间的停发上下文投影（写进触达记录 stop_context）。 */
  private toMismatchStopContext(
    execution: ProactiveTurnExecution,
  ): ReengagementStopContext | undefined {
    const mismatch = execution.chatInterviewTimeMismatch;
    if (!mismatch) return undefined;
    return { kind: 'chat_interview_time_mismatch', ...mismatch };
  }

  private formatJobLabel(bookingContext: ReengagementBookingContext): string {
    return [bookingContext.brandName, bookingContext.storeName, bookingContext.jobName]
      .map((part) => part?.trim())
      .filter((part): part is string => Boolean(part))
      .join(' · ');
  }

  /**
   * 不暂停托管的运营任务统一出口：幂等底账（handoff_events）+ 飞书卡片，不调用 InterventionService。
   *
   * 候选人身份取 process() 已兜底的 identity（含 chat_messages 回填），不直接读 job.data：
   * 入职巡检排程只带 botImId，直接读 payload 会让卡片没有昵称/托管账号，运营无法定位候选人。
   * 昵称仍缺时再从最近聊天记录取候选人侧的昵称兜底。
   */
  private async dispatchOpsTask(params: {
    jobData: FollowUpJob;
    identity: ReengagementTouchIdentity;
    bookingContext: ReengagementBookingContext;
    reasonCode: string;
    reason: string;
    actionAdvice: string;
    alertLabel: string;
    stage: string;
    idempotencyKey: string;
    currentMessageContent: string;
    diagnostics?: Record<string, unknown>;
  }): Promise<void> {
    const { jobData, identity, bookingContext, reasonCode, reason, idempotencyKey } = params;
    const { sessionRef } = jobData;
    const workOrderId = bookingContext.workOrderId;
    const botImId = identity.botImId ?? jobData.channelIdentity?.botImId;
    const writeOutcome = await this.handoffRecorder.record({
      corpId: sessionRef.corpId,
      chatId: sessionRef.sessionId,
      userId: sessionRef.userId,
      reasonCode,
      reason,
      actionAdvice: params.actionAdvice,
      stage: params.stage,
      botImId,
      workOrderId,
      jobId: bookingContext.jobId ?? null,
      idempotencyKey,
    });
    if (writeOutcome === OPS_EVENT_WRITE_RESULT.DUPLICATE) {
      this.logger.warn(`[reengagement] 运营任务已处理，跳过重复告警 key=${idempotencyKey}`);
      return;
    }
    if (writeOutcome === OPS_EVENT_WRITE_RESULT.FAILED) {
      this.logger.error(
        `[reengagement] 运营任务底账失败，继续 fail-safe 告警 key=${idempotencyKey}`,
      );
    }

    const [recentMessages, sessionState] = await Promise.all([
      this.chatSession.getChatHistory(sessionRef.sessionId, 10).catch(() => []),
      this.session
        .getSessionState(sessionRef.corpId, sessionRef.userId, sessionRef.sessionId)
        .catch(() => null),
    ]);
    const contactName =
      identity.candidateName?.trim() ||
      recentMessages
        .find((message) => message.role === 'user' && message.candidateName?.trim())
        ?.candidateName?.trim() ||
      undefined;
    try {
      const notified = await this.handoffNotifier.notify({
        alertLabel: params.alertLabel,
        reasonCode,
        reason,
        actionAdvice: params.actionAdvice,
        workOrderId,
        corpId: sessionRef.corpId,
        botImId,
        botUserName: identity.managerName ?? jobData.channelIdentity?.managerName,
        contactName,
        chatId: sessionRef.sessionId,
        pausedUserId: sessionRef.sessionId,
        currentMessageContent: params.currentMessageContent,
        recentMessages: recentMessages.map((message) => ({
          role: message.role,
          content: message.content,
          timestamp: message.timestamp,
        })),
        sessionState,
        hostingPaused: false,
        diagnostics: {
          workOrderId,
          currentStatus: bookingContext.currentStatus ?? null,
          jobId: bookingContext.jobId ?? null,
          brandName: bookingContext.brandName ?? null,
          storeName: bookingContext.storeName ?? null,
          jobName: bookingContext.jobName ?? null,
          interviewAt: bookingContext.interviewAt ?? null,
          imContactId: identity.imContactId ?? null,
          externalUserId: identity.externalUserId ?? null,
          hostingPaused: false,
          ...(params.diagnostics ?? {}),
        },
      });
      if (!notified) {
        this.logger.error(`[reengagement] 运营任务告警发送失败 key=${idempotencyKey}`);
      }
    } catch (error) {
      this.logger.error(
        `[reengagement] 运营任务告警异常 key=${idempotencyKey}: ${this.errorMessage(error)}`,
      );
    }
  }

  private buildDeliveryContext(
    identity: ReengagementTouchIdentity,
    sessionId: string,
    batchId: string,
  ): DeliveryContext {
    const token = this.resolveDeliveryToken(identity);
    return {
      token,
      imBotId: identity.botImId ?? '',
      imContactId: identity.imContactId ?? identity.externalUserId ?? '',
      imRoomId: '',
      contactName: identity.candidateName || '客户',
      messageId: batchId,
      chatId: sessionId,
      externalRequestId: batchId,
      action: PERMITTED_ACTION.PROACTIVE,
      _apiType: WECOM_API_TYPE.ENTERPRISE,
    };
  }

  /**
   * 投递 token 到点解析。⚠️ 这里要的是托管平台（Stride）发消息凭证，不是海绵 API token。
   * 复聊只发候选人私聊，统一使用企业级 `STRIDE_ENTERPRISE_TOKEN`。
   */
  private resolveDeliveryToken(identity: ReengagementTouchIdentity): string {
    const enterpriseToken = this.configService.get<string>('STRIDE_ENTERPRISE_TOKEN')?.trim() || '';
    if (!enterpriseToken) {
      this.logger.warn(
        `[reengagement] 投递 token 缺失（STRIDE_ENTERPRISE_TOKEN 未配置）botImId=${identity.botImId ?? '-'}`,
      );
    }
    return enterpriseToken;
  }

  private errorMessage(error: unknown): string {
    return toErrorMessage(error);
  }
}
