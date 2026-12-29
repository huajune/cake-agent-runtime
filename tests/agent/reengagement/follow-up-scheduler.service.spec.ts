import { FollowUpSchedulerService } from '@agent/reengagement/follow-up-scheduler.service';
import { REENGAGEMENT_JOB_NAME } from '@agent/reengagement/follow-up-scheduler.service';
import type { ReengagementSessionState } from '@memory/recall.types';

const sessionRef = { corpId: 'corp-1', userId: 'user-1', sessionId: 'sess-1' };

const baseState = (over: Partial<ReengagementSessionState> = {}): ReengagementSessionState => ({
  collectedFields: {},
  recalledJobIds: new Set<number>(),
  hardConstraints: [],
  presentedStores: [],
  stage: null,
  ...over,
});

describe('FollowUpSchedulerService', () => {
  interface FakePendingJob {
    id: string;
    data: unknown;
    getState: () => Promise<string>;
    remove: jest.Mock;
  }

  let queue: { add: jest.Mock; getJob: jest.Mock; getJobs: jest.Mock };
  let systemConfig: { getAgentReplyConfig: jest.Mock };
  let tracking: Record<string, jest.Mock>;
  let ledger: { cancelWaitingForHosting: jest.Mock };
  const forSchedule = jest.fn();
  let service: FollowUpSchedulerService;

  beforeEach(() => {
    queue = {
      add: jest.fn().mockResolvedValue(undefined),
      getJob: jest.fn().mockResolvedValue(null),
      getJobs: jest.fn().mockResolvedValue([]),
    };
    systemConfig = {
      getAgentReplyConfig: jest.fn().mockResolvedValue({ reengagementEnabled: true }),
    };
    tracking = {
      trackScheduled: jest.fn(),
      trackScheduleSkipped: jest.fn(),
      trackScheduleError: jest.fn(),
      trackSuperseded: jest.fn(),
      trackStoppedBeforeFire: jest.fn(),
    };
    ledger = { cancelWaitingForHosting: jest.fn().mockResolvedValue(undefined) };
    forSchedule.mockResolvedValue({
      imBotId: 'qa-bot',
      platformId: 'qa-bot',
      tenantId: 'qa-tenant',
      revision: 1,
      groupId: 'group',
    });
    service = new FollowUpSchedulerService(
      queue as never,
      systemConfig as never,
      tracking as never,
      ledger as never,
      { forSchedule } as never,
    );
  });

  const installRealPendingQueueSemantics = (): FakePendingJob[] => {
    const pending: FakePendingJob[] = [];
    queue.add.mockImplementation((_name: string, data: unknown, opts: { jobId: string }) => {
      pending.push({
        id: opts.jobId,
        data,
        getState: () => Promise.resolve('delayed'),
        remove: jest.fn().mockImplementation(() => {
          const index = pending.findIndex((job) => job.id === opts.jobId);
          if (index >= 0) pending.splice(index, 1);
          return Promise.resolve();
        }),
      });
      return Promise.resolve();
    });
    queue.getJobs.mockImplementation(() => Promise.resolve([...pending]));
    return pending;
  };

  it('A、C 进入队列，PeaShot、已停托或无授权的 B 没有触达或预约重排任务', async () => {
    for (const botImId of ['A', 'B', 'C']) {
      forSchedule.mockResolvedValueOnce(
        botImId === 'B'
          ? undefined
          : {
              imBotId: botImId,
              platformId: botImId,
              tenantId: 'qa-tenant',
              groupId: 'g',
              revision: 1,
            },
      );
      await service.scheduleFollowUp({
        sessionRef,
        scenarioCode: 'opening_no_reply',
        anchorEventId: 'evt-' + botImId,
        anchorAt: Date.UTC(2026, 5, 24, 2),
        channelIdentity: { botImId },
      });
    }
    forSchedule.mockResolvedValueOnce(undefined);
    await service.scheduleBookingResolution({
      sessionRef,
      scenarioCode: 'interview_reminder',
      workOrderId: 1,
      anchorEventId: 'book',
      anchorAt: Date.now(),
      channelIdentity: { botImId: 'B' },
    });
    expect(queue.add.mock.calls.map(([, data]) => data.strideScope.imBotId)).toEqual(['A', 'C']);
  });
  it('does not schedule when reengagement is disabled', async () => {
    systemConfig.getAgentReplyConfig.mockResolvedValue({ reengagementEnabled: false });

    const result = await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'opening_no_reply',
      anchorEventId: 'evt-1',
      anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
    });

    expect(result).toEqual({ scheduled: false, reason: 'disabled' });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('原锚点任务已完成后，仍取消被新场景替代的离线恢复任务', async () => {
    const remove = jest.fn().mockResolvedValue(undefined);
    queue.getJobs.mockResolvedValue([
      {
        id: 'sess-1:opening_no_reply:opening:hosting-recovery:2',
        data: {
          sessionRef,
          scenarioCode: 'opening_no_reply',
          anchorEventId: 'opening',
          anchorAt: 1000,
          hostingRecovery: { firstDeferredAt: 1000, attempt: 2 },
        },
        remove,
      },
    ]);
    const removed = await service.removeSupersededPendingJobs({
      sessionRef,
      scenarioCode: 'address_missing',
    });
    expect(removed).toBe(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(ledger.cancelWaitingForHosting).toHaveBeenCalledWith(
      'sess-1:opening_no_reply:opening',
      2,
    );
    expect(tracking.trackSuperseded).toHaveBeenCalled();
  });

 it('does not schedule unknown scenarios', async () => {
    const result = await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'not-real' as never,
      anchorEventId: 'evt-1',
      anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
    });

    expect(result).toEqual({ scheduled: false, reason: 'unknown_scenario' });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('passes the store invite escalation marker through the Bull payload', async () => {
    await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'store_presented_no_reply',
      anchorEventId: 'evt-store-2',
      anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
      state: baseState({ presentedStores: [{ jobId: 519709 }] }),
      escalateToGroupInvite: true,
    });

    expect(queue.add).toHaveBeenCalledWith(
      REENGAGEMENT_JOB_NAME,
      expect.objectContaining({
        scenarioCode: 'store_presented_no_reply',
        escalateToGroupInvite: true,
      }),
      expect.any(Object),
    );
  });

  it('removes all pending store follow-ups for the session and tracks them as stopped', async () => {
    const removeMatching = jest.fn().mockResolvedValue(undefined);
    const removeOtherScenario = jest.fn().mockResolvedValue(undefined);
    const removeOtherSession = jest.fn().mockResolvedValue(undefined);
    queue.getJobs.mockResolvedValue([
      null,
      { id: 'expired', data: undefined },
      { id: 'missing-session', data: {} },
      {
        id: 'store-job-1',
        data: {
          sessionRef,
          scenarioCode: 'store_presented_no_reply',
          anchorEventId: 'msg-1:store_presented',
          anchorAt: 1000,
        },
        remove: removeMatching,
      },
      {
        id: 'opening-job-1',
        data: {
          sessionRef,
          scenarioCode: 'opening_no_reply',
          anchorEventId: 'opening',
          anchorAt: 1000,
        },
        remove: removeOtherScenario,
      },
      {
        id: 'store-job-2',
        data: {
          sessionRef: { ...sessionRef, sessionId: 'sess-2' },
          scenarioCode: 'store_presented_no_reply',
          anchorEventId: 'msg-2:store_presented',
          anchorAt: 1000,
        },
        remove: removeOtherSession,
      },
    ]);

    const removed = await service.stopPendingJobsForSessionScenario({
      sessionRef,
      scenarioCode: 'store_presented_no_reply',
      reason: 'candidate_invited_to_group',
    });

    expect(removed).toBe(1);
    expect(removeMatching).toHaveBeenCalled();
    expect(removeOtherScenario).not.toHaveBeenCalled();
    expect(removeOtherSession).not.toHaveBeenCalled();
    expect(tracking.trackStoppedBeforeFire).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-1',
        scenarioCode: 'store_presented_no_reply',
      }),
      { jobId: 'store-job-1', reason: 'candidate_invited_to_group' },
    );
  });

  it('prechecks stop conditions when state is supplied', async () => {
    const anchorAt = 1000;

    const result = await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'opening_no_reply',
      anchorEventId: 'evt-1',
      anchorAt,
      state: baseState({ lastCandidateMessageAt: anchorAt + 1 }),
    });

    expect(result).toEqual({ scheduled: false, reason: 'candidate_replied_after_anchor' });
    expect(queue.add).not.toHaveBeenCalled();
  });

 it('does not schedule post-booking follow-ups without an interview time', async () => {
    const anchorAt = Date.UTC(2026, 5, 24, 2, 0, 0);

    const result = await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'interview_reminder',
      anchorEventId: 'evt-1',
      anchorAt,
      state: baseState({ terminal: 'booked' }),
      workOrderId: 123,
    });

    expect(result).toEqual({ scheduled: false, reason: 'missing_interview_time' });
    expect(queue.add).not.toHaveBeenCalled();
    expect(tracking.trackScheduleSkipped).toHaveBeenCalledWith(
      expect.objectContaining({ scenarioCode: 'interview_reminder' }),
      'missing_interview_time',
    );
  });

  it('schedules the onboarding check exactly 48 hours after a sent touch', async () => {
    const now = Date.UTC(2026, 7, 20, 10, 0, 0);
    jest.spyOn(Date, 'now').mockReturnValue(now);

    const result = await service.scheduleOnboardingCheck({
      sessionRef,
      workOrderId: 901,
      anchorAt: now,
      channelIdentity: { botImId: 'bot-1' },
    });

    expect(result).toEqual({
      scheduled: true,
      fireAt: now + 48 * 60 * 60_000,
      jobId: 'sess-1:post_interview_onboarding:wo901:onboarding_check',
    });
    expect(queue.add).toHaveBeenCalledWith(
      REENGAGEMENT_JOB_NAME,
      {
        sessionRef,
        scenarioCode: 'post_interview_onboarding',
        anchorEventId: 'wo901:onboarding_check',
        anchorAt: now,
        workOrderId: 901,
        onboardingCheck: true,
        channelIdentity: { botImId: 'bot-1' },
      },
      expect.objectContaining({
        jobId: 'sess-1:post_interview_onboarding:wo901:onboarding_check',
        delay: 48 * 60 * 60_000,
      }),
    );
  });

  describe('scheduleInterviewSlotCheck（等通知岗满 3 天复核）', () => {
    it('schedules the check 3 days after signup with a stable per-work-order job id', async () => {
      const now = Date.UTC(2026, 5, 24, 2, 30, 0);
      const signUpAt = Date.UTC(2026, 5, 24, 2, 0, 0);
      jest.spyOn(Date, 'now').mockReturnValue(now);

      const result = await service.scheduleInterviewSlotCheck({
        sessionRef,
        workOrderId: 555,
        signUpAt,
        channelIdentity: { botImId: 'bot-1' },
      });

      expect(result).toEqual({
        scheduled: true,
        fireAt: signUpAt + 3 * 24 * 60 * 60_000,
        jobId: 'sess-1:interview_reminder:wo555:interview_slot_check',
      });
      expect(queue.add).toHaveBeenCalledWith(
        REENGAGEMENT_JOB_NAME,
        {
          sessionRef,
          scenarioCode: 'interview_reminder',
          anchorEventId: 'wo555:interview_slot_check',
          anchorAt: signUpAt,
          workOrderId: 555,
          interviewSlotCheck: true,
          channelIdentity: { botImId: 'bot-1' },
        },
        expect.objectContaining({
          jobId: 'sess-1:interview_reminder:wo555:interview_slot_check',
          delay: 3 * 24 * 60 * 60_000 - 30 * 60_000,
        }),
      );
      // 复核不是候选人触达，不落 scheduled 追溯行
      expect(tracking.trackScheduled).not.toHaveBeenCalled();
    });

    it('dedupes on an existing job and respects the master switch', async () => {
      const now = Date.UTC(2026, 5, 24, 2, 30, 0);
      jest.spyOn(Date, 'now').mockReturnValue(now);
      queue.getJob.mockResolvedValueOnce({ id: 'existing' });
      await expect(
        service.scheduleInterviewSlotCheck({ sessionRef, workOrderId: 555, signUpAt: now }),
      ).resolves.toEqual({
        scheduled: false,
        reason: 'duplicate_job',
        jobId: 'sess-1:interview_reminder:wo555:interview_slot_check',
      });
      expect(queue.add).not.toHaveBeenCalled();

      systemConfig.getAgentReplyConfig.mockResolvedValue({ reengagementEnabled: false });
      await expect(
        service.scheduleInterviewSlotCheck({ sessionRef, workOrderId: 556, signUpAt: now }),
      ).resolves.toEqual({ scheduled: false, reason: 'disabled' });
    });

    it('历史单（报名距今 > 3 天 + 24h 宽限）不补排：只记 slot_check_skipped_stale 观测，不占 Bull 任务', async () => {
      const now = Date.UTC(2026, 5, 24, 2, 30, 0);
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const staleSignUpAt = now - 4 * 24 * 60 * 60_000 - 60_000;

      await expect(
        service.scheduleInterviewSlotCheck({
          sessionRef,
          workOrderId: 557,
          signUpAt: staleSignUpAt,
          channelIdentity: { botImId: 'bot-1' },
        }),
      ).resolves.toEqual({ scheduled: false, reason: 'slot_check_skipped_stale' });
      expect(queue.getJob).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
      expect(tracking.trackScheduleSkipped).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sess-1',
          scenarioCode: 'interview_reminder',
          anchorEventId: 'wo557:interview_slot_check',
          anchorAt: staleSignUpAt,
          botImId: 'bot-1',
        }),
        'slot_check_skipped_stale',
      );

      // 宽限内（报名 3 天 + 23 小时）照排
      const withinGrace = now - 3 * 24 * 60 * 60_000 - 23 * 60 * 60_000;
      await expect(
        service.scheduleInterviewSlotCheck({ sessionRef, workOrderId: 558, signUpAt: withinGrace }),
      ).resolves.toMatchObject({ scheduled: true });
      expect(queue.add).toHaveBeenCalledWith(
        REENGAGEMENT_JOB_NAME,
        expect.objectContaining({ workOrderId: 558, interviewSlotCheck: true }),
        expect.objectContaining({ delay: 0 }),
      );
    });
  });

  it('enqueues a delayed follow-up with deterministic job id', async () => {
    const now = Date.UTC(2026, 5, 24, 2, 0, 0);
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const anchorAt = now;

    const result = await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'opening_no_reply',
      anchorEventId: 'evt-1',
      anchorAt,
      state: baseState(),
    });

    const expectedFireAt = anchorAt + 15 * 60_000;
    expect(result).toEqual({
      scheduled: true,
      fireAt: expectedFireAt,
      jobId: 'sess-1:opening_no_reply:evt-1',
    });
    expect(queue.add).toHaveBeenCalledWith(
      REENGAGEMENT_JOB_NAME,
      {
        strideScope: expect.objectContaining({ tenantId: 'qa-tenant', revision: 1 }),
        sessionRef,
        scenarioCode: 'opening_no_reply',
        anchorEventId: 'evt-1',
        anchorAt,
      },
      expect.objectContaining({
        jobId: 'sess-1:opening_no_reply:evt-1',
        delay: 15 * 60_000,
      }),
    );
    // 无存量任务：排程 + 底账落库都发生
    expect(tracking.trackScheduled).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-1', scenarioCode: 'opening_no_reply' }),
      'sess-1:opening_no_reply:evt-1',
      expectedFireAt,
    );
  });

  it('does not freeze interview facts in a formal post-booking job payload', async () => {
    const now = Date.UTC(2026, 5, 24, 2, 0, 0);
    const interviewAt = Date.UTC(2026, 5, 25, 6, 0, 0);
    jest.spyOn(Date, 'now').mockReturnValue(now);

    await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'interview_reminder',
      anchorEventId: 'wo555:live',
      anchorAt: now,
      state: baseState({ terminal: 'booked', interviewAt } as never),
      workOrderId: 555,
      expectedInterviewAt: interviewAt,
    });

    const payload = queue.add.mock.calls[0][1];
    expect(payload).toEqual(
      expect.objectContaining({ scenarioCode: 'interview_reminder', workOrderId: 555 }),
    );
    expect(payload).not.toHaveProperty('expectedInterviewAt');
    expect(payload).not.toHaveProperty('interviewType');
  });

  it('enqueues a retryable Sponge resolution job containing only stable booking identity', async () => {
    const anchorAt = Date.UTC(2026, 5, 24, 2, 0, 0);

    const result = await service.scheduleBookingResolution({
      sessionRef,
      scenarioCode: 'interview_reminder',
      workOrderId: 555,
      anchorEventId: 'trace-1:booking_succeeded:interview_reminder',
      anchorAt,
      channelIdentity: { botImId: 'bot-1' },
    });

    expect(result.scheduled).toBe(true);
    expect(queue.add).toHaveBeenCalledWith(
      REENGAGEMENT_JOB_NAME,
      {
        strideScope: expect.objectContaining({ tenantId: 'qa-tenant', revision: 1 }),
        sessionRef,
        scenarioCode: 'interview_reminder',
        workOrderId: 555,
        anchorEventId: 'trace-1:booking_succeeded:interview_reminder',
        anchorAt,
        resolveBookingAtFire: true,
        channelIdentity: { botImId: 'bot-1' },
      },
      expect.objectContaining({
        jobId: 'sess-1:interview_reminder:trace-1:booking_succeeded:interview_reminder:resolve',
        attempts: 6,
        backoff: { type: 'exponential', delay: 10_000 },
      }),
    );
  });

  it('skips both enqueue and ledger write when the same jobId already exists', async () => {
    // Bull 同 jobId add 是静默 no-op；若仍 trackScheduled 会把底账 fire_at
    // 覆写成一个不会触发的幽灵时间（已完成任务上 status=sent 却挂未来 fire_at）
    queue.getJob.mockResolvedValue({ id: 'sess-1:opening_no_reply:evt-1' });

    const result = await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'opening_no_reply',
      anchorEventId: 'evt-1',
      anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
      state: baseState(),
    });

    expect(result).toEqual({
      scheduled: false,
      reason: 'duplicate_job',
      jobId: 'sess-1:opening_no_reply:evt-1',
    });
    expect(queue.add).not.toHaveBeenCalled();
    expect(tracking.trackScheduled).not.toHaveBeenCalled();
    expect(queue.getJobs).not.toHaveBeenCalled();
  });

  it('falls back to Bull-level dedup when the existing-job lookup fails', async () => {
    queue.getJob.mockRejectedValue(new Error('redis down'));

    const result = await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'opening_no_reply',
      anchorEventId: 'evt-1',
      anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
      state: baseState(),
    });

    expect(result.scheduled).toBe(true);
    expect(queue.add).toHaveBeenCalled();
    expect(tracking.trackScheduled).toHaveBeenCalled();
  });

  it('removes older pending pre-booking jobs for the same session before enqueueing a new pre-booking job', async () => {
    const now = Date.UTC(2026, 5, 24, 2, 0, 0);
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const removeOldOpening = jest.fn().mockResolvedValue(undefined);
    const removeOldStore = jest.fn().mockResolvedValue(undefined);
    const removeOtherSession = jest.fn().mockResolvedValue(undefined);
    const removePostBooking = jest.fn().mockResolvedValue(undefined);
    queue.getJobs.mockResolvedValue([
      null,
      { id: 'expired', data: undefined },
      { id: 'missing-session', data: {} },
      {
        id: 'sess-1:opening_no_reply:opening',
        data: {
          sessionRef,
          scenarioCode: 'opening_no_reply',
          anchorEventId: 'opening',
          anchorAt: now,
        },
        remove: removeOldOpening,
      },
      {
        id: 'sess-1:store_presented_no_reply:msg-1:store_presented',
        data: {
          sessionRef,
          scenarioCode: 'store_presented_no_reply',
          anchorEventId: 'msg-1:store_presented',
          anchorAt: now,
        },
        remove: removeOldStore,
      },
      {
        id: 'sess-2:opening_no_reply:opening',
        data: {
          sessionRef: { ...sessionRef, sessionId: 'sess-2' },
          scenarioCode: 'opening_no_reply',
          anchorEventId: 'opening',
          anchorAt: now,
        },
        remove: removeOtherSession,
      },
      {
        id: 'sess-1:interview_reminder:wo1',
        data: {
          sessionRef,
          scenarioCode: 'interview_reminder',
          anchorEventId: 'wo1',
          anchorAt: now,
          workOrderId: 1,
          expectedInterviewAt: now + 3 * 60 * 60_000,
        },
        remove: removePostBooking,
      },
    ]);

    await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'booking_incomplete',
      anchorEventId: 'msg-2:collection_started',
      anchorAt: now,
      state: baseState({ collectedFields: { name: '张三' } as never }),
    });

    expect(removeOldOpening).toHaveBeenCalled();
    expect(removeOldStore).toHaveBeenCalled();
    expect(removeOtherSession).not.toHaveBeenCalled();
    expect(removePostBooking).not.toHaveBeenCalled();
    expect(tracking.trackSuperseded).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-1',
        scenarioCode: 'opening_no_reply',
        anchorEventId: 'opening',
      }),
      expect.objectContaining({
        jobId: 'sess-1:opening_no_reply:opening',
        supersededByJobId: 'sess-1:booking_incomplete:msg-2:collection_started',
      }),
    );
    expect(queue.add).toHaveBeenCalled();
  });

  it('keeps a pending collection follow-up when a store follow-up is scheduled later', async () => {
    const now = Date.UTC(2026, 6, 14, 4, 28, 0);
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const keepCollection = jest.fn().mockResolvedValue(undefined);
    queue.getJobs.mockResolvedValue([
      {
        id: 'sess-1:booking_incomplete:msg-1:collection_started',
        data: {
          sessionRef,
          scenarioCode: 'booking_incomplete',
          anchorEventId: 'msg-1:collection_started',
          anchorAt: now - 10 * 60_000,
        },
        remove: keepCollection,
      },
    ]);

    const result = await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'store_presented_no_reply',
      anchorEventId: 'msg-2:store_presented',
      anchorAt: now,
      state: baseState({ presentedStores: [{ jobId: 528538 }] }),
    });

    expect(keepCollection).not.toHaveBeenCalled();
    expect(tracking.trackSuperseded).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    expect(result).toEqual({
      scheduled: false,
      reason: 'dominated_by_booking_incomplete',
      jobId: 'sess-1:store_presented_no_reply:msg-2:store_presented',
    });
    expect(tracking.trackScheduleSkipped).toHaveBeenCalledWith(
      expect.objectContaining({ scenarioCode: 'store_presented_no_reply' }),
      'dominated_by_booking_incomplete',
    );
  });

  it('isolates concurrent post-booking jobs by work order and replaces only the same scenario', async () => {
    const now = Date.UTC(2026, 5, 24, 2, 0, 0);
    const interviewAt = now + 4 * 60 * 60_000;
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const removePreBooking = jest.fn().mockResolvedValue(undefined);
    const keepOtherBooking = jest.fn().mockResolvedValue(undefined);
    const removeOldSameScenario = jest.fn().mockResolvedValue(undefined);
    const keepSameBookingSibling = jest.fn().mockResolvedValue(undefined);
    queue.getJobs.mockResolvedValue([
      {
        id: 'sess-1:opening_no_reply:opening',
        data: {
          sessionRef,
          scenarioCode: 'opening_no_reply',
          anchorEventId: 'opening',
          anchorAt: now,
        },
        remove: removePreBooking,
      },
      {
        id: 'sess-1:interview_reminder:wo1',
        data: {
          sessionRef,
          scenarioCode: 'interview_reminder',
          anchorEventId: 'wo1',
          anchorAt: now,
          workOrderId: 1,
          expectedInterviewAt: now + 2 * 60 * 60_000,
        },
        remove: keepOtherBooking,
      },
      {
        id: 'sess-1:interview_reminder:wo2-old-time',
        data: {
          sessionRef,
          scenarioCode: 'interview_reminder',
          anchorEventId: 'wo2-old-time',
          anchorAt: now,
          workOrderId: 2,
        },
        remove: removeOldSameScenario,
      },
      {
        id: 'sess-1:post_interview_followup:wo2',
        data: {
          sessionRef,
          scenarioCode: 'post_interview_followup',
          anchorEventId: 'wo2',
          anchorAt: now,
          workOrderId: 2,
          expectedInterviewAt: interviewAt,
        },
        remove: keepSameBookingSibling,
      },
    ]);

    await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'interview_reminder',
      anchorEventId: 'wo2',
      anchorAt: now,
      state: baseState({ terminal: 'booked', interviewAt } as never),
      workOrderId: 2,
      expectedInterviewAt: interviewAt,
    });

    expect(removePreBooking).toHaveBeenCalled();
    expect(keepOtherBooking).not.toHaveBeenCalled();
    expect(removeOldSameScenario).toHaveBeenCalled();
    expect(keepSameBookingSibling).not.toHaveBeenCalled();
    expect(tracking.trackSuperseded).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-1',
        scenarioCode: 'interview_reminder',
        anchorEventId: 'wo2-old-time',
      }),
      expect.objectContaining({
        jobId: 'sess-1:interview_reminder:wo2-old-time',
        supersededByJobId: 'sess-1:interview_reminder:wo2',
      }),
    );
    expect(queue.add).toHaveBeenCalled();
  });

  it('d2 确认档排程不移除同工单到场档（真实队列语义）', async () => {
    const pending = installRealPendingQueueSemantics();
    const anchorAt = Date.now();
    const interviewAt = anchorAt + 5 * 24 * 60 * 60_000;
    const state = baseState({ terminal: 'booked', interviewAt } as never);

    await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'interview_reminder',
      anchorEventId: `wo901:iv${interviewAt}:interview_reminder`,
      anchorAt,
      state,
      workOrderId: 901,
    });
    await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'interview_reminder',
      anchorEventId: `wo901:iv${interviewAt}:interview_reminder:d2`,
      anchorAt,
      state,
      workOrderId: 901,
      touchVariant: 'd2_confirm',
    });

    expect(pending.map((job) => job.id)).toHaveLength(2);
    expect(tracking.trackSuperseded).not.toHaveBeenCalled();
  });

  it('同工单同场景同变体的新任务仍替换旧任务', async () => {
    const pending = installRealPendingQueueSemantics();
    const anchorAt = Date.now();
    const interviewAt = anchorAt + 5 * 24 * 60 * 60_000;
    const state = baseState({ terminal: 'booked', interviewAt } as never);

    await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'interview_reminder',
      anchorEventId: `wo901:iv${interviewAt}:interview_reminder:old:d2`,
      anchorAt,
      state,
      workOrderId: 901,
      touchVariant: 'd2_confirm',
    });
    await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'interview_reminder',
      anchorEventId: `wo901:iv${interviewAt}:interview_reminder:new:d2`,
      anchorAt,
      state,
      workOrderId: 901,
      touchVariant: 'd2_confirm',
    });

    expect(pending.map((job) => job.id)).toEqual([
      `sess-1:interview_reminder:wo901:iv${interviewAt}:interview_reminder:new:d2`,
    ]);
    expect(tracking.trackSuperseded).toHaveBeenCalledTimes(1);
  });

  it('同工单不同报名后场景保持并存', async () => {
    const pending = installRealPendingQueueSemantics();
    const anchorAt = Date.now();
    const interviewAt = anchorAt + 5 * 24 * 60 * 60_000;
    const state = baseState({ terminal: 'booked', interviewAt } as never);

    await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'interview_reminder',
      anchorEventId: `wo901:iv${interviewAt}:interview_reminder`,
      anchorAt,
      state,
      workOrderId: 901,
    });
    await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'post_interview_followup',
      anchorEventId: `wo901:iv${interviewAt}:post_interview_followup`,
      anchorAt,
      state,
      workOrderId: 901,
    });

    expect(pending.map((job) => job.id)).toHaveLength(2);
    expect(tracking.trackSuperseded).not.toHaveBeenCalled();
  });

  it('removes a pending job by id for scenario mutual exclusion', async () => {
    const remove = jest.fn().mockResolvedValue(undefined);
    queue.getJob.mockResolvedValue({
      id: 'sess-1:opening_no_reply:opening',
      data: {
        sessionRef,
        scenarioCode: 'opening_no_reply',
        anchorEventId: 'opening',
        anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
      },
      getState: jest.fn().mockResolvedValue('delayed'),
      remove,
    });

    await expect(
      service.removePendingJob(
        'sess-1:opening_no_reply:opening',
        'address_missing_supersedes_opening_no_reply',
      ),
    ).resolves.toBe(true);

    expect(queue.getJob).toHaveBeenCalledWith('sess-1:opening_no_reply:opening');
    expect(remove).toHaveBeenCalled();
    expect(tracking.trackSuperseded).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-1',
        scenarioCode: 'opening_no_reply',
        anchorEventId: 'opening',
      }),
      expect.objectContaining({
        jobId: 'sess-1:opening_no_reply:opening',
        reason: 'address_missing_supersedes_opening_no_reply',
      }),
    );
  });

  it('removes superseded pending jobs through scenario registry contracts', async () => {
    const remove = jest.fn().mockResolvedValue(undefined);
    queue.getJob.mockResolvedValue({
      id: 'sess-1:opening_no_reply:opening',
      data: {
        sessionRef,
        scenarioCode: 'opening_no_reply',
        anchorEventId: 'opening',
        anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
      },
      getState: jest.fn().mockResolvedValue('waiting'),
      remove,
    });

    await expect(
      service.removeSupersededPendingJobs({
        sessionRef,
        scenarioCode: 'address_missing',
        reason: 'address_missing_supersedes_opening_no_reply',
      }),
    ).resolves.toBe(1);

    expect(queue.getJob).toHaveBeenCalledWith('sess-1:opening_no_reply:opening');
    expect(remove).toHaveBeenCalled();
  });

  it('does not mark an already completed job as superseded', async () => {
    const remove = jest.fn().mockResolvedValue(undefined);
    queue.getJob.mockResolvedValue({
      id: 'sess-1:opening_no_reply:opening',
      data: {
        sessionRef,
        scenarioCode: 'opening_no_reply',
        anchorEventId: 'opening',
        anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
      },
      getState: jest.fn().mockResolvedValue('completed'),
      remove,
    });

    await expect(
      service.removePendingJob(
        'sess-1:opening_no_reply:opening',
        'address_missing_supersedes_opening_no_reply',
      ),
    ).resolves.toBe(false);

    expect(remove).not.toHaveBeenCalled();
    expect(tracking.trackSuperseded).not.toHaveBeenCalled();
  });

  it('returns false when there is no pending job to remove', async () => {
    queue.getJob.mockResolvedValue(null);

    await expect(service.removePendingJob('missing-job')).resolves.toBe(false);
  });

  it('uses a fresh empty state when state is omitted', async () => {
    const now = Date.UTC(2026, 5, 24, 2, 0, 0);
    jest.spyOn(Date, 'now').mockReturnValue(now);

    await service.scheduleFollowUp({
      sessionRef,
      scenarioCode: 'booking_incomplete',
      anchorEventId: 'evt-1',
      anchorAt: now,
    });
    await service.scheduleFollowUp({
      sessionRef: { ...sessionRef, sessionId: 'sess-2' },
      scenarioCode: 'booking_incomplete',
      anchorEventId: 'evt-2',
      anchorAt: now,
    });

    expect(queue.add).toHaveBeenCalledTimes(2);
    expect(queue.add.mock.calls[0][2]).toEqual(expect.objectContaining({ delay: 30 * 60_000 }));
    expect(queue.add.mock.calls[1][2]).toEqual(expect.objectContaining({ delay: 30 * 60_000 }));
  });
});
