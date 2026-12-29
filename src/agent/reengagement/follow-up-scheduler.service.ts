import {
  StrideSenders,
  type StrideScope,
} from '@biz/hosting-config/services/stride-senders.service';
import { retainedJobs, FOLLOW_UP_JOB_OPTIONS } from '@infra/queue/queue-policy';
import { toErrorMessage } from '@infra/utils/error.util';
import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { Job, Queue, type JobStatus } from 'bull';
import { SystemConfigService } from '@biz/hosting-config/services/system-config.service';
import {
  ReengagementTrackingService,
  type ReengagementTouchIdentity,
} from '@biz/monitoring/services/tracking/reengagement-tracking.service';
import type { ReengagementSessionState } from '@memory/recall.types';
import type { SessionRef } from '../runner/agent-runner.types';
import { TouchLedgerService } from './touch-ledger.service';
import {
  computeFireAt,
  getScenario,
  hasInterviewAt,
  resolveVariantConfigKey,
  shouldStop,
  type FollowUpScenario,
  type FollowUpScenarioCode,
  type FollowUpTouchVariant,
} from './scenario-registry';

export const REENGAGEMENT_QUEUE = 'reengagement';
export const REENGAGEMENT_JOB_NAME = 'follow-up';

/**
 * 渠道身份快照（排程时冻结）：候选人微信昵称 + 接管 bot + 稳定收件人标识。
 * 随任务落到 reengagement_touch_records，追溯页直读列，不做查询期关联。
 * 复聊只面向候选人私聊；投递凭证统一在到点发送时读取 STRIDE_ENTERPRISE_TOKEN。
 */
export interface ReengagementChannelIdentity {
  candidateName?: string;
  managerName?: string;
  botImId?: string;
  imContactId?: string;
  externalUserId?: string;
}

/** Bull job payload。 */
export interface FollowUpJob {
  strideScope?: StrideScope;
  /** 掉线恢复只保留任务身份；不冻结已过时的文案。retryAt 存在时只补入队。 */
  hostingRecovery?: {
    firstDeferredAt: number;
    attempt: number;
    retryAt?: number;
    /** 原 job 保存的明确拒收证据，仅用于把已尝试投递的槽转为等待态。 */
    deliveryRejected?: boolean;
  };
  sessionRef: SessionRef;
  scenarioCode: FollowUpScenarioCode;
  anchorEventId: string;
  anchorAt: number;
  /** 渠道身份快照（排程时冻结，观测用；存量任务可能缺失） */
  channelIdentity?: ReengagementChannelIdentity;
  /**
   * 报名后场景（booking.succeeded 锚点）携带的工单 ID：processor 到点凭它向海绵查询
   * 最新工单。缺失（存量任务/提取失败）时 fail closed，不生成、不发送。
   */
  workOrderId?: number;
  /**
   * @deprecated 仅兼容存量任务；不得再作为生成或发送依据。
   */
  expectedInterviewAt?: number;
  /** @deprecated 仅兼容存量任务；不得再作为生成或发送依据。 */
  interviewType?: string;
  /** 仅携带稳定工单引用、等待海绵同步后解析正式触达时间的重试任务。 */
  resolveBookingAtFire?: boolean;
  /** 同场景内的触达档位；通过 anchorEventId 后缀保留追溯身份。 */
  touchVariant?: FollowUpTouchVariant;
  /** 推店未回的第二轮起升级标记；是否生效仍由独立 invite 子开关到点裁决。 */
  escalateToGroupInvite?: boolean;
  /** 入职跟进触达后 +48h 的纯复核任务；只查工单并按需告警，不生成或投递消息。 */
  onboardingCheck?: boolean;
  /** 触达已获成功回执；原 Bull job 重试时只补频控与 +48h 排程，禁止重新生成、投递。 */
  onboardingTouchAcceptedAt?: number;
  /**
   * 等通知岗（工单无面试时间）报名满 3 天的纯复核任务：仍无面试时间且工单在途时给运营
   * 发协调面试时间的任务提醒，不生成或投递消息；面试时间已出现时静默结束（重排交对账）。
   */
  interviewSlotCheck?: boolean;
  /**
   * 收资未完成场景的子态：资料已收齐、复述已发出、只差候选人确认（或选面试时间）。
   * 到点文案必须改成"请回一句确认"，不得再说"还缺资料"。
   */
  collectionAwaitingConfirmation?: boolean;
}

export type { ReserveResult, TouchSlotState } from './touch-ledger.types';

export interface ScheduleFollowUpInput {
  sessionRef: SessionRef;
  scenarioCode: FollowUpScenarioCode;
  /** 锚点事件唯一 id（幂等键的一部分）。 */
  anchorEventId: string;
  anchorAt: number;
  /**
   * 复聊会话快照（可选）。提供时做排程前停止条件预检 + 动态延迟（如 interview_reminder
   * 依赖 interviewTime）；缺省时跳过预检、用常量延迟（processor 到点会再读权威态做
   * 完整 shouldStop，不漏判）。
   */
  state?: ReengagementSessionState;
  /** 报名后场景的工单 ID（processor 到点向海绵核验工单现状用）。 */
  workOrderId?: number;
  /** 只用于本次计算延迟，不写入新任务 payload。 */
  expectedInterviewAt?: number;
  /** 只用于本次计算按面试形式区分的延迟，不写入新任务 payload。 */
  interviewType?: string;
  /** 渠道身份快照（候选人昵称/接管 bot），随触达记录落库供追溯页直读。 */
  channelIdentity?: ReengagementChannelIdentity;
  /** 同场景内的触达档位。 */
  touchVariant?: FollowUpTouchVariant;
  /** 推店未回的第二轮起升级标记。 */
  escalateToGroupInvite?: boolean;
  /** 收资已齐、待候选人确认的子态标记（booking_incomplete 专用）。 */
  collectionAwaitingConfirmation?: boolean;
}

function createEmptyState(): ReengagementSessionState {
  return {
    collectedFields: {},
    recalledJobIds: new Set<number>(),
    hardConstraints: [],
    presentedStores: [],
    stage: null,
  };
}

const PENDING_JOB_STATUSES: JobStatus[] = ['delayed', 'waiting', 'paused'];

export interface ScheduleFollowUpResult {
  scheduled: boolean;
  reason?: string;
  fireAt?: number;
  jobId?: string;
}

export interface ScheduleBookingResolutionInput {
  sessionRef: SessionRef;
  scenarioCode: Extract<FollowUpScenarioCode, 'interview_reminder' | 'post_interview_followup'>;
  workOrderId: number;
  anchorEventId: string;
  anchorAt: number;
  channelIdentity?: ReengagementChannelIdentity;
}

export interface ScheduleOnboardingCheckInput {
  sessionRef: SessionRef;
  workOrderId: number;
  anchorAt: number;
  channelIdentity?: ReengagementChannelIdentity;
}

export interface ScheduleInterviewSlotCheckInput {
  sessionRef: SessionRef;
  workOrderId: number;
  /** 报名时间（海绵 signUpTime；拿不到时用解析时刻）：复核在其 3 天后触发。 */
  signUpAt: number;
  channelIdentity?: ReengagementChannelIdentity;
}

/** 等通知岗仍无面试时间的运营任务提醒时限。 */
export const INTERVIEW_SLOT_CHECK_DELAY_MS = 3 * 24 * 60 * 60_000;
/** 复核补排宽限：报名已超过「3 天 + 宽限」的历史单不再补排（开关首轮打开时避免集中触发）。 */
export const INTERVIEW_SLOT_CHECK_STALE_GRACE_MS = 24 * 60 * 60_000;

/** 报名时间距今已超过复核时限 + 宽限：这张等通知单的 3 天复核已成历史，不再补排。 */
export function isInterviewSlotCheckStale(signUpAt: number, now: number): boolean {
  return now - signUpAt > INTERVIEW_SLOT_CHECK_DELAY_MS + INTERVIEW_SLOT_CHECK_STALE_GRACE_MS;
}

/**
 * 复聊排程：锚点事件发生时排一个 Bull delayed job（不轮询全量会话）。
 *
 * 幂等：jobId = `${sessionId}:${scenarioCode}:${anchorEventId}`（Bull 同 jobId 去重）。
 * ⚠️ Bull `delay` 是相对 ms，不是绝对 fireAt：computeFireAt 返回绝对时间戳，
 * 这里转成 `max(0, fireAt - now)`。
 */
@Injectable()
export class FollowUpSchedulerService {
  private readonly logger = new Logger(FollowUpSchedulerService.name);

  constructor(
    @InjectQueue(REENGAGEMENT_QUEUE) private readonly queue: Queue<FollowUpJob>,
    private readonly systemConfig: SystemConfigService,
    private readonly tracking: ReengagementTrackingService,
    private readonly ledger: TouchLedgerService,
    private readonly senders: StrideSenders,
  ) {}

  /**
   * 总开关：Dashboard 运行时配置 `reengagementEnabled`（DB 动态读，1s 热缓存，即时生效；
   * DB 未持久化过时回退环境变量 REENGAGEMENT_ENABLED）。投递与否由 shadow 控制，见 processor。
   */
  private async isEnabled(): Promise<boolean> {
    const config = await this.systemConfig.getAgentReplyConfig();
    return config.reengagementEnabled;
  }

  async scheduleFollowUp(input: ScheduleFollowUpInput): Promise<ScheduleFollowUpResult> {
    const runtime = await this.systemConfig.getAgentReplyConfig();
    if (!runtime.reengagementEnabled) return { scheduled: false, reason: 'disabled' };

    const scenario = getScenario(input.scenarioCode);
    if (!scenario) return { scheduled: false, reason: 'unknown_scenario' };

    const strideScope = await this.senders.forSchedule(input);
    if (!strideScope) return { scheduled: false, reason: 'stride_sender_unavailable' };
    const state = input.state ?? createEmptyState();

    const identity: ReengagementTouchIdentity = {
      sessionId: input.sessionRef.sessionId,
      userId: input.sessionRef.userId,
      corpId: input.sessionRef.corpId,
      scenarioCode: input.scenarioCode,
      anchorEventId: input.anchorEventId,
      anchorAt: input.anchorAt,
      ...input.channelIdentity,
    };

    // 报名后触达必须绑定明确面试时间。等通知/无面试时间岗位没有可提醒或回访的时间点，
    // 不生成主动触达任务，避免按报名成功锚点兜底骚扰候选人。
    if (scenario.anchorEvent === 'booking.succeeded' && !hasInterviewAt(state)) {
      this.tracking.trackScheduleSkipped(identity, 'missing_interview_time');
      return { scheduled: false, reason: 'missing_interview_time' };
    }

    // 排程前停止条件预检（仅当提供了 state）——能省一个无效 delayed job；
    // 缺 state 时跳过预检，processor 到点会读权威态再做完整 shouldStop。
    if (input.state) {
      const stop = shouldStop(scenario, input.state, input.anchorAt, {
        externallyVerifiable: input.workOrderId != null,
      });
      if (stop.stop) {
        this.tracking.trackScheduleSkipped(identity, stop.reason ?? 'precheck_stop');
        return { scheduled: false, reason: stop.reason };
      }
    }

    const variantConfigKey = resolveVariantConfigKey(scenario.code, input.touchVariant);
    const fireAt = computeFireAt(
      scenario,
      {
        anchorAt: input.anchorAt,
        state,
        interviewType: input.interviewType,
      },
      runtime.reengagementScenarioDelayMinutes?.[variantConfigKey ?? scenario.code],
      input.touchVariant,
    );
    const delay = Math.max(0, fireAt - Date.now());
    const jobId = this.buildJobId(
      input.sessionRef.sessionId,
      input.scenarioCode,
      input.anchorEventId,
    );

    // Bull 同 jobId 的重复 add 是静默 no-op（幂等锚点刻意依赖这点），但 trackScheduled
    // 会无条件把底账 fire_at/scheduled_at 覆写成一个不会触发的新时间（已完成的任务上
    // 表现为 status=sent 却挂着未来的幽灵 fire_at）。存量任务已在（在途/保留期内已完成）
    // → 排程与落库一并跳过；存量查询失败按不存在放行，去重仍由 Bull 兜底。
    let existingJob: Job<FollowUpJob> | null = null;
    try {
      existingJob = await this.queue.getJob(jobId);
    } catch {
      existingJob = null;
    }
    if (existingJob) {
      this.logger.debug(`[reengagement] jobId=${jobId} 已存在，跳过重复排程与底账写入`);
      return { scheduled: false, reason: 'duplicate_job', jobId };
    }

    const pendingCleanup = await this.removeSupersededPendingJobsBeforeEnqueue(
      input,
      scenario,
      jobId,
    );
    if (pendingCleanup.blockedByBookingIncomplete) {
      this.tracking.trackScheduleSkipped(identity, 'dominated_by_booking_incomplete');
      return {
        scheduled: false,
        reason: 'dominated_by_booking_incomplete',
        jobId,
      };
    }

    try {
      await this.queue.add(
        REENGAGEMENT_JOB_NAME,
        {
          strideScope,
          sessionRef: input.sessionRef,
          scenarioCode: input.scenarioCode,
          anchorEventId: input.anchorEventId,
          anchorAt: input.anchorAt,
          ...(input.workOrderId != null ? { workOrderId: input.workOrderId } : {}),
          ...(input.channelIdentity ? { channelIdentity: input.channelIdentity } : {}),
          ...(input.touchVariant ? { touchVariant: input.touchVariant } : {}),
          ...(input.escalateToGroupInvite ? { escalateToGroupInvite: true } : {}),
          ...(input.collectionAwaitingConfirmation ? { collectionAwaitingConfirmation: true } : {}),
        },
        {
          jobId,
          delay,
          ...FOLLOW_UP_JOB_OPTIONS,
        },
      );
      this.logger.log(
        `[reengagement] 已排程 jobId=${jobId} fireAt=${new Date(fireAt).toISOString()} delay=${delay}ms`,
      );
      this.tracking.trackScheduled(identity, jobId, fireAt);
      return { scheduled: true, fireAt, jobId };
    } catch (error) {
      this.logger.error(`[reengagement] 排程失败 jobId=${jobId}: ${toErrorMessage(error)}`);
      this.tracking.trackScheduleError(identity, toErrorMessage(error));
      return { scheduled: false, reason: 'enqueue_error' };
    }
  }

  /** 入职跟进消息送达后排 +48h 复核；稳定 jobId 让重复回调天然幂等。 */
  async scheduleOnboardingCheck(
    input: ScheduleOnboardingCheckInput,
  ): Promise<ScheduleFollowUpResult> {
    if (!(await this.isEnabled())) return { scheduled: false, reason: 'disabled' };

    const scenarioCode: FollowUpScenarioCode = 'post_interview_onboarding';
    const anchorEventId = `wo${input.workOrderId}:onboarding_check`;
    const jobId = this.buildJobId(input.sessionRef.sessionId, scenarioCode, anchorEventId);
    try {
      const existingJob = await this.queue.getJob(jobId).catch(() => null);
      if (existingJob) return { scheduled: false, reason: 'duplicate_job', jobId };

      const fireAt = input.anchorAt + 48 * 60 * 60_000;
      await this.queue.add(
        REENGAGEMENT_JOB_NAME,
        {
          sessionRef: input.sessionRef,
          scenarioCode,
          anchorEventId,
          anchorAt: input.anchorAt,
          workOrderId: input.workOrderId,
          onboardingCheck: true,
          ...(input.channelIdentity ? { channelIdentity: input.channelIdentity } : {}),
        },
        {
          jobId,
          delay: Math.max(0, fireAt - Date.now()),
          ...FOLLOW_UP_JOB_OPTIONS,
        },
      );
      this.logger.log(
        `[reengagement] 已排入职复核 jobId=${jobId} fireAt=${new Date(fireAt).toISOString()}`,
      );
      return { scheduled: true, fireAt, jobId };
    } catch (error) {
      this.logger.error(`[reengagement] 入职复核排程失败 jobId=${jobId}: ${toErrorMessage(error)}`);
      return { scheduled: false, reason: 'enqueue_error', jobId };
    }
  }

  /**
   * 等通知岗报名满 3 天复核：稳定 jobId（同工单只排一次），到点由 processor 查实时工单，
   * 仍无面试时间才给运营发协调任务提醒。不落 scheduled 追溯行（与入职复核同款：不是候选人触达）。
   */
  async scheduleInterviewSlotCheck(
    input: ScheduleInterviewSlotCheckInput,
  ): Promise<ScheduleFollowUpResult> {
    if (!(await this.isEnabled())) return { scheduled: false, reason: 'disabled' };

    const scenarioCode: FollowUpScenarioCode = 'interview_reminder';
    const anchorEventId = `wo${input.workOrderId}:interview_slot_check`;
    // 历史单（报名已超 3 天 + 24 小时宽限）不补排：复核到点早已过去，补排只会让开关打开
    // 首轮对运营集中轰一批「协调面试时间」任务。只记观测，不占 Bull 任务。
    if (isInterviewSlotCheckStale(input.signUpAt, Date.now())) {
      this.tracking.trackScheduleSkipped(
        {
          sessionId: input.sessionRef.sessionId,
          userId: input.sessionRef.userId,
          corpId: input.sessionRef.corpId,
          scenarioCode,
          anchorEventId,
          anchorAt: input.signUpAt,
          ...input.channelIdentity,
        },
        'slot_check_skipped_stale',
      );
      return { scheduled: false, reason: 'slot_check_skipped_stale' };
    }
    const jobId = this.buildJobId(input.sessionRef.sessionId, scenarioCode, anchorEventId);
    try {
      const existingJob = await this.queue.getJob(jobId).catch(() => null);
      if (existingJob) return { scheduled: false, reason: 'duplicate_job', jobId };

      const fireAt = input.signUpAt + INTERVIEW_SLOT_CHECK_DELAY_MS;
      await this.queue.add(
        REENGAGEMENT_JOB_NAME,
        {
          sessionRef: input.sessionRef,
          scenarioCode,
          anchorEventId,
          anchorAt: input.signUpAt,
          workOrderId: input.workOrderId,
          interviewSlotCheck: true,
          ...(input.channelIdentity ? { channelIdentity: input.channelIdentity } : {}),
        },
        {
          jobId,
          delay: Math.max(0, fireAt - Date.now()),
          ...FOLLOW_UP_JOB_OPTIONS,
        },
      );
      this.logger.log(
        `[reengagement] 已排等通知岗面试时间复核 jobId=${jobId} fireAt=${new Date(fireAt).toISOString()}`,
      );
      return { scheduled: true, fireAt, jobId };
    } catch (error) {
      this.logger.error(
        `[reengagement] 等通知岗面试时间复核排程失败 jobId=${jobId}: ${toErrorMessage(error)}`,
      );
      return { scheduled: false, reason: 'enqueue_error', jobId };
    }
  }

  /**
   * 预约刚成功时只持久化工单定位信息。worker 以 Bull 重试查询海绵，拿到实时工单后
   * 再创建正式 delayed job，避免把预约工具入参或尚未同步的本地快照冻结成业务事实。
   */
  async scheduleBookingResolution(
    input: ScheduleBookingResolutionInput,
  ): Promise<ScheduleFollowUpResult> {
    if (!(await this.isEnabled())) return { scheduled: false, reason: 'disabled' };
    const strideScope = await this.senders.forSchedule(input);
    if (!strideScope) return { scheduled: false, reason: 'stride_sender_unavailable' };
    // anchorEventId 必须进幂等键：同一工单后续改约会产生新锚点，需要重新查询并按新时间排程；
    // 若只按 workOrderId 去重，已完成的首次解析任务会吞掉改约后的解析任务。
    const jobId = `${input.sessionRef.sessionId}:${input.scenarioCode}:${input.anchorEventId}:resolve`;
    try {
      await this.queue.add(
        REENGAGEMENT_JOB_NAME,
        {
          strideScope,
          sessionRef: input.sessionRef,
          scenarioCode: input.scenarioCode,
          workOrderId: input.workOrderId,
          anchorEventId: input.anchorEventId,
          anchorAt: input.anchorAt,
          resolveBookingAtFire: true,
          ...(input.channelIdentity ? { channelIdentity: input.channelIdentity } : {}),
        },
        {
          jobId,
          attempts: 6,
          backoff: { type: 'exponential', delay: 10_000 },
          ...retainedJobs(500),
        },
      );
      this.logger.log(`[reengagement] 已排面试排程解析重试 jobId=${jobId}`);
      return { scheduled: true, fireAt: Date.now(), jobId };
    } catch (error) {
      this.logger.error(
        `[reengagement] 面试排程解析任务排程失败 jobId=${jobId}: ${toErrorMessage(error)}`,
      );
      return { scheduled: false, reason: 'booking_resolution_schedule_error', jobId };
    }
  }

  async removePendingJob(
    jobId: string,
    reason?: string,
    beforeAnchorAt?: number,
  ): Promise<boolean> {
    try {
      const job = await this.queue.getJob(jobId);
      if (!job) return false;
      if (beforeAnchorAt != null && job.data.anchorAt > beforeAnchorAt) return false;
      const state = await job.getState();
      if (state === 'stuck' || !PENDING_JOB_STATUSES.includes(state)) {
        this.logger.debug(
          `[reengagement] jobId=${jobId} 当前状态=${state}，不是待触发任务，跳过 superseded 标记`,
        );
        return false;
      }
      await this.removeQueuedJob(job);
      this.trackRemovedPendingJob(job, jobId, undefined, reason ?? 'superseded');
      this.logger.log(
        `[reengagement] 已移除未触发任务 jobId=${jobId}${reason ? ` reason=${reason}` : ''}`,
      );
      return true;
    } catch (error) {
      this.logger.warn(`[reengagement] 移除任务失败 jobId=${jobId}: ${toErrorMessage(error)}`);
      throw error;
    }
  }

  async removeSupersededPendingJobs(input: {
    sessionRef: SessionRef;
    scenarioCode: FollowUpScenarioCode;
    reason?: string;
    beforeAnchorAt?: number;
  }): Promise<number> {
    const scenario = getScenario(input.scenarioCode);
    if (!scenario?.supersedes?.length) return 0;
    let removed = 0;
    for (const targetCode of scenario.supersedes) {
      const target = getScenario(targetCode);
      const anchorEventId = target?.canonicalAnchorEventId;
      if (!anchorEventId) continue;
      const jobId = this.buildJobId(input.sessionRef.sessionId, targetCode, anchorEventId);
      const ok = await this.removePendingJob(
        jobId,
        input.reason ?? `${input.scenarioCode}_supersedes_${targetCode}`,
        input.beforeAnchorAt,
      );
      if (ok) removed += 1;
    }
    // 原锚点 job 在掉线后已完成，真正待发的是同锚点的恢复 job；同样必须被新场景取消。
    const pending = await this.queue.getJobs(PENDING_JOB_STATUSES, 0, -1, true);
    for (const job of pending) {
      if (
        !job?.data?.hostingRecovery ||
        !job.data.sessionRef ||
        job.data.sessionRef.sessionId !== input.sessionRef.sessionId
      )
        continue;
      const target = getScenario(job.data.scenarioCode);
      if (
        !scenario.supersedes.includes(job.data.scenarioCode) ||
        target?.canonicalAnchorEventId !== job.data.anchorEventId ||
        (input.beforeAnchorAt != null && job.data.anchorAt > input.beforeAnchorAt)
      )
        continue;
      await this.removeQueuedJob(job);
      this.trackRemovedPendingJob(
        job,
        String(job.id),
        undefined,
        input.reason ?? `${input.scenarioCode}_supersedes_${job.data.scenarioCode}`,
      );
      removed += 1;
    }
    return removed;
  }

  /**
   * 业务动作已明确使某场景失效时，立即移除该会话下该场景的全部待触发任务。
   * 与 superseded 不同，这里没有新任务替代旧任务，追溯页应显示 stopped。
   */
  async stopPendingJobsForSessionScenario(input: {
    sessionRef: SessionRef;
    scenarioCode: FollowUpScenarioCode;
    reason: string;
    beforeAnchorAt?: number;
  }): Promise<number> {
    let pendingJobs: Array<Job<FollowUpJob> | null> = [];
    try {
      pendingJobs = await this.queue.getJobs(PENDING_JOB_STATUSES, 0, -1, true);
    } catch (error) {
      this.logger.warn(
        `[reengagement] 查询待终止任务失败 sessionId=${input.sessionRef.sessionId} scenario=${input.scenarioCode}: ${toErrorMessage(
          error,
        )}`,
      );
      throw error;
    }

    let removed = 0;
    for (const job of pendingJobs) {
      if (
        !job?.data?.sessionRef ||
        job.data.sessionRef.sessionId !== input.sessionRef.sessionId ||
        job.data.scenarioCode !== input.scenarioCode ||
        (input.beforeAnchorAt != null && job.data.anchorAt > input.beforeAnchorAt)
      ) {
        continue;
      }
      const jobId = String(job.id);
      try {
        await this.removeQueuedJob(job);
        const identity = this.buildIdentityFromJobData(job.data);
        if (identity) {
          this.tracking.trackStoppedBeforeFire(identity, { jobId, reason: input.reason });
        }
        removed += 1;
        this.logger.log(`[reengagement] 已提前终止任务 jobId=${jobId} reason=${input.reason}`);
      } catch (error) {
        this.logger.warn(
          `[reengagement] 提前终止任务失败 jobId=${jobId}: ${toErrorMessage(error)}`,
        );
        throw error;
      }
    }
    return removed;
  }

  private async removeSupersededPendingJobsBeforeEnqueue(
    input: ScheduleFollowUpInput,
    scenario: FollowUpScenario,
    currentJobId: string,
  ): Promise<{ removed: number; blockedByBookingIncomplete: boolean }> {
    let pendingJobs: Array<Job<FollowUpJob> | null> = [];
    try {
      pendingJobs = await this.queue.getJobs(PENDING_JOB_STATUSES, 0, -1, true);
    } catch (error) {
      this.logger.warn(
        `[reengagement] 查询待触发任务失败，跳过旧任务清理 sessionId=${input.sessionRef.sessionId}: ${toErrorMessage(
          error,
        )}`,
      );
      return { removed: 0, blockedByBookingIncomplete: false };
    }

    const blockedByBookingIncomplete = pendingJobs.some(
      (job) =>
        input.scenarioCode !== 'booking_incomplete' &&
        scenario.phase === 'pre_booking' &&
        job?.data?.sessionRef?.sessionId === input.sessionRef.sessionId &&
        job.data.scenarioCode === 'booking_incomplete',
    );
    if (blockedByBookingIncomplete) {
      this.logger.debug(`[reengagement] 收资任务优先，跳过低阶任务 ${currentJobId}`);
      return { removed: 0, blockedByBookingIncomplete: true };
    }

    let removed = 0;
    for (const job of pendingJobs) {
      // Bull 按 ID 列表读取任务期间，任务可能被另一个 worker 移除。
      if (!job?.data?.sessionRef) continue;
      const jobId = String(job.id);
      if (jobId === currentJobId) continue;
      if (!this.shouldRemovePendingJob(input, scenario, job.data)) continue;
      try {
        await this.removeQueuedJob(job);
        this.trackRemovedPendingJob(
          job,
          jobId,
          currentJobId,
          `${input.scenarioCode}_supersedes_pending`,
        );
        removed += 1;
        this.logger.log(`[reengagement] 新任务 ${currentJobId} 已移除旧待触发任务 jobId=${jobId}`);
      } catch (error) {
        this.logger.warn(
          `[reengagement] 移除旧待触发任务失败 jobId=${jobId}: ${toErrorMessage(error)}`,
        );
      }
    }
    return { removed, blockedByBookingIncomplete: false };
  }

  private async removeQueuedJob(job: Job<FollowUpJob>): Promise<void> {
    const recovery = job.data?.hostingRecovery;
    if (recovery) {
      const key = this.buildJobId(
        job.data.sessionRef.sessionId,
        job.data.scenarioCode,
        job.data.anchorEventId,
      );
      await this.ledger.cancelWaitingForHosting(key, recovery.attempt);
    }
    await job.remove();
  }

  private trackRemovedPendingJob(
    job: Job<FollowUpJob>,
    jobId: string,
    supersededByJobId?: string,
    reason?: string,
  ): void {
    const identity = this.buildIdentityFromJobData(job.data);
    if (!identity) return;
    this.tracking.trackSuperseded(identity, { jobId, supersededByJobId, reason });
  }

  private buildIdentityFromJobData(
    jobData: FollowUpJob | undefined,
  ): ReengagementTouchIdentity | null {
    if (!jobData) return null;
    return {
      sessionId: jobData.sessionRef.sessionId,
      userId: jobData.sessionRef.userId,
      corpId: jobData.sessionRef.corpId,
      scenarioCode: jobData.scenarioCode,
      anchorEventId: jobData.anchorEventId,
      anchorAt: jobData.anchorAt,
      ...jobData.channelIdentity,
    };
  }

  private shouldRemovePendingJob(
    input: ScheduleFollowUpInput,
    scenario: FollowUpScenario,
    candidate: FollowUpJob | undefined,
  ): boolean {
    if (!candidate || candidate.sessionRef.sessionId !== input.sessionRef.sessionId) return false;
    const candidateScenario = getScenario(candidate.scenarioCode);
    if (!candidateScenario) return false;

    if (scenario.phase === 'pre_booking') {
      // 收资开始后，候选人可能继续追问已选岗位的薪资、排班或福利。此类释疑产生的
      // 低阶锚点不能覆盖 booking_incomplete；只有新的收资锚点或报名后场景才能收敛它。
      if (
        candidate.scenarioCode === 'booking_incomplete' &&
        input.scenarioCode !== 'booking_incomplete'
      ) {
        return false;
      }
      return candidateScenario.phase === 'pre_booking';
    }

    if (candidateScenario.phase === 'pre_booking') return true;
    // 报名后任务以工单为隔离边界：同一候选人可以同时存在多个有效面试，跨工单
    // 绝不能互相覆盖。同工单的不同场景（提醒/回访）也应并存；只有同工单同场景的
    // 同触达档位的旧任务才是改约前的过期任务，需要由新时间对应的任务替换。
    if (input.workOrderId != null && candidate.workOrderId != null) {
      if (candidate.workOrderId !== input.workOrderId) return false;
      return (
        candidate.scenarioCode === input.scenarioCode &&
        (candidate.touchVariant ?? null) === (input.touchVariant ?? null)
      );
    }

    // 缺少工单身份的存量任务无法安全区分面试，沿用旧行为，由新任务收敛。
    return true;
  }

  private buildJobId(
    sessionId: string,
    scenarioCode: FollowUpScenarioCode,
    anchorEventId: string,
  ): string {
    return `${sessionId}:${scenarioCode}:${anchorEventId}`;
  }
}
