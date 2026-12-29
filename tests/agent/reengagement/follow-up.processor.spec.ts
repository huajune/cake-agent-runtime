import { captureProviderFetch } from '@observability/context/model-invocations';
import { FollowUpProcessor } from '@agent/reengagement/follow-up.processor';
import {
  REENGAGEMENT_JOB_NAME,
  type FollowUpJob,
} from '@agent/reengagement/follow-up-scheduler.service';
import type { Job } from 'bull';
import type { ReengagementSessionState } from '@memory/recall.types';
import { CandidateProgressService } from '@biz/candidate-progress/services/candidate-progress.service';
import { DeliveryFailureError } from '@channels/gateway/contracts';
import { ReengagementHostingRecoveryService } from '@agent/reengagement/hosting-recovery.service';
import { ActionPermitService } from '@biz/action-permit/services/action-permit.service';

const sessionRef = { corpId: 'corp-1', userId: 'user-1', sessionId: 'sess-1' };

const baseState = (over: Partial<ReengagementSessionState> = {}): ReengagementSessionState => ({
  collectedFields: {},
  recalledJobIds: new Set<number>(),
  hardConstraints: [],
  presentedStores: [],
  stage: null,
  ...over,
});

const makeJob = (over: Partial<Record<string, unknown>> = {}) => {
  const job = {
    id: 'job-1',
    data: {
      sessionRef,
      scenarioCode: 'opening_no_reply',
      anchorEventId: 'evt-1',
      anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
    },
    ...over,
    update: jest.fn(async (data: FollowUpJob) => {
      job.data = data;
    }),
  };
  return job as never;
};

const asExecution = (outcome: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  outcome,
  agentRequest: { type: 'test-reengagement-agent' },
  aiStartAt: Date.UTC(2026, 5, 24, 2, 0, 0),
  aiEndAt: Date.UTC(2026, 5, 24, 2, 0, 1),
  ...over,
});

describe('FollowUpProcessor', () => {
  const resolve = jest.fn(),
    target = jest.fn();
  let queue: { process: jest.Mock; add: jest.Mock };
  let session: { getReengagementState: jest.Mock; getSessionState: jest.Mock };
  let reengagementAgent: { compose: jest.Mock };
  let touchLedger: {
    isOverFrequencyLimit: jest.Mock;
    isInSessionTouchCooldown: jest.Mock;
    releaseUnsent: jest.Mock;
    reserve: jest.Mock;
    markDeliveryAttempted: jest.Mock;
    markWaitingForHosting: jest.Mock;
    markSent: jest.Mock;
    markFailedOrUnknown: jest.Mock;
    acquireOnce: jest.Mock;
  };
  let systemConfig: { getAgentReplyConfig: jest.Mock };
  let tracking: Record<string, jest.Mock>;
  let messageTracking: { recordProactiveTurn: jest.Mock };
  let tenants: { resolve: jest.Mock; historicalBot: jest.Mock };
  let chatSession: { getChatHistory: jest.Mock; getLatestCandidateMessage: jest.Mock };
  let messageProcessing: { getLatestReceivedAtByChatId: jest.Mock };
  let sponge: {
    getWorkOrderById: jest.Mock;
    fetchJobs: jest.Mock;
  };
  let longTerm: { getActiveBookings: jest.Mock };
  let scheduler: {
    scheduleFollowUp: jest.Mock;
    scheduleOnboardingCheck: jest.Mock;
    scheduleInterviewSlotCheck: jest.Mock;
    stopPendingJobsForSessionScenario: jest.Mock;
  };
  let groupInvite: { invite: jest.Mock };
  let handoffRecorder: { record: jest.Mock };
  let handoffNotifier: { notify: jest.Mock };
  let configService: { get: jest.Mock };
  let actionPermit: { evaluate: jest.Mock };
  let candidateProgress: { read: jest.Mock };
  let hostingRecovery: {
    continuePending: jest.Mock;
    deferIfUnavailable: jest.Mock;
    defer: jest.Mock;
  };
  let delivery: {
    deliver: jest.Mock;
  };
  let requestContext: { get: jest.Mock; run: jest.Mock };

  beforeEach(() => {
    target.mockReset();
    resolve.mockReset();
    resolve.mockResolvedValue({ imBotId: 'qa-bot', revision: 1 });
    target.mockResolvedValue({ imBotId: 'qa-bot', imContactId: 'native' });
    jest.useRealTimers();
    tenants = {
      resolve: jest.fn().mockResolvedValue(['qa-tenant']),
      historicalBot: jest.fn().mockResolvedValue('qa-bot'),
    };
    actionPermit = { evaluate: jest.fn().mockResolvedValue({ allowed: true }) };
    candidateProgress = { read: jest.fn().mockResolvedValue({ active: 'unknown' }) };
    hostingRecovery = {
      continuePending: jest.fn().mockResolvedValue(false),
      deferIfUnavailable: jest.fn().mockResolvedValue(false),
      defer: jest.fn().mockResolvedValue(undefined),
    };
    requestContext = {
      get: jest.fn().mockReturnValue({}),
      run: jest.fn((_ctx: unknown, fn: () => unknown) => fn()),
    };

    queue = { process: jest.fn(), add: jest.fn().mockResolvedValue(undefined) };
    session = {
      getReengagementState: jest.fn().mockResolvedValue(baseState()),
      getSessionState: jest.fn().mockResolvedValue({ facts: null }),
    };
    reengagementAgent = {
      compose: jest.fn().mockResolvedValue(
        asExecution({
          kind: 'reply',
          reply: { text: '还在考虑吗？' },
          generatedText: '还在考虑吗？',
          toolCalls: [],
          scenarioCode: 'opening_no_reply',
          agentSteps: [],
        }),
      ),
    };
    touchLedger = {
      isOverFrequencyLimit: jest.fn().mockResolvedValue(false),
      isInSessionTouchCooldown: jest.fn().mockResolvedValue(false),
      releaseUnsent: jest.fn(),
      reserve: jest.fn().mockResolvedValue('reserved'),
      markDeliveryAttempted: jest.fn().mockResolvedValue(undefined),
      markWaitingForHosting: jest.fn().mockResolvedValue(true),
      markSent: jest.fn().mockResolvedValue(undefined),
      markFailedOrUnknown: jest.fn().mockResolvedValue(undefined),
      acquireOnce: jest.fn().mockResolvedValue(true),
    };
    systemConfig = {
      getAgentReplyConfig: jest
        .fn()
        .mockResolvedValue({ reengagementEnabled: true, reengagementShadow: true }),
    };
    const getWorkOrderById = jest.fn().mockResolvedValue(null);
    sponge = {
      getWorkOrderById,
      fetchJobs: jest.fn().mockResolvedValue({ jobs: [], total: 0 }),
    };
    longTerm = { getActiveBookings: jest.fn().mockResolvedValue([]) };
    scheduler = {
      scheduleFollowUp: jest.fn().mockResolvedValue({ scheduled: true }),
      scheduleOnboardingCheck: jest.fn().mockResolvedValue({ scheduled: true }),
      scheduleInterviewSlotCheck: jest.fn().mockResolvedValue({ scheduled: true }),
      stopPendingJobsForSessionScenario: jest.fn().mockResolvedValue(0),
    };
    groupInvite = {
      invite: jest.fn().mockResolvedValue({ success: true, groupName: '上海兼职群' }),
    };
    handoffRecorder = { record: jest.fn().mockResolvedValue('inserted') };
    handoffNotifier = { notify: jest.fn().mockResolvedValue(true) };
    configService = {
      get: jest.fn((key: string) =>
        key === 'STRIDE_ENTERPRISE_TOKEN' ? 'stride-enterprise-token' : undefined,
      ),
    };
    tracking = {
      resolveChannelIdentity: jest.fn().mockResolvedValue(null),
      trackDisabledAtFire: jest.fn(),
      trackScheduleSkipped: jest.fn(),
      trackStopped: jest.fn(),
      trackFrequencyBlocked: jest.fn(),
      trackShadow: jest.fn(),
      trackDuplicate: jest.fn(),
      trackReserved: jest.fn(),
      trackOutcomeNotReply: jest.fn(),
      trackDeliveryAttempted: jest.fn(),
      trackSent: jest.fn(),
      trackGroupInviteResult: jest.fn(),
      trackDeliveryUnknown: jest.fn(),
    };
    messageTracking = { recordProactiveTurn: jest.fn() };
    // 候选人待答闸默认不命中：我方说了最后一句
    chatSession = {
      getChatHistory: jest
        .fn()
        .mockResolvedValue([
          { role: 'assistant', content: '好的', timestamp: Date.now() - 60_000 },
        ]),
      // 最近候选人消息与用例的聊天记录同源：取 getChatHistory 夹具里最后一条 user 消息
      getLatestCandidateMessage: jest.fn(async (sessionId: string) => {
        const history = (await chatSession.getChatHistory(sessionId, 10)) as Array<{
          messageId?: string;
          role: string;
          content: string;
          timestamp: number;
          historyOnlyReason?: string;
        }>;
        const latest = [...history].reverse().find((message) => message.role === 'user');
        return latest
          ? {
              messageId: latest.messageId ?? `msg-${latest.timestamp}`,
              content: latest.content,
              timestamp: latest.timestamp,
              ...(latest.historyOnlyReason ? { historyOnlyReason: latest.historyOnlyReason } : {}),
            }
          : null;
      }),
    };
    messageProcessing = { getLatestReceivedAtByChatId: jest.fn().mockResolvedValue(null) };
    delivery = {
      deliver: jest.fn().mockResolvedValue({
        success: true,
        segmentCount: 1,
        failedSegments: 0,
        deliveredSegments: 1,
        totalTime: 0,
      }),
    };
  });

  const buildProcessor = (withDelivery = true, recovery: unknown = hostingRecovery) =>
    new FollowUpProcessor(
      queue as never,
      session as never,
      reengagementAgent as never,
      touchLedger as never,
      systemConfig as never,
      tracking as never,
      messageTracking as never,
      chatSession as never,
      messageProcessing as never,
      sponge as never,
      longTerm as never,
      scheduler as never,
      groupInvite as never,
      handoffRecorder as never,
      handoffNotifier as never,
      configService as never,
      actionPermit as never,
      candidateProgress as never,
      recovery as never,
      tenants as never,
      { resolve } as never,
      { target } as never,
      withDelivery ? (delivery as never) : undefined,
      requestContext as never,
    );

  it('切到 PeaShot 后不消费触达、不生成也不预占', async () => {
    resolve.mockResolvedValueOnce(undefined);
    await buildProcessor().process(makeJob());
    expect(reengagementAgent.compose).not.toHaveBeenCalled();
    expect(touchLedger.reserve).not.toHaveBeenCalled();
    expect(delivery.deliver).not.toHaveBeenCalled();
  });
  it('生成后切换渠道，释放未发送的预占，保留其他账号任务', async () => {
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: false,
    });
    target.mockImplementationOnce(async () => {
      resolve.mockResolvedValueOnce(undefined);
      return { imBotId: 'qa-bot', imContactId: 'native' };
    });
    await buildProcessor().process(makeJob());
    expect(touchLedger.releaseUnsent).toHaveBeenCalledTimes(1);
    expect(touchLedger.markDeliveryAttempted).not.toHaveBeenCalled();
    expect(delivery.deliver).not.toHaveBeenCalled();
    expect(touchLedger.markSent).not.toHaveBeenCalled();
  });
  it.each(['before-compose', 'before-send'])(
    '同批 B 在 %s 失去授权，仅 A、C 按各自原地址完成触达',
    async (stage) => {
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: false,
      });
      let excluded = stage === 'before-compose';
      resolve.mockImplementation(async (imBotId: string) =>
        imBotId === 'B' && excluded ? undefined : { imBotId, revision: 1 },
      );
      target.mockImplementation(async ({ imBotId }) => {
        if (imBotId === 'B') excluded = true;
        return { imBotId, imContactId: 'native-' + imBotId };
      });
      const processor = buildProcessor();
      for (const botImId of ['A', 'B', 'C']) {
        await processor.process(
          makeJob({
            data: {
              sessionRef: { ...sessionRef, sessionId: 'chat-' + botImId },
              scenarioCode: 'opening_no_reply',
              anchorEventId: 'evt-' + botImId,
              anchorAt: Date.UTC(2026, 5, 24, 2),
              channelIdentity: {
                botImId,
                imContactId: 'contact-' + botImId,
                externalUserId: 'WM-' + botImId,
              },
            },
          }),
        );
      }
      const attempted = stage === 'before-compose' ? 2 : 3;
      expect(reengagementAgent.compose).toHaveBeenCalledTimes(attempted);
      expect(touchLedger.reserve).toHaveBeenCalledTimes(attempted);
      expect(touchLedger.releaseUnsent).toHaveBeenCalledTimes(attempted - 2);
      expect(touchLedger.markSent).toHaveBeenCalledTimes(2);
      expect(
        delivery.deliver.mock.calls.map(([, opts]) => opts.context.strideTarget.imContactId),
      ).toEqual(['native-A', 'native-C']);
    },
  );
  it('paused proactive action stops before model generation', async () => {
    actionPermit.evaluate.mockResolvedValue({ allowed: false, reason: 'hosting_paused' });
    await buildProcessor().process(makeJob());
    expect(reengagementAgent.compose).not.toHaveBeenCalled();
    expect(delivery.deliver).not.toHaveBeenCalled();
    expect(tracking.trackStopped).toHaveBeenCalledWith(
      expect.anything(),
      'action_permit:hosting_paused',
    );
  });

  describe('托管掉线恢复', () => {
    beforeEach(() => {
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: false,
      });
    });

    it('离线时延后任务，不占用发送槽也不调用模型', async () => {
      hostingRecovery.deferIfUnavailable.mockResolvedValue(true);
      await buildProcessor().process(makeJob());
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
      expect(touchLedger.reserve).not.toHaveBeenCalled();
      expect(delivery.deliver).not.toHaveBeenCalled();
    });

    it('离线排程 → 账号在线 → 按原身份续发，重复执行不再发送', async () => {
      const now = Date.UTC(2026, 10, 16, 3, 30);
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const bots = {
        getConfiguredBotList: jest.fn().mockResolvedValue([{ wxid: 'bot-1', status: 1 }]),
      };
      const recovery = new ReengagementHostingRecoveryService(
        queue as never,
        bots as never,
        touchLedger as never,
        { ...tracking, trackHostingDeferred: jest.fn() } as never,
      );
      const processor = buildProcessor(true, recovery);
      const original = makeJob() as Job<FollowUpJob>;
      original.data.channelIdentity = { botImId: 'bot-1', imContactId: 'contact-1' };
      await processor.process(original);
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
      expect(delivery.deliver).not.toHaveBeenCalled();
      const retry = makeJob({ data: queue.add.mock.calls[0][1] }) as Job<FollowUpJob>;
      jest.spyOn(Date, 'now').mockReturnValue(now + 60_000);
      bots.getConfiguredBotList.mockResolvedValue([
        { wxid: 'bot-1', status: 2, groupId: 'g', corpId: 'org', wecomUserId: 'A' },
      ]);
      await processor.process(retry);
      expect(delivery.deliver).toHaveBeenCalledTimes(1);
      expect(delivery.deliver).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          idempotencyKey: 'sess-1:opening_no_reply:evt-1',
        }),
      );
      touchLedger.reserve.mockResolvedValue('duplicate_sent');
      await processor.process(retry);
      expect(delivery.deliver).toHaveBeenCalledTimes(1);
    });

    it('恢复任务遇到权限账号目录异常时继续延后，查询恢复后重新核验并发送', async () => {
      const now = Date.UTC(2026, 10, 16, 3, 30);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const bots = {
          getConfiguredBotList: jest
            .fn()
            .mockRejectedValueOnce(new Error('directory unavailable'))
            .mockResolvedValue([
              { wxid: 'bot-1', status: 2, groupId: 'g', corpId: 'org', wecomUserId: 'A' },
            ]),
        };
        const permit = new ActionPermitService(
          { getChatPause: jest.fn().mockResolvedValue({ paused: false }) } as never,
          systemConfig as never,
          { matchBlacklisted: jest.fn().mockResolvedValue(null) } as never,
          bots as never,
          {
            read: async () => ({
              accounts: [
                {
                  imBotId: 'bot-1',
                  strideVerified: true,
                  revision: 4,
                  strideRevision: 123,
                  channel: 'wecom-stride',
                  groupId: 'g',
                  corpId: 'org',
                  employeeUserId: 'A',
                  tenantId: 'qa-tenant',
                  hostingEnabled: false,
                },
              ],
              corps: [],
            }),
          } as never,
        );
        actionPermit.evaluate.mockImplementation((input) => permit.evaluate(input));
        const recovery = new ReengagementHostingRecoveryService(
          queue as never,
          bots as never,
          touchLedger as never,
          { ...tracking, trackHostingDeferred: jest.fn() } as never,
        );
        const processor = buildProcessor(true, recovery);
        const job = makeJob() as Job<FollowUpJob>;
        job.data.channelIdentity = { botImId: 'bot-1', imContactId: 'contact-1' };
        job.data.hostingRecovery = { firstDeferredAt: now - 60_000, attempt: 1 };

        await processor.process(job);

        expect(queue.add).toHaveBeenCalledWith(
          REENGAGEMENT_JOB_NAME,
          expect.objectContaining({
            hostingRecovery: { firstDeferredAt: now - 60_000, attempt: 2 },
          }),
          expect.objectContaining({ jobId: 'sess-1:opening_no_reply:evt-1:hosting-recovery:2' }),
        );
        expect(tracking.trackStopped).not.toHaveBeenCalled();
        expect(touchLedger.reserve).not.toHaveBeenCalled();
        expect(reengagementAgent.compose).not.toHaveBeenCalled();
        expect(delivery.deliver).not.toHaveBeenCalled();

        clock.mockReturnValue(now + 120_000);
        await processor.process(makeJob({ data: queue.add.mock.calls[0][1] }));

        expect(actionPermit.evaluate).toHaveBeenCalledTimes(2);
        expect(touchLedger.reserve).toHaveBeenCalledWith('sess-1:opening_no_reply:evt-1', 2);
        expect(reengagementAgent.compose).toHaveBeenCalledTimes(1);
        expect(delivery.deliver).toHaveBeenCalledTimes(1);
        expect(queue.add).toHaveBeenCalledTimes(1);
      } finally {
        clock.mockRestore();
      }
    });

    it.each(['hosting_paused', 'candidate_blacklisted', 'global_disabled'])(
      '恢复任务收到明确权限拒绝仍然停止：%s',
      async (reason) => {
        const job = makeJob() as Job<FollowUpJob>;
        job.data.hostingRecovery = { firstDeferredAt: Date.now(), attempt: 1 };
        actionPermit.evaluate.mockResolvedValue({ allowed: false, reason });
        await buildProcessor().process(job);
        expect(tracking.trackStopped).toHaveBeenCalledWith(
          expect.anything(),
          `action_permit:${reason}`,
        );
        expect(hostingRecovery.defer).not.toHaveBeenCalled();
        expect(reengagementAgent.compose).not.toHaveBeenCalled();
        expect(delivery.deliver).not.toHaveBeenCalled();
      },
    );

    it('普通任务的权限查询异常不会凭空建立托管恢复义务', async () => {
      actionPermit.evaluate.mockResolvedValue({ allowed: false, reason: 'permit_unavailable' });
      await buildProcessor().process(makeJob());
      expect(hostingRecovery.defer).not.toHaveBeenCalled();
      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'action_permit:permit_unavailable',
      );
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
      expect(delivery.deliver).not.toHaveBeenCalled();
    });

    it('候选人在离线期间已回话，恢复时按当前状态停发', async () => {
      const job = makeJob() as Job<FollowUpJob>;
      job.data.hostingRecovery = { firstDeferredAt: Date.now(), attempt: 1 };
      session.getReengagementState.mockResolvedValue(
        baseState({
          lastCandidateMessageAt: job.data.anchorAt + 1000,
        }),
      );
      await buildProcessor().process(job);
      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'candidate_replied_after_anchor',
      );
      expect(delivery.deliver).not.toHaveBeenCalled();
    });

    it('上次保存排程义务后中断，只补入队，不重复生成或投递', async () => {
      hostingRecovery.continuePending.mockResolvedValue(true);
      await buildProcessor().process(makeJob());
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
      expect(delivery.deliver).not.toHaveBeenCalled();
    });

    it('records the proactive provider body under its own batch', async () => {
      const compose = reengagementAgent.compose.getMockImplementation()!;
      const send = captureProviderFetch('qwen', async () => new Response('proactive original'));
      reengagementAgent.compose.mockImplementationOnce(async (...args) => {
        await (await send('https://model.invalid', { method: 'POST', body: '{}' })).text();
        return compose(...args);
      });
      await buildProcessor().process(makeJob());
      expect(messageTracking.recordProactiveTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: expect.stringMatching(/^batch_/),
          modelInvocations: [
            expect.objectContaining({
              responseBody: Buffer.from('proactive original').toString('base64'),
              complete: true,
            }),
          ],
        }),
      );
    });

    it('400101 明确零发送进入恢复，而非 unknown 终态', async () => {
      const job = makeJob();
      delivery.deliver.mockRejectedValue(
        new DeliveryFailureError('provider_business_error:400101', {
          success: false,
          segmentCount: 1,
          deliveredSegments: 0,
          failedSegments: 1,
          unknownSegments: 0,
          totalTime: 0,
          failureReason: 'hosting_unavailable',
        }),
      );
      await buildProcessor().process(job);
      expect(hostingRecovery.defer).toHaveBeenCalledWith(job, expect.anything(), true);
      expect(tracking.trackDeliveryUnknown).not.toHaveBeenCalled();
      expect(touchLedger.markSent).not.toHaveBeenCalled();
      expect(messageTracking.recordProactiveTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'failure',
          error: 'provider_business_error:400101',
        }),
      );
    });

    it.each([
      { deliveredSegments: 1, unknownSegments: 0 },
      { deliveredSegments: 0, unknownSegments: 1 },
      { deliveredSegments: 0, unknownSegments: undefined },
    ])('部分发送或未知片段不能恢复：%o', async (counts) => {
      delivery.deliver.mockRejectedValue(
        new DeliveryFailureError('uncertain', {
          success: false,
          segmentCount: 2,
          failedSegments: 1,
          totalTime: 0,
          failureReason: 'hosting_unavailable',
          ...counts,
        }),
      );
      await expect(buildProcessor().process(makeJob())).rejects.toThrow('uncertain');
      expect(hostingRecovery.defer).not.toHaveBeenCalled();
      expect(touchLedger.markFailedOrUnknown).toHaveBeenCalledWith(
        'sess-1:opening_no_reply:evt-1',
        'unknown',
      );
    });

    it('恢复后的任务使用原触达身份及轮次，成功后正常计频控', async () => {
      const job = makeJob() as Job<FollowUpJob>;
      job.data.hostingRecovery = { firstDeferredAt: Date.now() - 60_000, attempt: 1 };
      await buildProcessor().process(job);
      expect(touchLedger.reserve).toHaveBeenCalledWith('sess-1:opening_no_reply:evt-1', 1);
      expect(delivery.deliver).toHaveBeenCalledTimes(1);
      expect(touchLedger.markSent).toHaveBeenCalledTimes(1);
    });
  });

  it('derived progress stops pre-booking reminders even after session booked marker expires', async () => {
    candidateProgress.read.mockResolvedValue({
      active: 'yes',
      outOfBandVerdict: { reason: 'oob_work_order_active:约面成功' },
    });
    await buildProcessor().process(makeJob());
    expect(reengagementAgent.compose).not.toHaveBeenCalled();
    expect(tracking.trackStopped).toHaveBeenCalledWith(
      expect.anything(),
      'oob_work_order_active:约面成功',
    );
  });

  it.each([
    { candidateName: '虚构同行人乙', stopped: false },
    { candidateName: '虚构本人甲', stopped: true },
  ])(
    'checks real progress ownership before generation: $candidateName',
    async ({ candidateName, stopped }) => {
      session.getSessionState.mockResolvedValue({
        facts: {
          interview_info: { phone: { value: '13812345678' }, name: { value: '虚构本人甲' } },
        },
      });
      const realProgress = new CandidateProgressService(
        {
          tryGetActiveBookings: jest.fn().mockResolvedValue([]),
          getProfile: jest.fn().mockResolvedValue(null),
        } as never,
        session as never,
        { getStage: jest.fn().mockResolvedValue(null) } as never,
        {
          fetchSignupWorkOrders: jest.fn().mockResolvedValue({
            candidateName: '虚构本人甲',
            workOrders: [{ workOrderId: 1, currentStatus: '约面成功', candidateName }],
          }),
        } as never,
        {} as never,
      );
      candidateProgress.read.mockImplementation(realProgress.read.bind(realProgress));
      await buildProcessor().process(
        makeJob({
          data: {
            sessionRef,
            scenarioCode: 'opening_no_reply',
            anchorEventId: 'evt-ownership',
            anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
            channelIdentity: { botImId: 'bot-1', managerName: 'manager-1' },
          },
        }),
      );
      if (stopped) {
        expect(reengagementAgent.compose).not.toHaveBeenCalled();
        expect(tracking.trackStopped).toHaveBeenCalledWith(
          expect.anything(),
          'oob_work_order_active:约面成功',
        );
      } else {
        expect(reengagementAgent.compose).toHaveBeenCalledTimes(1);
        expect(tracking.trackStopped).not.toHaveBeenCalled();
      }
      // Shadow mode: neither branch contacts a candidate.
      expect(delivery.deliver).not.toHaveBeenCalled();
    },
  );

  it('registers the configured follow-up job name', () => {
    buildProcessor().onModuleInit();

    expect(queue.process).toHaveBeenCalledWith(REENGAGEMENT_JOB_NAME, 2, expect.any(Function));
  });

  it('候选人待答闸：最后一条候选人消息从未进处理管道时停止触达（badcase recvqz4yWbdIKm 静默丢 turn）', async () => {
    const lastUserAt = Date.now() - 30 * 60 * 1000; // 30 分钟前，远超宽限期
    chatSession.getChatHistory.mockResolvedValue([
      { role: 'assistant', content: '帮你约好了', timestamp: lastUserAt - 60_000 },
      { role: 'user', content: '因为我是暑假工', timestamp: lastUserAt },
    ]);
    // 最近处理记录早于候选人最后消息 → 该轮被静默丢弃
    messageProcessing.getLatestReceivedAtByChatId.mockResolvedValue(lastUserAt - 10 * 60 * 1000);

    await buildProcessor().process(makeJob());

    // E7：触发停发的那条候选人消息写进触达记录 stop_context
    expect(tracking.trackStopped).toHaveBeenCalledWith(
      expect.anything(),
      'pending_candidate_message',
      {
        kind: 'pending_candidate_message',
        candidateMessageAt: lastUserAt,
        candidateMessagePreview: '因为我是暑假工',
      },
    );
    expect(reengagementAgent.compose).not.toHaveBeenCalled();
    expect(delivery.deliver).not.toHaveBeenCalled();
  });

  it('候选人待答闸：stop_context 预览脱敏手机号并截断 120 字', async () => {
    const lastUserAt = Date.now() - 30 * 60 * 1000;
    chatSession.getChatHistory.mockResolvedValue([
      { role: 'user', content: `我电话 13812345678 ${'很'.repeat(200)}`, timestamp: lastUserAt },
    ]);
    messageProcessing.getLatestReceivedAtByChatId.mockResolvedValue(lastUserAt - 10 * 60 * 1000);

    await buildProcessor().process(makeJob());

    const context = tracking.trackStopped.mock.calls[0][2] as {
      candidateMessagePreview: string;
    };
    expect(context.candidateMessagePreview).not.toContain('13812345678');
    expect(context.candidateMessagePreview).toContain('（手机号已省略）');
    expect(Array.from(context.candidateMessagePreview).length).toBeLessThanOrEqual(
      120 + '（手机号已省略）'.length,
    );
  });

  it('候选人待答闸：轮次已进管道（含主动沉默）时不拦', async () => {
    const lastUserAt = Date.now() - 30 * 60 * 1000;
    chatSession.getChatHistory.mockResolvedValue([
      { role: 'user', content: '好的谢谢', timestamp: lastUserAt },
    ]);
    // 处理记录 received_at 覆盖了该消息（Agent 主动沉默也有记录）
    messageProcessing.getLatestReceivedAtByChatId.mockResolvedValue(lastUserAt + 1_000);

    await buildProcessor().process(makeJob());

    expect(tracking.trackStopped).not.toHaveBeenCalledWith(
      expect.anything(),
      'pending_candidate_message',
    );
  });

  it('候选人待答闸：消息在宽限期内（可能在途 debounce）不拦', async () => {
    const lastUserAt = Date.now() - 2 * 60 * 1000; // 2 分钟前，宽限期 10 分钟内
    chatSession.getChatHistory.mockResolvedValue([
      { role: 'user', content: '在吗', timestamp: lastUserAt },
    ]);
    messageProcessing.getLatestReceivedAtByChatId.mockResolvedValue(null);

    await buildProcessor().process(makeJob());

    expect(tracking.trackStopped).not.toHaveBeenCalledWith(
      expect.anything(),
      'pending_candidate_message',
    );
  });

  it('候选人待答闸：历史查询失败 fail open 放行', async () => {
    chatSession.getChatHistory.mockRejectedValue(new Error('supabase down'));

    await buildProcessor().process(makeJob());

    expect(tracking.trackStopped).not.toHaveBeenCalledWith(
      expect.anything(),
      'pending_candidate_message',
    );
  });

  it.each([
    // 面试 07-23 18:00 上海（10:00Z）：提醒面试前 1h、回访面试后 2h 各自对齐到点时刻
    ['interview_reminder', Date.UTC(2026, 6, 23, 9, 0, 0)],
    ['post_interview_followup', Date.UTC(2026, 6, 23, 12, 0, 0)],
  ] as const)(
    '报名后不设真人手打闸：候选人消息后有 MOBILE_PUSH 真人文本，%s 照常生成（PRD R1 改动 1）',
    async (scenarioCode, firedAt) => {
      const anchorAt = Date.UTC(2026, 6, 22, 8, 20, 0);
      const candidateAt = anchorAt + 60_000;
      const humanReplyAt = candidateAt + 30_000;
      jest.spyOn(Date, 'now').mockReturnValue(firedAt);
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        interviewTime: '2026-07-23 18:00',
      });
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
      chatSession.getChatHistory.mockResolvedValue([
        {
          role: 'user',
          content: '没有餐饮经验',
          timestamp: candidateAt,
          source: 'MOBILE_PUSH',
          messageType: 'TEXT',
          isSelf: false,
        },
        {
          role: 'assistant',
          content: '那不太合适',
          timestamp: humanReplyAt,
          source: 'MOBILE_PUSH',
          messageType: 'TEXT',
          isSelf: true,
        },
      ]);

      await buildProcessor().process(
        makeJob({
          data: {
            sessionRef,
            scenarioCode,
            anchorEventId: 'wo555:iv1784800800000',
            anchorAt,
            workOrderId: 555,
            expectedInterviewAt: Date.UTC(2026, 6, 23, 10, 0, 0),
          },
        }),
      );

      // 不再按锚点后窗口扫描真人手打消息
      expect(chatSession.getChatHistory).not.toHaveBeenCalledWith('sess-1', 200, expect.anything());
      expect(tracking.trackStopped).not.toHaveBeenCalled();
      expect(reengagementAgent.compose).toHaveBeenCalled();
    },
  );

  it('候选人 timeout 无人回复时：待答闸不拦（该轮有处理记录），照常生成（兼容 PR #766）', async () => {
    const anchorAt = Date.UTC(2026, 6, 22, 8, 20, 0);
    const candidateAt = anchorAt + 60_000;
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 6, 23, 5, 0, 0));
    sponge.getWorkOrderById.mockResolvedValue({
      workOrderId: 555,
      currentStatus: '约面成功',
      interviewTime: '2026-07-23 14:00',
    });
    session.getReengagementState.mockResolvedValue(
      baseState({
        terminal: 'booked',
        lastCandidateMessageAt: candidateAt,
        lastProcessedCandidateMessageAt: anchorAt,
      }),
    );
    chatSession.getChatHistory.mockResolvedValue([
      {
        role: 'user',
        content: '已面试，等您通知',
        timestamp: candidateAt,
        source: 'MOBILE_PUSH',
        messageType: 'TEXT',
        isSelf: false,
      },
    ]);
    // timeout 轮仍有 processing record，不属于“从未进管道”的待答闸。
    messageProcessing.getLatestReceivedAtByChatId.mockResolvedValue(candidateAt);

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'interview_reminder',
          anchorEventId: 'wo555:iv1784786400000',
          anchorAt,
          workOrderId: 555,
          expectedInterviewAt: Date.UTC(2026, 6, 23, 6, 0, 0),
        },
      }),
    );

    expect(tracking.trackStopped).not.toHaveBeenCalled();
    expect(reengagementAgent.compose).toHaveBeenCalled();
  });

  it('托管暂停期间候选人回「好的」（转真人处理、无处理记录）：面试提醒不按待答停发，照常生成', async () => {
    const anchorAt = Date.UTC(2026, 9, 12, 5, 31, 0);
    const candidateAt = Date.UTC(2026, 9, 12, 5, 35, 56);
    // 面试 10/13 13:00 上海，提醒在面试前 1h 到点
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 13, 4, 0, 0));
    sponge.getWorkOrderById.mockResolvedValue({
      workOrderId: 471227,
      currentStatus: '约面成功',
      interviewTime: '2026-10-13 13:00',
    });
    session.getReengagementState.mockResolvedValue(
      baseState({
        terminal: 'booked',
        lastCandidateMessageAt: candidateAt,
        lastProcessedCandidateMessageAt: Date.UTC(2026, 9, 12, 5, 29, 44),
      }),
    );
    chatSession.getChatHistory.mockResolvedValue([
      {
        role: 'assistant',
        content: '今天明天下午13:00-16:30都可以面',
        timestamp: candidateAt - 14_000,
        source: 'MOBILE_PUSH',
        messageType: 'TEXT',
        isSelf: true,
      },
      {
        role: 'user',
        content: '好的',
        timestamp: candidateAt,
        historyOnlyReason: 'user-paused',
      },
    ]);
    // 最近处理记录停在报名那一轮，暂停期间的消息按设计没有处理记录
    messageProcessing.getLatestReceivedAtByChatId.mockResolvedValue(
      Date.UTC(2026, 9, 12, 5, 29, 39),
    );

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'interview_reminder',
          anchorEventId: 'wo471227:iv1791867600000',
          anchorAt,
          workOrderId: 471227,
          expectedInterviewAt: Date.UTC(2026, 9, 13, 5, 0, 0),
        },
      }),
    );

    expect(tracking.trackStopped).not.toHaveBeenCalledWith(
      expect.anything(),
      'pending_candidate_message',
      expect.anything(),
    );
    expect(reengagementAgent.compose).toHaveBeenCalled();
  });

  it('候选人消息既没进管道也没转真人：待答闸照常停发（真人更早说过话也不放行）', async () => {
    const lastUserAt = Date.now() - 30 * 60 * 1000;
    chatSession.getChatHistory.mockResolvedValue([
      {
        role: 'assistant',
        content: '人多先等等吧',
        timestamp: lastUserAt - 5 * 24 * 3600_000,
        source: 'MOBILE_PUSH',
        messageType: 'TEXT',
        isSelf: true,
      },
      { role: 'user', content: '你好 国庆后还面试招人吗', timestamp: lastUserAt },
    ]);
    messageProcessing.getLatestReceivedAtByChatId.mockResolvedValue(lastUserAt - 5 * 24 * 3600_000);

    await buildProcessor().process(makeJob());

    expect(tracking.trackStopped).toHaveBeenCalledWith(
      expect.anything(),
      'pending_candidate_message',
      expect.objectContaining({ candidateMessagePreview: '你好 国庆后还面试招人吗' }),
    );
    expect(reengagementAgent.compose).not.toHaveBeenCalled();
  });

  it.each([
    [
      '候选人最后一条转真人',
      [{ role: 'user', content: '选项2吧', historyOnlyReason: 'user-paused' }],
    ],
    [
      '转真人后真人已回复',
      [
        { role: 'user', content: '选项2吧', historyOnlyReason: 'user-paused' },
        { role: 'assistant', content: '好的我帮你约', isSelf: true, source: 'MOBILE_PUSH' },
      ],
    ],
  ])('报名前场景：锚点后的回话已转真人处理（%s）算已回话，停发', async (_label, messages) => {
    const anchorAt = Date.now() - 40 * 60_000;
    const candidateAt = anchorAt + 5 * 60_000;
    session.getReengagementState.mockResolvedValue(
      baseState({
        lastCandidateMessageAt: candidateAt,
        lastProcessedCandidateMessageAt: anchorAt - 60_000,
      }),
    );
    chatSession.getChatHistory.mockResolvedValue(
      messages.map((message, index) => ({ ...message, timestamp: candidateAt + index * 1_000 })),
    );
    messageProcessing.getLatestReceivedAtByChatId.mockResolvedValue(anchorAt - 60_000);

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'booking_incomplete',
          anchorEventId: 'evt-booking',
          anchorAt,
        },
      }),
    );

    expect(tracking.trackStopped).toHaveBeenCalledWith(
      expect.anything(),
      'candidate_replied_after_anchor',
    );
    expect(reengagementAgent.compose).not.toHaveBeenCalled();
  });

  it('报名前场景：锚点后回话被静默丢弃（未转真人）仍不算已回话，交给待答闸', async () => {
    const anchorAt = Date.now() - 40 * 60_000;
    const candidateAt = anchorAt + 5 * 60_000;
    session.getReengagementState.mockResolvedValue(
      baseState({
        lastCandidateMessageAt: candidateAt,
        lastProcessedCandidateMessageAt: anchorAt - 60_000,
      }),
    );
    chatSession.getChatHistory.mockResolvedValue([
      { role: 'user', content: '选项2吧', timestamp: candidateAt },
    ]);
    messageProcessing.getLatestReceivedAtByChatId.mockResolvedValue(anchorAt - 60_000);

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'booking_incomplete',
          anchorEventId: 'evt-booking',
          anchorAt,
        },
      }),
    );

    expect(tracking.trackStopped).toHaveBeenCalledWith(
      expect.anything(),
      'pending_candidate_message',
      expect.objectContaining({ candidateMessagePreview: '选项2吧' }),
    );
  });

  it('主动回合在请求上下文内执行：traceId = batchId，与主动回合流水行同源', async () => {
    const anchorAt = Date.UTC(2026, 6, 22, 8, 20, 0);
    const now = Date.UTC(2026, 6, 23, 5, 0, 0);
    jest.spyOn(Date, 'now').mockReturnValue(now);
    sponge.getWorkOrderById.mockResolvedValue({
      workOrderId: 555,
      currentStatus: '约面成功',
      interviewTime: '2026-07-23 14:00',
    });
    session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
    chatSession.getChatHistory.mockResolvedValue([]);

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'interview_reminder',
          anchorEventId: 'wo555:iv1784786400000',
          anchorAt,
          workOrderId: 555,
          expectedInterviewAt: Date.UTC(2026, 6, 23, 6, 0, 0),
        },
      }),
    );

    expect(reengagementAgent.compose).toHaveBeenCalled();
    expect(requestContext.run).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: `batch_${sessionRef.sessionId}_${now}`,
        chatId: sessionRef.sessionId,
        userId: sessionRef.userId,
        corpId: sessionRef.corpId,
        scenario: 'interview_reminder',
        callerKind: 'reengagement',
      }),
      expect.any(Function),
    );
  });

  it.each(['interview_reminder', 'post_interview_followup'] as const)(
    '真人手发「面试注意事项」话术后 Agent 又回答了候选人，%s 照常生成',
    async (scenarioCode) => {
      // 生产 case（2026-09-14 孑然 / ZhuDongSheng）：报名成功 → 候选人「好的」→ 经理手发
      // 「面试注意事项」话术 → 候选人追问「是去门店面试是吧」→ Agent 回答。
      const anchorAt = Date.UTC(2026, 8, 14, 6, 5, 35);
      // 面试 9/16 14:00（06:00Z）：提醒默认提前 1h、回访面试后 2h，各自对齐到点时刻
      const firedAt =
        scenarioCode === 'interview_reminder'
          ? Date.UTC(2026, 8, 16, 5, 0, 0)
          : Date.UTC(2026, 8, 16, 8, 0, 0);
      jest.spyOn(Date, 'now').mockReturnValue(firedAt);
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 464965,
        currentStatus: '约面成功',
        interviewTime: '2026-09-16 14:00',
      });
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
      // 候选人最后一条「好的」已进处理管道，候选人待答闸不拦
      messageProcessing.getLatestReceivedAtByChatId.mockResolvedValue(anchorAt + 141_000);
      chatSession.getChatHistory.mockResolvedValue([
        {
          role: 'assistant',
          content: '报名成功啦',
          timestamp: anchorAt + 200,
          source: 'API_SEND',
          messageType: 'TEXT',
          isSelf: true,
        },
        {
          role: 'user',
          content: '好的',
          timestamp: anchorAt + 34_000,
          source: 'MOBILE_PUSH',
          messageType: 'TEXT',
          isSelf: false,
        },
        {
          role: 'assistant',
          content: '好！你的面试已经安排好了，有几个面试注意事项跟你说一下：…',
          timestamp: anchorAt + 52_000,
          source: 'MOBILE_PUSH',
          messageType: 'TEXT',
          isSelf: true,
        },
        {
          role: 'user',
          content: '是去门店面试是吧？',
          timestamp: anchorAt + 93_000,
          source: 'MOBILE_PUSH',
          messageType: 'TEXT',
          isSelf: false,
        },
        {
          role: 'assistant',
          content: '是的，去门店面试',
          timestamp: anchorAt + 130_000,
          source: 'API_SEND',
          messageType: 'TEXT',
          isSelf: true,
        },
        {
          role: 'user',
          content: '好的',
          timestamp: anchorAt + 141_000,
          source: 'MOBILE_PUSH',
          messageType: 'TEXT',
          isSelf: false,
        },
      ]);

      await buildProcessor().process(
        makeJob({
          data: {
            sessionRef,
            scenarioCode,
            anchorEventId: 'wo464965:iv1789538400000',
            anchorAt,
            workOrderId: 464965,
            expectedInterviewAt: Date.UTC(2026, 8, 16, 6, 0, 0),
          },
        }),
      );

      expect(tracking.trackStopped).not.toHaveBeenCalled();
      expect(reengagementAgent.compose).toHaveBeenCalled();
    },
  );

  it('真人手打为我方最后一条发言（「那我帮你取消，改天再约」）也不在代码层停发，取消与否交复聊 Agent 语义判定', async () => {
    const anchorAt = Date.UTC(2026, 8, 14, 6, 5, 35);
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 16, 5, 0, 0));
    sponge.getWorkOrderById.mockResolvedValue({
      workOrderId: 464965,
      currentStatus: '约面成功',
      interviewTime: '2026-09-16 14:00',
    });
    session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
    chatSession.getChatHistory.mockResolvedValue([
      {
        role: 'user',
        content: '好的',
        timestamp: anchorAt + 1_000,
        source: 'MOBILE_PUSH',
        messageType: 'TEXT',
        isSelf: false,
      },
      {
        role: 'assistant',
        content: '有几个面试注意事项跟你说一下：…',
        timestamp: anchorAt + 2_000,
        source: 'MOBILE_PUSH',
        messageType: 'TEXT',
        isSelf: true,
      },
      {
        role: 'user',
        content: '是去门店面试是吧？',
        timestamp: anchorAt + 3_000,
        source: 'MOBILE_PUSH',
        messageType: 'TEXT',
        isSelf: false,
      },
      {
        role: 'assistant',
        content: '是的，去门店面试',
        timestamp: anchorAt + 4_000,
        source: 'API_SEND',
        messageType: 'TEXT',
        isSelf: true,
      },
      {
        role: 'user',
        content: '我那天可能去不了',
        timestamp: anchorAt + 5_000,
        source: 'MOBILE_PUSH',
        messageType: 'TEXT',
        isSelf: false,
      },
      {
        role: 'assistant',
        content: '那我帮你取消，改天再约',
        timestamp: anchorAt + 6_000,
        source: 'MOBILE_PUSH',
        messageType: 'TEXT',
        isSelf: true,
      },
    ]);

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'interview_reminder',
          anchorEventId: 'wo464965:iv1789538400000',
          anchorAt,
          workOrderId: 464965,
          expectedInterviewAt: Date.UTC(2026, 8, 16, 6, 0, 0),
        },
      }),
    );

    expect(tracking.trackStopped).not.toHaveBeenCalled();
    expect(reengagementAgent.compose).toHaveBeenCalled();
  });

  it('真人手打之后只有复聊主动触达回灌，回访照常生成', async () => {
    const anchorAt = Date.UTC(2026, 8, 14, 6, 5, 35);
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 16, 8, 0, 0));
    sponge.getWorkOrderById.mockResolvedValue({
      workOrderId: 464965,
      currentStatus: '约面成功',
      interviewTime: '2026-09-16 14:00',
    });
    session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
    chatSession.getChatHistory.mockResolvedValue([
      {
        role: 'user',
        content: '好的',
        timestamp: anchorAt + 1_000,
        source: 'MOBILE_PUSH',
        messageType: 'TEXT',
        isSelf: false,
      },
      {
        role: 'assistant',
        content: '这个是面试官的微信，添加的时候备注下',
        timestamp: anchorAt + 2_000,
        source: 'MOBILE_PUSH',
        messageType: 'TEXT',
        isSelf: true,
      },
      {
        role: 'assistant',
        content: '资料还差一项，方便补一下吗',
        timestamp: anchorAt + 3_000,
        source: 'API_SEND',
        messageType: 'TEXT',
        isSelf: true,
        payloadSource: 'reengagement',
      },
      {
        role: 'assistant',
        content: '[入群邀请] 已发送入群邀请卡片',
        timestamp: anchorAt + 4_000,
        source: 'MOBILE_PUSH',
        messageType: 'ROOM_INVITE',
        isSelf: true,
      },
    ]);

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'post_interview_followup',
          anchorEventId: 'wo464965:iv1789538400000',
          anchorAt,
          workOrderId: 464965,
          expectedInterviewAt: Date.UTC(2026, 8, 16, 6, 0, 0),
        },
      }),
    );

    expect(tracking.trackStopped).not.toHaveBeenCalled();
    expect(reengagementAgent.compose).toHaveBeenCalled();
  });

  it('删真人闸后改期校准照常执行：真人手打消息存在且工单时间已变 → interview_time_changed 并排替代任务（PRD R1 改动 5）', async () => {
    const anchorAt = Date.UTC(2026, 8, 14, 6, 5, 35);
    // 任务按 09-16 14:00 排在 09-16 13:00 上海（05:00Z）到点，实时工单已改到 09-17 14:00
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 16, 5, 0, 0));
    sponge.getWorkOrderById.mockResolvedValue({
      workOrderId: 464965,
      currentStatus: '约面成功',
      interviewTime: '2026-09-17 14:00',
    });
    session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
    chatSession.getChatHistory.mockResolvedValue([
      {
        role: 'user',
        content: '好的',
        timestamp: anchorAt + 1_000,
        source: 'MOBILE_PUSH',
        messageType: 'TEXT',
        isSelf: false,
      },
      {
        role: 'assistant',
        content: '通知明天下午 14 点面试',
        timestamp: anchorAt + 2_000,
        source: 'MOBILE_PUSH',
        messageType: 'TEXT',
        isSelf: true,
      },
    ]);

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'interview_reminder',
          anchorEventId: 'wo464965:iv1789538400000',
          anchorAt,
          workOrderId: 464965,
        },
      }),
    );

    expect(tracking.trackStopped).toHaveBeenCalledWith(expect.anything(), 'interview_time_changed');
    expect(scheduler.scheduleFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        scenarioCode: 'interview_reminder',
        workOrderId: 464965,
        expectedInterviewAt: Date.UTC(2026, 8, 17, 6, 0, 0),
      }),
    );
    expect(reengagementAgent.compose).not.toHaveBeenCalled();
  });

  it('回访到点基准取实时工单面试时间，不取任务快照：快照时间到点但工单已改晚 → 按新时间重排', async () => {
    const anchorAt = Date.UTC(2026, 8, 14, 6, 5, 35);
    // 任务快照 14:00（06:00Z）→ 回访按快照排在 08:00Z；实时工单已改成 16:00（08:00Z）
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 16, 8, 0, 0));
    sponge.getWorkOrderById.mockResolvedValue({
      workOrderId: 464965,
      currentStatus: '约面成功',
      interviewTime: '2026-09-16 16:00',
    });
    session.getReengagementState.mockResolvedValue(
      baseState({ terminal: 'booked', interviewAt: Date.UTC(2026, 8, 16, 6, 0, 0) } as never),
    );

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'post_interview_followup',
          anchorEventId: 'wo464965:iv1789538400000',
          anchorAt,
          workOrderId: 464965,
          expectedInterviewAt: Date.UTC(2026, 8, 16, 6, 0, 0),
        },
      }),
    );

    expect(tracking.trackStopped).toHaveBeenCalledWith(expect.anything(), 'interview_time_changed');
    expect(scheduler.scheduleFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        scenarioCode: 'post_interview_followup',
        expectedInterviewAt: Date.UTC(2026, 8, 16, 8, 0, 0),
      }),
    );
    expect(reengagementAgent.compose).not.toHaveBeenCalled();
  });

  it('回访到点基准取实时工单面试时间：实时工单时间 +2h 已到则生成，且 state.interviewAt 为实时值', async () => {
    const anchorAt = Date.UTC(2026, 8, 14, 6, 5, 35);
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 16, 10, 0, 0));
    sponge.getWorkOrderById.mockResolvedValue({
      workOrderId: 464965,
      currentStatus: '约面成功',
      interviewTime: '2026-09-16 16:00',
    });
    session.getReengagementState.mockResolvedValue(
      baseState({ terminal: 'booked', interviewAt: Date.UTC(2026, 8, 16, 6, 0, 0) } as never),
    );

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'post_interview_followup',
          anchorEventId: 'wo464965:iv1789538400000',
          anchorAt,
          workOrderId: 464965,
          expectedInterviewAt: Date.UTC(2026, 8, 16, 6, 0, 0),
        },
      }),
    );

    expect(tracking.trackStopped).not.toHaveBeenCalled();
    expect(reengagementAgent.compose).toHaveBeenCalledWith(
      expect.objectContaining({
        state: expect.objectContaining({ interviewAt: Date.UTC(2026, 8, 16, 8, 0, 0) }),
        bookingContext: expect.objectContaining({ interviewAt: Date.UTC(2026, 8, 16, 8, 0, 0) }),
      }),
    );
  });

  it('AI 面试回访：工单时间是窗口起点，回访按面试日 17:00 上海到点生成', async () => {
    const anchorAt = Date.UTC(2026, 8, 14, 6, 5, 35);
    // 窗口起点 10:00 上海；17:00 上海 = 09:00Z
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 16, 9, 0, 0));
    sponge.getWorkOrderById.mockResolvedValue({
      workOrderId: 464965,
      jobId: 9002,
      currentStatus: '约面成功',
      interviewTime: '2026-09-16 10:00',
    });
    sponge.fetchJobs.mockResolvedValue({
      total: 1,
      jobs: [{ interviewProcess: { firstInterview: { firstInterviewWay: 'AI面试' } } }],
    });
    session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'post_interview_followup',
          anchorEventId: 'wo464965:iv1789523400000:post_interview_followup:ai17',
          anchorAt,
          workOrderId: 464965,
        },
      }),
    );

    expect(tracking.trackStopped).not.toHaveBeenCalled();
    expect(reengagementAgent.compose).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingContext: expect.objectContaining({
          interviewAt: Date.UTC(2026, 8, 16, 2, 0, 0),
          interviewType: 'AI面试',
        }),
      }),
    );
  });

  it('drops in-flight jobs without generating when the master switch is off', async () => {
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: false,
      reengagementShadow: true,
    });

    await buildProcessor().process(makeJob());

    expect(reengagementAgent.compose).not.toHaveBeenCalled();
    expect(delivery.deliver).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('shadows with rollout_disabled when the scenario is switched off in runtime config', async () => {
    const runTurnEnd = jest.fn().mockResolvedValue(undefined);
    reengagementAgent.compose.mockResolvedValue({
      kind: 'reply',
      reply: { text: '还在考虑吗？' },
      toolCalls: [],
      scenarioCode: 'opening_no_reply',
      runTurnEnd,
    });
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: false,
      reengagementScenarioRollout: { opening_no_reply: false },
    });

    await buildProcessor().process(makeJob());

    expect(delivery.deliver).not.toHaveBeenCalled();
    expect(tracking.trackShadow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: 'rollout_disabled' }),
    );
  });

  it('shadows post-booking scenarios when the post-booking master switch is off', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 5, 24, 5, 0, 0));
    sponge.getWorkOrderById.mockResolvedValue({
      workOrderId: 555,
      currentStatus: '约面成功',
      interviewTime: '2026-06-24 14:00',
    });
    reengagementAgent.compose.mockResolvedValue({
      kind: 'reply',
      reply: { text: '面试提醒' },
      toolCalls: [],
      scenarioCode: 'interview_reminder',
    });
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: false,
      reengagementPostBookingEnabled: false,
    });

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'interview_reminder',
          anchorEventId: 'evt-1',
          anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
          workOrderId: 555,
          expectedInterviewAt: Date.UTC(2026, 5, 24, 6, 0, 0),
        },
      }),
    );

    expect(delivery.deliver).not.toHaveBeenCalled();
    expect(tracking.trackShadow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: 'rollout_disabled' }),
    );
  });

  it('does not write assistant history in shadow mode without delivering', async () => {
    reengagementAgent.compose.mockResolvedValue({
      kind: 'reply',
      reply: { text: '还在考虑吗？' },
      toolCalls: [],
      scenarioCode: 'opening_no_reply',
    });
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: true,
    });

    await buildProcessor().process(makeJob());

    expect(delivery.deliver).not.toHaveBeenCalled();
  });

  it('does not write assistant history for skipped shadow outcomes', async () => {
    reengagementAgent.compose.mockResolvedValue({
      kind: 'skipped',
      generatedText: '候选人不可见草稿',
      toolCalls: [],
      scenarioCode: 'opening_no_reply',
    });

    await buildProcessor().process(makeJob());

    expect(tracking.trackShadow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        outcomeKind: 'skipped',
        generatedText: '候选人不可见草稿',
      }),
    );
    expect(delivery.deliver).not.toHaveBeenCalled();
  });

  it('delivers non-shadow replies with a stable channel externalRequestId', async () => {
    const now = Date.UTC(2026, 5, 24, 2, 0, 0);
    jest.spyOn(Date, 'now').mockReturnValue(now);
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: false,
    });
    reengagementAgent.compose.mockResolvedValue({
      kind: 'reply',
      reply: { text: '还想看看附近岗位吗？' },
      toolCalls: [],
      scenarioCode: 'opening_no_reply',
    });

    await buildProcessor().process(makeJob());

    expect(touchLedger.reserve).toHaveBeenCalledWith('sess-1:opening_no_reply:evt-1');
    expect(touchLedger.markDeliveryAttempted).toHaveBeenCalled();
    expect(delivery.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'reply' }),
      expect.objectContaining({
        idempotencyKey: 'sess-1:opening_no_reply:evt-1',
        context: expect.objectContaining({
          token: 'stride-enterprise-token',
          _apiType: 'enterprise',
          chatId: 'sess-1',
          messageId: 'batch_sess-1_1782266400000',
          externalRequestId: 'batch_sess-1_1782266400000',
        }),
      }),
    );
    expect(touchLedger.markSent).toHaveBeenCalledWith(
      'sess-1:opening_no_reply:evt-1',
      'sess-1',
      now,
    );
  });

  it('uses the enterprise token even when legacy payload carries a frozen token', async () => {
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: false,
    });

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'opening_no_reply',
          anchorEventId: 'evt-1',
          anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
          channelIdentity: {
            candidateName: '张三',
            botImId: 'bot-1',
            imContactId: 'contact-1',
            token: 'legacy-frozen-token',
            apiType: 'group',
          },
        },
      }),
    );

    expect(delivery.deliver).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        context: expect.objectContaining({
          token: 'stride-enterprise-token',
          _apiType: 'enterprise',
        }),
      }),
    );
  });

  it('does not fall back to frozen callback token when STRIDE_ENTERPRISE_TOKEN is not configured', async () => {
    configService.get.mockReturnValue(undefined);
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: false,
    });

    await buildProcessor().process(
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'opening_no_reply',
          anchorEventId: 'evt-1',
          anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
          channelIdentity: {
            candidateName: '张三',
            botImId: 'bot-1',
            imContactId: 'contact-1',
            apiType: 'enterprise',
            token: 'frozen-callback-token',
          },
        },
      }),
    );

    expect(delivery.deliver).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        context: expect.objectContaining({
          token: '',
          _apiType: 'enterprise',
        }),
      }),
    );
  });

  it('marks the touch failed for non-shadow non-reply outcomes', async () => {
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: false,
    });
    const sideEffect = {
      kind: 'general_handoff',
      source: 'agent_tool',
      alertLabel: '出站守卫转人工（rule 档）',
      reasonCode: 'system_blocked',
      reason: '出站守卫转人工',
      recordHandoff: true,
    };
    const outcome = {
      kind: 'handoff',
      toolCalls: [],
      scenarioCode: 'opening_no_reply',
      disposition: 'side_effects',
      sideEffects: [sideEffect],
      guardrail: { phase: 'outbound', source: 'output_guardrail' },
    };
    reengagementAgent.compose.mockResolvedValue(outcome);

    await buildProcessor().process(makeJob());

    expect(delivery.deliver).not.toHaveBeenCalled();
    expect(touchLedger.markFailedOrUnknown).toHaveBeenCalledWith(
      'sess-1:opening_no_reply:evt-1',
      'failed',
    );
  });

  it('does not directly write assistant history after delivery because the channel callback owns it', async () => {
    const now = Date.UTC(2026, 5, 24, 2, 0, 0);
    jest.spyOn(Date, 'now').mockReturnValue(now);
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: false,
    });
    reengagementAgent.compose.mockResolvedValue({
      kind: 'reply',
      reply: { text: '还想看看附近岗位吗？' },
      toolCalls: [],
      scenarioCode: 'opening_no_reply',
    });

    await buildProcessor().process(makeJob());

    expect(delivery.deliver).toHaveBeenCalled();
    expect(touchLedger.markSent).toHaveBeenCalledWith(
      'sess-1:opening_no_reply:evt-1',
      'sess-1',
      now,
    );
    expect(touchLedger.markFailedOrUnknown).not.toHaveBeenCalled();
  });

  it('does not generate or deliver duplicate inflight slots', async () => {
    const runTurnEnd = jest.fn().mockResolvedValue(undefined);
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: false,
    });
    touchLedger.reserve.mockResolvedValue('duplicate_inflight');
    reengagementAgent.compose.mockResolvedValue({
      kind: 'reply',
      reply: { text: '还想看看附近岗位吗？' },
      toolCalls: [],
      scenarioCode: 'opening_no_reply',
      runTurnEnd,
    });

    await buildProcessor().process(makeJob());

    expect(touchLedger.markDeliveryAttempted).not.toHaveBeenCalled();
    expect(reengagementAgent.compose).not.toHaveBeenCalled();
    expect(delivery.deliver).not.toHaveBeenCalled();
  });

  it('does not generate or run turn-end when a duplicate sent slot is skipped', async () => {
    const runTurnEnd = jest.fn().mockResolvedValue(undefined);
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: false,
    });
    touchLedger.reserve.mockResolvedValue('duplicate_sent');
    reengagementAgent.compose.mockResolvedValue({
      kind: 'reply',
      reply: { text: '还想看看附近岗位吗？' },
      toolCalls: [],
      scenarioCode: 'opening_no_reply',
      runTurnEnd,
    });

    await buildProcessor().process(makeJob());

    expect(reengagementAgent.compose).not.toHaveBeenCalled();
    expect(delivery.deliver).not.toHaveBeenCalled();
  });

  it('runs turn-end without assistant projection when delivery fails and marks the touch unknown', async () => {
    const runTurnEnd = jest.fn().mockResolvedValue(undefined);
    const error = new Error('delivery down');
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: false,
    });
    delivery.deliver.mockRejectedValue(error);
    reengagementAgent.compose.mockResolvedValue({
      kind: 'reply',
      reply: { text: '还想看看附近岗位吗？' },
      toolCalls: [],
      scenarioCode: 'opening_no_reply',
      runTurnEnd,
    });

    await expect(buildProcessor().process(makeJob())).rejects.toThrow('delivery down');

    expect(touchLedger.markFailedOrUnknown).toHaveBeenCalledWith(
      'sess-1:opening_no_reply:evt-1',
      'unknown',
    );
    // 送达与否未知按未送达处理（HC-4）：仍完成用户侧记忆收尾，但不投影助手轮次。
  });

  it('does not mark sent or write history when the passive delivery pipeline skips sending', async () => {
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      reengagementEnabled: true,
      reengagementShadow: false,
    });
    delivery.deliver.mockResolvedValue({
      success: true,
      segmentCount: 0,
      failedSegments: 0,
      deliveredSegments: 0,
      totalTime: 0,
      skipped: true,
      skipReason: 'hosting_paused',
    });

    await buildProcessor().process(makeJob());

    expect(touchLedger.markSent).not.toHaveBeenCalled();
    expect(touchLedger.markFailedOrUnknown).toHaveBeenCalledWith(
      'sess-1:opening_no_reply:evt-1',
      'failed',
    );
    expect(tracking.trackOutcomeNotReply).toHaveBeenCalledWith(
      expect.anything(),
      'delivery_skipped',
      expect.stringMatching(/^batch_sess-1_\d+$/),
      'delivery_skipped:hosting_paused',
    );
  });

  it('processes immediately when fired outside the former delivery window', async () => {
    const now = Date.UTC(2026, 5, 24, 14, 0, 0); // 22:00 Shanghai
    jest.spyOn(Date, 'now').mockReturnValue(now);

    await buildProcessor().process(makeJob({ id: 'late-job' }));

    expect(reengagementAgent.compose).toHaveBeenCalledTimes(1);
    expect(queue.add).not.toHaveBeenCalled();
  });

  describe('store presentation group invite escalation', () => {
    const escalatedJob = () =>
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'store_presented_no_reply',
          anchorEventId: 'evt-store-2',
          anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
          escalateToGroupInvite: true,
          channelIdentity: {
            candidateName: '候选人',
            managerName: 'bot-user-1',
            botImId: 'bot-im-1',
            imContactId: 'contact-1',
          },
        },
      });

    const enableEscalation = (shadow = false) => {
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: shadow,
        reengagementScenarioRollout: {
          store_presented_no_reply: true,
          'store_presented_no_reply:invite': true,
        },
      });
      session.getReengagementState.mockResolvedValue(
        baseState({ presentedStores: [{ jobId: 519709 }], storePresentationRounds: 2 }),
      );
      session.getSessionState.mockResolvedValue({
        facts: {
          preferences: {
            city: {
              value: '上海',
              confidence: 'high',
              source: 'candidate_quote',
              evidence: '我在上海找工作',
            },
          },
        },
      });
      reengagementAgent.compose.mockResolvedValue(
        asExecution({
          kind: 'reply',
          reply: { text: '这批岗位也不感兴趣吗？稍后邀请你进兼职岗位群继续看看。' },
          generatedText: '这批岗位也不感兴趣吗？稍后邀请你进兼职岗位群继续看看。',
          toolCalls: [],
          scenarioCode: 'store_presented_no_reply',
          agentSteps: [],
        }),
      );
    };

    it('invites only after markSent succeeds, records success, and closes pending pre-booking jobs', async () => {
      const now = Date.UTC(2026, 5, 24, 2, 0, 0);
      jest.spyOn(Date, 'now').mockReturnValue(now);
      enableEscalation();

      await buildProcessor().process(escalatedJob());

      expect(groupInvite.invite).toHaveBeenCalledWith(
        expect.objectContaining({
          corpId: 'corp-1',
          userId: 'user-1',
          sessionId: 'sess-1',
          botImId: 'bot-im-1',
          botUserId: 'bot-user-1',
          contactWxid: 'user-1',
          city: '上海',
          turnKey: 'batch_sess-1_1782266400000',
        }),
      );
      expect(touchLedger.markSent.mock.invocationCallOrder[0]).toBeLessThan(
        groupInvite.invite.mock.invocationCallOrder[0],
      );
      expect(tracking.trackGroupInviteResult).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ success: true, groupName: '上海兼职群' }),
      );
      expect(scheduler.stopPendingJobsForSessionScenario).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionRef,
          reason: 'candidate_invited_to_group',
        }),
      );
    });

    it('records a failed invite without retrying or rolling back the delivered copy', async () => {
      enableEscalation();
      groupInvite.invite.mockResolvedValue({ success: false, reason: 'group_full' });

      await buildProcessor().process(escalatedJob());

      expect(delivery.deliver).toHaveBeenCalledTimes(1);
      expect(touchLedger.markSent).toHaveBeenCalledTimes(1);
      expect(groupInvite.invite).toHaveBeenCalledTimes(1);
      expect(tracking.trackGroupInviteResult).toHaveBeenCalledWith(expect.anything(), {
        success: false,
        reason: 'group_full',
      });
      expect(scheduler.stopPendingJobsForSessionScenario).not.toHaveBeenCalled();
      expect(touchLedger.markFailedOrUnknown).not.toHaveBeenCalled();
    });

    it('skips the invite with a ledger reason when session facts have no intent city', async () => {
      enableEscalation();
      session.getSessionState.mockResolvedValue({ facts: null });

      await buildProcessor().process(escalatedJob());

      expect(groupInvite.invite).not.toHaveBeenCalled();
      expect(tracking.trackGroupInviteResult).toHaveBeenCalledWith(expect.anything(), {
        success: false,
        skipped: true,
        reason: 'no_city',
      });
      expect(touchLedger.markSent).toHaveBeenCalled();
    });

    it('treats alreadyInGroup as a successful closeout without another escalation task', async () => {
      enableEscalation();
      groupInvite.invite.mockResolvedValue({
        success: true,
        alreadyInGroup: true,
        groupName: '上海兼职群',
      });

      await buildProcessor().process(escalatedJob());

      expect(groupInvite.invite).toHaveBeenCalledTimes(1);
      expect(tracking.trackGroupInviteResult).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ success: true, alreadyInGroup: true }),
      );
      expect(scheduler.stopPendingJobsForSessionScenario).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'candidate_already_in_group' }),
      );
    });

    it('never calls invite in shadow mode', async () => {
      enableEscalation(true);

      await buildProcessor().process(escalatedJob());

      expect(reengagementAgent.compose).toHaveBeenCalledWith(
        expect.objectContaining({
          jobData: expect.objectContaining({ escalateToGroupInvite: true }),
        }),
      );
      expect(delivery.deliver).not.toHaveBeenCalled();
      expect(touchLedger.markSent).not.toHaveBeenCalled();
      expect(groupInvite.invite).not.toHaveBeenCalled();
    });

    it('degrades to ordinary store copy when the invite child key is explicitly off', async () => {
      enableEscalation();
      // 0820 裁定后子键缺省开：验证降级路径必须显式关子键
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: false,
        reengagementScenarioRollout: {
          store_presented_no_reply: true,
          'store_presented_no_reply:invite': false,
        },
      });

      await buildProcessor().process(escalatedJob());

      expect(reengagementAgent.compose).toHaveBeenCalledWith(
        expect.objectContaining({
          jobData: expect.objectContaining({ escalateToGroupInvite: false }),
        }),
      );
      expect(delivery.deliver).toHaveBeenCalledTimes(1);
      expect(groupInvite.invite).not.toHaveBeenCalled();
    });

    it('keeps non-reply outcomes physically unable to reach invite', async () => {
      enableEscalation();
      reengagementAgent.compose.mockResolvedValue(
        asExecution({
          kind: 'skipped',
          toolCalls: [],
          scenarioCode: 'store_presented_no_reply',
          agentSteps: [],
        }),
      );

      await buildProcessor().process(escalatedJob());

      expect(delivery.deliver).not.toHaveBeenCalled();
      expect(touchLedger.markSent).not.toHaveBeenCalled();
      expect(groupInvite.invite).not.toHaveBeenCalled();
    });

    it('keeps failed or unknown delivery physically unable to reach invite', async () => {
      enableEscalation();
      delivery.deliver.mockRejectedValue(new Error('gateway timeout'));

      await expect(buildProcessor().process(escalatedJob())).rejects.toThrow('gateway timeout');

      expect(touchLedger.markSent).not.toHaveBeenCalled();
      expect(groupInvite.invite).not.toHaveBeenCalled();
      expect(touchLedger.markFailedOrUnknown).toHaveBeenCalledWith(
        'sess-1:store_presented_no_reply:evt-store-2',
        'unknown',
      );
    });

    it('keeps an explicitly skipped delivery physically unable to reach invite', async () => {
      enableEscalation();
      delivery.deliver.mockResolvedValue({
        success: true,
        segmentCount: 0,
        failedSegments: 0,
        deliveredSegments: 0,
        totalTime: 0,
        skipped: true,
        skipReason: 'hosting_paused',
      });

      await buildProcessor().process(escalatedJob());

      expect(touchLedger.markSent).not.toHaveBeenCalled();
      expect(groupInvite.invite).not.toHaveBeenCalled();
      expect(touchLedger.markFailedOrUnknown).toHaveBeenCalledWith(
        'sess-1:store_presented_no_reply:evt-store-2',
        'failed',
      );
    });
  });

  describe('聊天约定时间≠工单时间（PRD R1 改动 3）', () => {
    const anchorAt = Date.UTC(2026, 8, 14, 6, 5, 35);
    const workOrderInterviewAt = Date.UTC(2026, 8, 16, 6, 0, 0); // 09-16 14:00 上海
    const chatAgreedInterviewAt = Date.UTC(2026, 8, 16, 7, 0, 0); // 09-16 15:00 上海
    const mismatch = {
      workOrderId: 464965,
      workOrderInterviewAt,
      chatAgreedInterviewTime: '2026-09-16 15:00',
      chatAgreedInterviewAt,
      evidence: '招募经理 09-15 说「通知明天下午 15 点面试」',
    };
    const reminderJob = () =>
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'interview_reminder',
          anchorEventId: 'wo464965:iv1789538400000',
          anchorAt,
          workOrderId: 464965,
          channelIdentity: { botImId: 'bot-1', imContactId: 'contact-1', candidateName: '候选人A' },
        },
      });

    beforeEach(() => {
      jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 16, 5, 0, 0));
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 464965,
        currentStatus: '约面成功',
        interviewTime: '2026-09-16 14:00',
        brandName: '瑞幸',
      });
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: false,
      });
      reengagementAgent.compose.mockResolvedValue(
        asExecution(
          {
            kind: 'skipped',
            generatedText: undefined,
            toolCalls: [],
            scenarioCode: 'interview_reminder',
            agentSteps: [],
          },
          { validationReason: 'chat_interview_time_mismatch', chatInterviewTimeMismatch: mismatch },
        ),
      );
    });

    it('真发链路：不发、给运营发「请改工单」提醒（带工单号与两个时间、不暂停托管）、落 skipped', async () => {
      await buildProcessor().process(reminderJob());

      expect(delivery.deliver).not.toHaveBeenCalled();
      expect(touchLedger.acquireOnce).toHaveBeenCalledWith(
        `chat_interview_time_mismatch:wo464965:iv${workOrderInterviewAt}:chat${chatAgreedInterviewAt}`,
      );
      expect(handoffRecorder.record).toHaveBeenCalledWith(
        expect.objectContaining({
          reasonCode: 'chat_interview_time_mismatch',
          workOrderId: 464965,
          stage: 'interview_reminder',
          idempotencyKey: `sess-1:chat_interview_time_mismatch:wo464965:iv${workOrderInterviewAt}:chat${chatAgreedInterviewAt}`,
        }),
      );
      expect(handoffNotifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          reasonCode: 'chat_interview_time_mismatch',
          workOrderId: 464965,
          hostingPaused: false,
          contactName: '候选人A',
          reason: expect.stringContaining('2026/9/16 15:00'),
          currentMessageContent: expect.stringContaining('工单面试时间 2026/9/16 14:00'),
          diagnostics: expect.objectContaining({
            chatAgreedInterviewTime: '2026-09-16 15:00',
            workOrderInterviewAt,
            hostingPaused: false,
          }),
        }),
      );
      expect(handoffNotifier.notify.mock.calls[0][0].reason).toContain('工单 464965');
      expect(tracking.trackOutcomeNotReply).toHaveBeenCalledWith(
        expect.anything(),
        'skipped',
        expect.any(String),
        'chat_interview_time_mismatch',
        { kind: 'chat_interview_time_mismatch', ...mismatch },
      );
      expect(touchLedger.markFailedOrUnknown).toHaveBeenCalledWith(expect.any(String), 'failed');
    });

    it('Redis 幂等：同一工单同一对时间已提醒过则不再发卡片', async () => {
      touchLedger.acquireOnce.mockResolvedValue(false);

      await buildProcessor().process(reminderJob());

      expect(handoffRecorder.record).not.toHaveBeenCalled();
      expect(handoffNotifier.notify).not.toHaveBeenCalled();
      expect(tracking.trackOutcomeNotReply).toHaveBeenCalledWith(
        expect.anything(),
        'skipped',
        expect.any(String),
        'chat_interview_time_mismatch',
        expect.objectContaining({ kind: 'chat_interview_time_mismatch' }),
      );
    });

    it('shadow 链路只记录不打扰运营', async () => {
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: true,
      });

      await buildProcessor().process(reminderJob());

      expect(handoffNotifier.notify).not.toHaveBeenCalled();
      expect(tracking.trackShadow).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          reason: 'chat_interview_time_mismatch',
          stopContext: { kind: 'chat_interview_time_mismatch', ...mismatch },
        }),
      );
    });
  });

  describe('二次触发追溯落库埋点', () => {
    const expectedIdentity = expect.objectContaining({
      sessionId: 'sess-1',
      scenarioCode: 'opening_no_reply',
      anchorEventId: 'evt-1',
    });

    beforeEach(() => {
      // 前序用例会固定 Date.now；追溯断言使用稳定时间。
      jest.restoreAllMocks();
      jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 5, 24, 2, 0, 0));
    });

    it('tracks disabled when the master switch is off at fire time', async () => {
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: false,
        reengagementShadow: true,
      });

      await buildProcessor().process(makeJob());

      expect(tracking.trackDisabledAtFire).toHaveBeenCalledWith(expectedIdentity);
    });

    it('tracks stopped with reason when stop condition hits', async () => {
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));

      await buildProcessor().process(makeJob());

      expect(tracking.trackStopped).toHaveBeenCalledWith(expectedIdentity, 'terminal:booked');
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('does not apply session cooldown to time-anchored interview reminders', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 5, 24, 5, 0, 0));
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        interviewTime: '2026-06-24 14:00',
      });
      touchLedger.isInSessionTouchCooldown.mockResolvedValue(true);
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
      await buildProcessor().process(
        makeJob({
          data: {
            sessionRef,
            scenarioCode: 'interview_reminder',
            anchorEventId: 'evt-b',
            anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
            workOrderId: 555,
            expectedInterviewAt: Date.UTC(2026, 5, 24, 6, 0, 0),
          },
        }),
      );

      expect(tracking.trackStopped).not.toHaveBeenCalledWith(
        expect.anything(),
        'session_touch_cooldown',
      );
      expect(reengagementAgent.compose).toHaveBeenCalled();
    });

    it('tracks frequency block', async () => {
      touchLedger.isOverFrequencyLimit.mockResolvedValue(true);

      await buildProcessor().process(makeJob());

      expect(tracking.trackFrequencyBlocked).toHaveBeenCalledWith(expectedIdentity);
    });

    it('tracks session touch cooldown before generating', async () => {
      touchLedger.isInSessionTouchCooldown.mockResolvedValue(true);

      await buildProcessor().process(makeJob());

      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expectedIdentity,
        'session_touch_cooldown',
      );
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('tracks shadow with generated text', async () => {
      reengagementAgent.compose.mockResolvedValue(
        asExecution(
          {
            kind: 'reply',
            reply: { text: '还在考虑吗？' },
            generatedText: '还在考虑吗？',
            toolCalls: [],
            scenarioCode: 'opening_no_reply',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
          {
            agentRequest: {
              modelId: 'openai/gpt-5.1',
              system: 'system prompt',
              messages: [{ role: 'user', content: '[系统主动跟进]' }],
            },
          },
        ),
      );

      await buildProcessor().process(makeJob());

      expect(reengagementAgent.compose).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: expect.stringMatching(/^batch_sess-1_\d+$/),
          scenario: expect.objectContaining({ code: 'opening_no_reply' }),
        }),
      );
      expect(tracking.trackShadow).toHaveBeenCalledWith(
        expectedIdentity,
        expect.objectContaining({
          outcomeKind: 'reply',
          generatedText: '还在考虑吗？',
          reason: 'shadow_mode',
          batchId: expect.stringMatching(/^batch_sess-1_\d+$/),
        }),
      );
      expect(touchLedger.markSent).not.toHaveBeenCalled();
      expect(messageTracking.recordProactiveTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 'sess-1',
          status: 'success',
          scenario: 'reengagement:opening_no_reply',
          messageId: expect.stringMatching(/^batch_sess-1_\d+$/),
          batchId: expect.stringMatching(/^batch_sess-1_\d+$/),
          replyPreview: '还在考虑吗？',
          tokenUsage: 15,
          agentInvocation: expect.objectContaining({
            request: expect.objectContaining({
              agentRequest: expect.objectContaining({
                modelId: 'openai/gpt-5.1',
                system: 'system prompt',
              }),
              dispatchMode: 'proactive',
              proactiveDirective: expect.stringContaining('开场已发'),
            }),
            response: expect.objectContaining({
              reply: expect.objectContaining({ content: '还在考虑吗？' }),
              timings: expect.objectContaining({
                durations: expect.objectContaining({
                  aiStartToAiEndMs: expect.any(Number),
                  totalMs: expect.any(Number),
                }),
              }),
            }),
          }),
        }),
      );
      // 观测 P1-5：主动回合没有首字时刻，不得写伪 TTFT——ttftMs 列与仓储兜底读的
      // timings.durations.requestToFirstTextDeltaMs 两处都必须缺席，否则 avg_ttft 被系统性拉高。
      const proactiveRecord = messageTracking.recordProactiveTurn.mock.calls[0][0] as {
        ttftMs?: number;
        agentInvocation: { response: { timings: { durations: Record<string, unknown> } } };
      };
      expect(proactiveRecord.ttftMs).toBeUndefined();
      expect(proactiveRecord.agentInvocation.response.timings.durations).not.toHaveProperty(
        'requestToFirstTextDeltaMs',
      );
    });

    it('tracks reserved → attempted → sent along the real delivery path', async () => {
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: false,
      });
      reengagementAgent.compose.mockResolvedValue({
        kind: 'reply',
        reply: { text: '明天见！' },
        toolCalls: [],
        scenarioCode: 'opening_no_reply',
        runTurnEnd: jest.fn().mockResolvedValue(undefined),
      });

      await buildProcessor().process(makeJob());

      expect(tracking.trackReserved).toHaveBeenCalledWith(expectedIdentity);
      expect(tracking.trackDeliveryAttempted).toHaveBeenCalledWith(expectedIdentity);
      expect(tracking.trackSent).toHaveBeenCalledWith(
        expectedIdentity,
        '明天见！',
        expect.stringMatching(/^batch_sess-1_\d+$/),
      );
      expect(touchLedger.markSent).toHaveBeenCalledWith(
        'sess-1:opening_no_reply:evt-1',
        'sess-1',
        Date.UTC(2026, 5, 24, 2, 0, 0),
      );
      // 投递成功的主动回合落一行消息处理流水（message_id = batchId）
      expect(messageTracking.recordProactiveTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 'sess-1',
          status: 'success',
          replyPreview: '明天见！',
          messageId: expect.stringMatching(/^batch_sess-1_\d+$/),
          batchId: expect.stringMatching(/^batch_sess-1_\d+$/),
        }),
      );
    });

    it('tracks unknown when delivery throws', async () => {
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: false,
      });
      reengagementAgent.compose.mockResolvedValue({
        kind: 'reply',
        reply: { text: 'hi' },
        toolCalls: [],
        scenarioCode: 'opening_no_reply',
        runTurnEnd: jest.fn().mockResolvedValue(undefined),
      });
      delivery.deliver.mockRejectedValue(new Error('gateway timeout'));

      const job: Job<FollowUpJob> = makeJob();
      job.data.anchorAt = Date.now() - 60_000;
      job.data.channelIdentity = { botImId: 'scheduled-bot' };
      await expect(buildProcessor().process(job)).rejects.toThrow('gateway timeout');

      expect(tracking.trackDeliveryUnknown).toHaveBeenCalledWith(
        expectedIdentity,
        'gateway timeout',
        expect.stringMatching(/^batch_sess-1_\d+$/),
      );
      expect(tracking.trackSent).not.toHaveBeenCalled();
      // 投递状态不明也落流水（failure），排障时能看到该回合的完整生成轨迹
      expect(messageTracking.recordProactiveTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 'sess-1',
          status: 'failure',
          error: 'gateway timeout',
          botImId: 'scheduled-bot',
          sourceOccurredAt: job.data.anchorAt,
          receivedAt: Date.now(),
        }),
      );
    });

    it('tracks duplicate when the touch slot is already taken', async () => {
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: false,
      });
      touchLedger.reserve.mockResolvedValue('duplicate_sent');

      await buildProcessor().process(makeJob());

      expect(tracking.trackDuplicate).toHaveBeenCalledWith(expectedIdentity, 'duplicate_sent');
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });
  });

  describe('存量任务渠道身份兜底', () => {
    beforeEach(() => {
      jest.restoreAllMocks();
      // 10:00 上海，投递窗口内
      jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 5, 24, 2, 0, 0));
      reengagementAgent.compose.mockResolvedValue({
        kind: 'reply',
        reply: { text: '还在考虑吗？' },
        toolCalls: [],
        scenarioCode: 'opening_no_reply',
        runTurnEnd: jest.fn().mockResolvedValue(undefined),
      });
    });

    it('用锚点核定的 Bot 和来源时间记录流水，保留实际处理时间', async () => {
      const receivedAt = Date.now();
      const anchorAt = receivedAt - 60_000;
      tracking.resolveChannelIdentity.mockResolvedValue({
        candidateName: '张三',
        managerName: 'bot-user-1',
        botImId: 'qa-bot',
      });

      const job: Job<FollowUpJob> = makeJob();
      job.data.anchorAt = anchorAt;
      await buildProcessor().process(job);

      expect(tenants.historicalBot).toHaveBeenCalledWith('sess-1', anchorAt);
      expect(tracking.resolveChannelIdentity).toHaveBeenCalledWith('sess-1', 'qa-bot');
      expect(tracking.trackShadow).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sess-1',
          candidateName: '张三',
          managerName: 'bot-user-1',
          botImId: 'qa-bot',
        }),
        expect.anything(),
      );
      expect(messageTracking.recordProactiveTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          botImId: 'qa-bot',
          sourceOccurredAt: anchorAt,
          receivedAt,
          agentInvocation: expect.objectContaining({
            request: expect.objectContaining({
              imBotId: 'qa-bot',
              sourceOccurredAt: anchorAt,
              acceptedAt: receivedAt,
            }),
          }),
        }),
      );
    });

    it('skips the fallback lookup when the job payload already carries identity', async () => {
      await buildProcessor().process(
        makeJob({
          data: {
            sessionRef,
            scenarioCode: 'opening_no_reply',
            anchorEventId: 'evt-1',
            anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
            channelIdentity: { candidateName: '李四', managerName: 'bot-2', botImId: 'wxid-2' },
          },
        }),
      );

      expect(tracking.resolveChannelIdentity).not.toHaveBeenCalled();
      expect(tracking.trackShadow).toHaveBeenCalledWith(
        expect.objectContaining({ candidateName: '李四' }),
        expect.anything(),
      );
    });

    it('completes a sweep-provided onboarding bot identity with the delivery recipient', async () => {
      tracking.resolveChannelIdentity.mockResolvedValue({
        candidateName: '张三',
        managerName: '经理A',
        botImId: 'stale-bot',
        imContactId: 'contact-1',
      });
      sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 901, currentStatus: '面试成功' });
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));

      await buildProcessor().process(
        makeJob({
          data: {
            sessionRef,
            scenarioCode: 'post_interview_onboarding',
            anchorEventId: 'wo901:pass',
            anchorAt: Date.UTC(2026, 5, 21, 2, 0, 0),
            workOrderId: 901,
            channelIdentity: { botImId: 'event-bot' },
          },
        }),
      );

      expect(tracking.resolveChannelIdentity).toHaveBeenCalledWith('sess-1', 'event-bot');
      expect(reengagementAgent.compose).toHaveBeenCalledWith(
        expect.objectContaining({
          jobData: expect.objectContaining({ channelIdentity: { botImId: 'event-bot' } }),
        }),
      );
      expect(tracking.trackShadow).toHaveBeenCalledWith(
        expect.objectContaining({ botImId: 'event-bot', imContactId: 'contact-1' }),
        expect.anything(),
      );
    });

    it('昵称补全失败时仍使用锚点已核实的 Bot 记录触达和流水', async () => {
      tracking.resolveChannelIdentity.mockRejectedValue(new Error('db down'));

      await buildProcessor().process(makeJob());

      expect(tracking.trackShadow).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'sess-1', scenarioCode: 'opening_no_reply' }),
        expect.anything(),
      );
      const identityArg = tracking.trackShadow.mock.calls[0][0] as Record<string, unknown>;
      expect(identityArg.candidateName).toBeUndefined();
      expect(identityArg.botImId).toBe('qa-bot');
      expect(messageTracking.recordProactiveTurn).toHaveBeenCalledWith(
        expect.objectContaining({ botImId: 'qa-bot' }),
      );
    });

    it('触发事件缺少组织归属时跳过投递', async () => {
      tenants.resolve.mockResolvedValue([null]);
      await buildProcessor().process(makeJob());
      expect(messageTracking.recordProactiveTurn).not.toHaveBeenCalled();
      expect(delivery.deliver).not.toHaveBeenCalled();
    });

    it('缺少触发时间的旧任务不以当前时间补组织', async () => {
      const job: Job<FollowUpJob> = makeJob();
      job.data.anchorAt = Number.NaN;
      await buildProcessor().process(job);
      expect(tenants.historicalBot).not.toHaveBeenCalled();
      expect(messageTracking.recordProactiveTurn).not.toHaveBeenCalled();
      expect(delivery.deliver).not.toHaveBeenCalled();
    });
  });

  describe('报名后到点核验（外部取消/已面试/改期）', () => {
    const anchorAt = Date.UTC(2026, 5, 24, 2, 0, 0);
    // 期望面试时间：2026-06-25 14:00 Shanghai
    const expectedInterviewAt = Date.UTC(2026, 5, 25, 6, 0, 0);

    const bookingJob = (over: Partial<Record<string, unknown>> = {}) =>
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'interview_reminder',
          anchorEventId: 'evt-b',
          anchorAt,
          workOrderId: 555,
          expectedInterviewAt,
          ...over,
        },
      });

    beforeEach(() => {
      jest.restoreAllMocks();
      // 10:30 Shanghai，投递窗口内
      jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 5, 24, 2, 30, 0));
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
      reengagementAgent.compose.mockResolvedValue({
        kind: 'reply',
        reply: { text: '面试提醒' },
        toolCalls: [],
        scenarioCode: 'interview_reminder',
        runTurnEnd: jest.fn().mockResolvedValue(undefined),
      });
    });

    describe('等通知岗：工单在途但无面试时间（PRD R1 改动 6）', () => {
      it.each(['interview_reminder', 'post_interview_followup'] as const)(
        '解析任务 %s：走 scheduler 的 missing_interview_time 落库分支正常结束，不抛错重试',
        async (scenarioCode) => {
          sponge.getWorkOrderById.mockResolvedValue({
            workOrderId: 555,
            currentStatus: '约面待确认',
            signUpTime: '2026-06-24 10:00',
          });
          scheduler.scheduleFollowUp.mockResolvedValue({
            scheduled: false,
            reason: 'missing_interview_time',
          });

          await expect(
            buildProcessor().process(
              bookingJob({
                scenarioCode,
                resolveBookingAtFire: true,
                expectedInterviewAt: undefined,
              }),
            ),
          ).resolves.toBeUndefined();

          expect(scheduler.scheduleFollowUp).toHaveBeenCalledTimes(1);
          expect(scheduler.scheduleFollowUp).toHaveBeenCalledWith(
            expect.objectContaining({
              scenarioCode,
              anchorEventId: 'evt-b',
              workOrderId: 555,
              state: expect.objectContaining({ terminal: 'booked' }),
            }),
          );
          expect(scheduler.scheduleFollowUp.mock.calls[0][0].state.interviewAt).toBeUndefined();
          expect(tracking.trackStopped).not.toHaveBeenCalled();
          expect(reengagementAgent.compose).not.toHaveBeenCalled();
          // 满 3 天复核只从提醒场景排一次（Bull 同 jobId 兜底去重）
          if (scenarioCode === 'interview_reminder') {
            expect(scheduler.scheduleInterviewSlotCheck).toHaveBeenCalledWith({
              sessionRef,
              workOrderId: 555,
              signUpAt: Date.UTC(2026, 5, 24, 2, 0, 0),
              channelIdentity: { botImId: 'qa-bot' },
            });
          } else {
            expect(scheduler.scheduleInterviewSlotCheck).not.toHaveBeenCalled();
          }
        },
      );

      it('工单缺 signUpTime 时复核从解析时刻起算 3 天', async () => {
        sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 555, currentStatus: '约面成功' });

        await buildProcessor().process(
          bookingJob({ resolveBookingAtFire: true, expectedInterviewAt: undefined }),
        );

        expect(scheduler.scheduleInterviewSlotCheck).toHaveBeenCalledWith(
          expect.objectContaining({ signUpAt: Date.UTC(2026, 5, 24, 2, 30, 0) }),
        );
      });

      const slotCheckJob = () =>
        bookingJob({
          anchorEventId: 'wo555:interview_slot_check',
          expectedInterviewAt: undefined,
          interviewSlotCheck: true,
          channelIdentity: { botImId: 'bot-1', candidateName: '候选人B' },
        });

      it('满 3 天复核：仍无面试时间且工单在途 → 发 interview_slot_coordination 运营任务（不暂停托管、幂等）', async () => {
        sponge.getWorkOrderById.mockResolvedValue({
          workOrderId: 555,
          currentStatus: '约面待确认',
          signUpTime: '2026-06-21 10:00',
          brandName: '瑞幸',
        });

        await buildProcessor().process(slotCheckJob());

        expect(touchLedger.acquireOnce).toHaveBeenCalledWith('interview_slot_coordination:wo555');
        expect(handoffRecorder.record).toHaveBeenCalledWith(
          expect.objectContaining({
            reasonCode: 'interview_slot_coordination',
            workOrderId: 555,
            stage: 'interview_reminder',
            idempotencyKey: 'sess-1:interview_slot_coordination:wo555',
          }),
        );
        expect(handoffNotifier.notify).toHaveBeenCalledWith(
          expect.objectContaining({
            reasonCode: 'interview_slot_coordination',
            workOrderId: 555,
            hostingPaused: false,
            contactName: '候选人B',
            currentMessageContent: expect.stringContaining('面试时间为空'),
            diagnostics: expect.objectContaining({ signUpTime: '2026-06-21 10:00' }),
          }),
        );
        expect(tracking.trackStopped).toHaveBeenCalledWith(
          expect.objectContaining({ anchorEventId: 'wo555:interview_slot_check' }),
          'interview_slot_coordination_dispatched',
        );
        expect(reengagementAgent.compose).not.toHaveBeenCalled();
        expect(scheduler.scheduleFollowUp).not.toHaveBeenCalled();
      });

      it('满 3 天复核：面试时间已出现 → 静默结束，不重排（重排交后续对账）', async () => {
        sponge.getWorkOrderById.mockResolvedValue({
          workOrderId: 555,
          currentStatus: '约面成功',
          interviewTime: '2026-06-28 14:00',
        });

        await buildProcessor().process(slotCheckJob());

        expect(tracking.trackStopped).toHaveBeenCalledWith(
          expect.anything(),
          'interview_time_resolved',
        );
        expect(handoffNotifier.notify).not.toHaveBeenCalled();
        expect(scheduler.scheduleFollowUp).not.toHaveBeenCalled();
      });

      it('满 3 天复核：工单已不在途 → 按工单原因停止', async () => {
        sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 555, currentStatus: '约面取消' });

        await buildProcessor().process(slotCheckJob());

        expect(tracking.trackStopped).toHaveBeenCalledWith(
          expect.anything(),
          'work_order_not_active:约面取消',
        );
        expect(handoffNotifier.notify).not.toHaveBeenCalled();
      });

      it('满 3 天复核：同工单已提醒过 → 不重复发卡片', async () => {
        touchLedger.acquireOnce.mockResolvedValue(false);
        sponge.getWorkOrderById.mockResolvedValue({
          workOrderId: 555,
          currentStatus: '约面待确认',
        });

        await buildProcessor().process(slotCheckJob());

        expect(handoffRecorder.record).not.toHaveBeenCalled();
        expect(handoffNotifier.notify).not.toHaveBeenCalled();
        expect(tracking.trackStopped).toHaveBeenCalledWith(
          expect.anything(),
          'interview_slot_coordination_already_dispatched',
        );
      });
    });

    it('stops when the work order was cancelled outside the chat', async () => {
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面取消',
      });

      await buildProcessor().process(bookingJob());

      expect(sponge.getWorkOrderById).toHaveBeenCalledWith(555, { botImId: 'qa-bot' });
      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.objectContaining({ scenarioCode: 'interview_reminder' }),
        'work_order_not_active:约面取消',
      );
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('resolves a newly booked work order before scheduling the formal delayed job', async () => {
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        jobId: 9002,
        currentStatus: '约面成功',
        interviewTime: '2026-06-25 14:00',
      });
      sponge.fetchJobs.mockResolvedValue({
        total: 1,
        jobs: [
          {
            interviewProcess: {
              firstInterview: {
                firstInterviewWay: 'AI面试',
              },
            },
          },
        ],
      });

      await buildProcessor().process(
        bookingJob({
          resolveBookingAtFire: true,
          expectedInterviewAt: undefined,
          interviewType: undefined,
        }),
      );

      expect(scheduler.scheduleFollowUp).toHaveBeenCalledWith(
        expect.objectContaining({
          scenarioCode: 'interview_reminder',
          workOrderId: 555,
          expectedInterviewAt,
          interviewType: 'AI面试',
        }),
      );
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('schedules both arrival reminder and d2 confirmation when signup gap is at least 3 Shanghai days', async () => {
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        signUpTime: '2026-06-24 09:00',
        interviewTime: '2026-06-27 14:00',
      });

      await buildProcessor().process(
        bookingJob({ resolveBookingAtFire: true, expectedInterviewAt: undefined }),
      );

      expect(scheduler.scheduleFollowUp).toHaveBeenCalledTimes(2);
      expect(scheduler.scheduleFollowUp).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          anchorEventId: `wo555:iv${Date.UTC(2026, 5, 27, 6)}:interview_reminder:d2`,
          touchVariant: 'd2_confirm',
        }),
      );
    });

    it('schedules only arrival reminder when signup gap is under 3 Shanghai days', async () => {
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        signUpTime: '2026-06-25 09:00',
        interviewTime: '2026-06-27 14:00',
      });

      await buildProcessor().process(
        bookingJob({ resolveBookingAtFire: true, expectedInterviewAt: undefined }),
      );

      expect(scheduler.scheduleFollowUp).toHaveBeenCalledTimes(1);
      expect(tracking.trackScheduleSkipped).toHaveBeenCalledWith(
        expect.objectContaining({ anchorEventId: expect.stringMatching(/:d2$/) }),
        'signup_interview_gap_lt_3d',
      );
    });

    it('fails closed and skips d2 confirmation when signUpTime is missing', async () => {
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        interviewTime: '2026-06-27 14:00',
      });

      await buildProcessor().process(
        bookingJob({ resolveBookingAtFire: true, expectedInterviewAt: undefined }),
      );

      expect(scheduler.scheduleFollowUp).toHaveBeenCalledTimes(1);
      expect(tracking.trackScheduleSkipped).toHaveBeenCalledWith(
        expect.anything(),
        'signup_interview_gap_lt_3d',
      );
    });

    it('uses the d2 delay child key during fire-time calibration', async () => {
      (Date.now as jest.Mock).mockReturnValue(Date.UTC(2026, 5, 25, 6));
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: true,
        reengagementScenarioDelayMinutes: {
          interview_reminder: 60,
          'interview_reminder:d2': 2880,
        },
      });
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        signUpTime: '2026-06-23 09:00',
        interviewTime: '2026-06-27 14:00',
      });

      await buildProcessor().process(
        bookingJob({
          anchorEventId: `wo555:iv${Date.UTC(2026, 5, 27, 6)}:interview_reminder:d2`,
          touchVariant: 'd2_confirm',
        }),
      );

      expect(tracking.trackStopped).not.toHaveBeenCalledWith(
        expect.anything(),
        'interview_time_changed',
      );
      expect(scheduler.scheduleFollowUp).not.toHaveBeenCalled();
      expect(reengagementAgent.compose).toHaveBeenCalled();
    });

    it('stops d2 confirmation when the interview is less than 24 hours away', async () => {
      (Date.now as jest.Mock).mockReturnValue(Date.UTC(2026, 5, 26, 7));
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        signUpTime: '2026-06-23 09:00',
        interviewTime: '2026-06-27 14:00',
      });

      await buildProcessor().process(bookingJob({ touchVariant: 'd2_confirm' }));

      expect(tracking.trackStopped).toHaveBeenCalledWith(expect.anything(), 'interview_too_close');
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('rechecks the signup gap for a d2 task at fire time', async () => {
      (Date.now as jest.Mock).mockReturnValue(Date.UTC(2026, 5, 25, 6));
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        signUpTime: '2026-06-25 09:00',
        interviewTime: '2026-06-27 14:00',
      });

      await buildProcessor().process(bookingJob({ touchVariant: 'd2_confirm' }));

      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'signup_interview_gap_lt_3d',
      );
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('does not create a d2 replacement when rescheduling makes the signup gap ineligible', async () => {
      (Date.now as jest.Mock).mockReturnValue(Date.UTC(2026, 5, 25, 6));
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        signUpTime: '2026-06-29 09:00',
        interviewTime: '2026-07-01 14:00',
      });

      await buildProcessor().process(bookingJob({ touchVariant: 'd2_confirm' }));

      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'signup_interview_gap_lt_3d',
      );
      expect(scheduler.scheduleFollowUp).not.toHaveBeenCalled();
    });

    it('keeps d2 in shadow when its child key is explicitly off without affecting arrival reminder rollout', async () => {
      // 0820 裁定后子键缺省开：验证单独关 d2 必须显式 false
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: false,
        reengagementScenarioRollout: {
          interview_reminder: true,
          'interview_reminder:d2': false,
        },
        reengagementScenarioDelayMinutes: { 'interview_reminder:d2': 2880 },
      });
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        signUpTime: '2026-06-23 09:00',
        interviewTime: '2026-06-27 14:00',
      });
      (Date.now as jest.Mock).mockReturnValue(Date.UTC(2026, 5, 25, 6));

      await buildProcessor().process(bookingJob({ touchVariant: 'd2_confirm' }));

      expect(tracking.trackShadow).toHaveBeenCalled();
      expect(delivery.deliver).not.toHaveBeenCalled();

      tracking.trackShadow.mockClear();
      reengagementAgent.compose.mockClear();
      (Date.now as jest.Mock).mockReturnValue(Date.UTC(2026, 5, 27, 5));
      await buildProcessor().process(bookingJob());

      expect(tracking.trackShadow).not.toHaveBeenCalled();
      expect(delivery.deliver).toHaveBeenCalledTimes(1);
    });

    it('does not create formal delayed jobs for a non-active resolved work order', async () => {
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面取消',
      });

      await buildProcessor().process(
        bookingJob({
          resolveBookingAtFire: true,
          expectedInterviewAt: undefined,
          interviewType: undefined,
        }),
      );

      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'work_order_not_active:约面取消',
      );
      expect(scheduler.scheduleFollowUp).not.toHaveBeenCalled();
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('passes the per-bot token context to the sponge work-order lookup', async () => {
      // 多 bot 企业 per-bot token ≠ 全局 fallback，不带 botImId 查工单会静默 miss，
      // 外部取消检测会整条失效。
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面取消',
      });

      await buildProcessor().process(
        bookingJob({ channelIdentity: { botImId: 'bot-1', candidateName: '张三' } }),
      );

      expect(sponge.getWorkOrderById).toHaveBeenCalledWith(555, { botImId: 'bot-1' });
      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'work_order_not_active:约面取消',
      );
    });

    it('stops the reminder when the interview already happened', async () => {
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '面试成功',
      });

      await buildProcessor().process(bookingJob());

      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'work_order_not_active:面试成功',
      );
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('stops post_interview_followup when the interview result is already known', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 5, 25, 7, 0, 0));
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '面试成功',
        interviewTime: '2026-06-25 14:00',
      });

      await buildProcessor().process(bookingJob({ scenarioCode: 'post_interview_followup' }));

      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'work_order_not_active:面试成功',
      );
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it.each(['约面待确认', '约面成功'])(
      'allows the semantic gate for active work-order status %s',
      async (currentStatus) => {
        jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 5, 25, 8, 0, 0));
        sponge.getWorkOrderById.mockResolvedValue({
          workOrderId: 555,
          currentStatus,
          interviewTime: '2026-06-25 14:00',
        });

        await buildProcessor().process(bookingJob({ scenarioCode: 'post_interview_followup' }));

        expect(tracking.trackStopped).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('work_order_not_active:'),
        );
        expect(reengagementAgent.compose).toHaveBeenCalled();
      },
    );

    it.each(['约面失败', '约面取消', '面试失败', '面试成功', '上岗失败', '上岗成功', '已离职'])(
      'stops both post-booking scenarios for non-active status %s',
      async (currentStatus) => {
        sponge.getWorkOrderById.mockResolvedValue({
          workOrderId: 555,
          currentStatus,
          interviewTime: '2026-06-25 14:00',
        });

        await buildProcessor().process(bookingJob({ scenarioCode: 'post_interview_followup' }));

        expect(tracking.trackStopped).toHaveBeenCalledWith(
          expect.anything(),
          `work_order_not_active:${currentStatus}`,
        );
        expect(reengagementAgent.compose).not.toHaveBeenCalled();
      },
    );

    it('fails closed when the work-order status is missing', async () => {
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        interviewTime: '2026-06-25 14:00',
      });

      await buildProcessor().process(bookingJob({ scenarioCode: 'post_interview_followup' }));

      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'work_order_status_unavailable',
      );
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('does not trust a different interview time stored in active_booking', async () => {
      longTerm.getActiveBookings.mockResolvedValue([
        { work_order_id: 555, linked_at: 'x', interview_time: '2026-06-25 16:00' },
      ]);

      await expect(buildProcessor().process(bookingJob())).rejects.toThrow(
        'reengagement_booking_context_unavailable:555',
      );

      expect(reengagementAgent.compose).not.toHaveBeenCalled();
      expect(scheduler.scheduleFollowUp).not.toHaveBeenCalled();
    });

    it('detects backend time changes via the sponge interviewTime field', async () => {
      // 后台改时间：海绵 interviewTime 已变，本地 active_booking 还是旧时间——以海绵为准
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        interviewTime: '2026-06-25 16:00',
      });
      longTerm.getActiveBookings.mockResolvedValue([
        { work_order_id: 555, linked_at: 'x', interview_time: '2026-06-25 14:00' },
      ]);

      await buildProcessor().process(bookingJob());

      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'interview_time_changed',
      );
      expect(scheduler.scheduleFollowUp).toHaveBeenCalledWith(
        expect.objectContaining({
          anchorEventId: `wo555:iv${Date.UTC(2026, 5, 25, 8, 0, 0)}:interview_reminder`,
          anchorAt: Date.UTC(2026, 5, 24, 2, 0, 0),
        }),
      );
    });

    it('trusts a matching sponge interviewTime over a stale local pointer', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 5, 25, 5, 0, 0));
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        interviewTime: '2026-06-25 14:00',
      });
      longTerm.getActiveBookings.mockResolvedValue([
        { work_order_id: 555, linked_at: 'x', interview_time: '2026-06-25 16:00' },
      ]);

      await buildProcessor().process(bookingJob());

      expect(tracking.trackStopped).not.toHaveBeenCalled();
      expect(reengagementAgent.compose).toHaveBeenCalled();
    });

    it.each([false, true])('面试时间已过不补发（hostingRecovery=%s）', async (recovering) => {
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        interviewTime: '2026-06-20 10:00',
      });

      await buildProcessor().process(
        bookingJob(
          recovering
            ? {
                hostingRecovery: { firstDeferredAt: Date.now() - 60_000, attempt: 1 },
              }
            : {},
        ),
      );

      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'interview_time_passed',
      );
      expect(scheduler.scheduleFollowUp).not.toHaveBeenCalled();
      expect(delivery.deliver).not.toHaveBeenCalled();
    });

    it('does not use a matching active_booking time when Sponge is unavailable', async () => {
      longTerm.getActiveBookings.mockResolvedValue([
        { work_order_id: 555, linked_at: 'x', interview_time: '2026-06-25 14:00' },
      ]);

      await expect(buildProcessor().process(bookingJob())).rejects.toThrow(
        'reengagement_booking_context_unavailable:555',
      );

      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('fails closed when neither Sponge nor active_booking yields verification data', async () => {
      sponge.getWorkOrderById.mockResolvedValue(null);
      longTerm.getActiveBookings.mockResolvedValue([]);

      await expect(buildProcessor().process(bookingJob())).rejects.toThrow(
        'reengagement_booking_context_unavailable:555',
      );

      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('exempts verifiable booking follow-ups from the replied-after-anchor rule', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 5, 25, 5, 0, 0));
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 555,
        currentStatus: '约面成功',
        interviewTime: '2026-06-25 14:00',
      });
      session.getReengagementState.mockResolvedValue(
        baseState({ terminal: 'booked', lastCandidateMessageAt: anchorAt + 1 }),
      );

      await buildProcessor().process(bookingJob());

      expect(tracking.trackStopped).not.toHaveBeenCalled();
      expect(reengagementAgent.compose).toHaveBeenCalled();
    });

    it('keeps the replied-after-anchor rule for legacy jobs without workOrderId', async () => {
      session.getReengagementState.mockResolvedValue(
        baseState({ terminal: 'booked', lastCandidateMessageAt: anchorAt + 1 }),
      );

      await buildProcessor().process(
        bookingJob({ workOrderId: undefined, expectedInterviewAt: undefined }),
      );

      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'missing_authoritative_work_order_id',
      );
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('stops legacy booking follow-ups that have no frozen interview time', async () => {
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));

      await buildProcessor().process(
        bookingJob({ workOrderId: undefined, expectedInterviewAt: undefined }),
      );

      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'missing_authoritative_work_order_id',
      );
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });
  });

  describe('post-interview onboarding', () => {
    const passedAt = Date.UTC(2026, 7, 17, 2, 0, 0);
    const onboardingJob = (over: Record<string, unknown> = {}) =>
      makeJob({
        data: {
          sessionRef,
          scenarioCode: 'post_interview_onboarding',
          anchorEventId: 'wo901:pass',
          anchorAt: passedAt,
          workOrderId: 901,
          channelIdentity: {
            botImId: 'bot-1',
            imContactId: 'contact-1',
            candidateName: '候选人A',
            managerName: '经理A',
          },
          ...over,
        },
      });

    it.each([
      ['面试成功', null, false, true],
      ['上岗成功', 'already_onboarded', false, false],
      ['上岗失败', 'onboarding_intervention_dispatched', true, false],
      ['已离职', 'onboarding_intervention_dispatched', true, false],
      ['约面成功', 'work_order_regressed', false, false],
    ] as const)(
      'dispatches current status %s deterministically',
      async (currentStatus, stoppedReason, expectsHandoff, expectsCompose) => {
        sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 901, currentStatus });
        session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));

        await buildProcessor().process(onboardingJob());

        if (stoppedReason) {
          expect(tracking.trackStopped).toHaveBeenCalledWith(expect.anything(), stoppedReason);
        } else {
          expect(tracking.trackStopped).not.toHaveBeenCalled();
        }
        expect(handoffRecorder.record).toHaveBeenCalledTimes(expectsHandoff ? 1 : 0);
        expect(handoffNotifier.notify).toHaveBeenCalledTimes(expectsHandoff ? 1 : 0);
        expect(reengagementAgent.compose).toHaveBeenCalledTimes(expectsCompose ? 1 : 0);
      },
    );

    it('does not enter booking validity or 1.5 time calibration for interview.passed', async () => {
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 901,
        currentStatus: '面试成功',
        interviewTime: '2026-09-30 18:00',
      });
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));

      await buildProcessor().process(onboardingJob());

      expect(tracking.trackStopped).not.toHaveBeenCalledWith(
        expect.anything(),
        'interview_time_changed',
      );
      expect(scheduler.scheduleFollowUp).not.toHaveBeenCalled();
      expect(reengagementAgent.compose).toHaveBeenCalled();
    });

    it('does not stop the onboarding touch for a human handwritten reply after the candidate', async () => {
      const candidateAt = passedAt + 60_000;
      sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 901, currentStatus: '面试成功' });
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
      chatSession.getChatHistory.mockResolvedValue([
        {
          role: 'user',
          content: '入职材料怎么交',
          timestamp: candidateAt,
          source: 'MOBILE_PUSH',
          messageType: 'TEXT',
          isSelf: false,
        },
        {
          role: 'assistant',
          content: '我来帮你处理',
          timestamp: candidateAt + 1_000,
          source: 'MOBILE_PUSH',
          messageType: 'TEXT',
          isSelf: true,
        },
      ]);

      await buildProcessor().process(onboardingJob());

      expect(tracking.trackStopped).not.toHaveBeenCalled();
      expect(reengagementAgent.compose).toHaveBeenCalled();
    });

    it('keeps the pending-candidate-message gate for the onboarding touch', async () => {
      const candidateAt = Date.now() - 30 * 60_000;
      sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 901, currentStatus: '面试成功' });
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
      chatSession.getChatHistory.mockImplementation((_chatId: string, limit: number) =>
        Promise.resolve(
          limit === 200 ? [] : [{ role: 'user', content: '我还有个问题', timestamp: candidateAt }],
        ),
      );
      messageProcessing.getLatestReceivedAtByChatId.mockResolvedValue(candidateAt - 10 * 60_000);

      await buildProcessor().process(onboardingJob());

      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'pending_candidate_message',
        expect.objectContaining({ kind: 'pending_candidate_message' }),
      );
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('schedules the +48h check only after markSent succeeds', async () => {
      const sentAt = Date.UTC(2026, 7, 20, 2, 0, 0);
      jest.spyOn(Date, 'now').mockReturnValue(sentAt);
      sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 901, currentStatus: '面试成功' });
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: false,
        reengagementScenarioRollout: { post_interview_onboarding: true },
      });

      await buildProcessor().process(onboardingJob());

      expect(touchLedger.markSent).toHaveBeenCalled();
      expect(scheduler.scheduleOnboardingCheck).toHaveBeenCalledWith({
        sessionRef,
        workOrderId: 901,
        anchorAt: sentAt,
        channelIdentity: expect.objectContaining({ botImId: 'bot-1' }),
      });
      expect(touchLedger.markSent.mock.invocationCallOrder[0]).toBeLessThan(
        scheduler.scheduleOnboardingCheck.mock.invocationCallOrder[0],
      );
    });

    it.each(['enqueue', 'markSent'])(
      'retries only onboarding local work after %s fails',
      async (failure) => {
        const sentAt = Date.UTC(2026, 7, 20, 2, 0, 0);
        jest.spyOn(Date, 'now').mockReturnValue(sentAt);
        sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 901, currentStatus: '面试成功' });
        session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
        systemConfig.getAgentReplyConfig.mockResolvedValue({
          reengagementEnabled: true,
          reengagementShadow: false,
          reengagementScenarioRollout: { post_interview_onboarding: true },
        });
        if (failure === 'enqueue') {
          scheduler.scheduleOnboardingCheck.mockResolvedValueOnce({
            scheduled: false,
            reason: 'enqueue_error',
          });
        } else {
          touchLedger.markSent.mockRejectedValueOnce(new Error('Redis unavailable'));
        }
        const job = onboardingJob() as Job<FollowUpJob>;
        await expect(buildProcessor().process(job)).rejects.toThrow();

        // 模拟进程重启：只继承 Bull 已保存的 payload，外部已确认成功的消息不能再发。
        expect(job.update).toHaveBeenCalledWith(
          expect.objectContaining({ onboardingTouchAcceptedAt: sentAt }),
        );
        const persisted = JSON.parse(JSON.stringify((job.update as jest.Mock).mock.calls[0][0]));
        jest.spyOn(Date, 'now').mockReturnValue(sentAt + 60_000);
        touchLedger.isInSessionTouchCooldown.mockResolvedValue(true);
        touchLedger.isOverFrequencyLimit.mockResolvedValue(true);
        touchLedger.reserve.mockResolvedValue('duplicate_sent');
        sponge.getWorkOrderById.mockRejectedValue(
          new Error('must not requery for local scheduling'),
        );
        await buildProcessor().process(makeJob({ data: persisted }));

        expect(delivery.deliver).toHaveBeenCalledTimes(1);
        expect(reengagementAgent.compose).toHaveBeenCalledTimes(1);
        expect(touchLedger.reserve).toHaveBeenCalledTimes(1);
        expect(scheduler.scheduleOnboardingCheck).toHaveBeenLastCalledWith({
          sessionRef,
          workOrderId: 901,
          anchorAt: sentAt,
          channelIdentity: expect.objectContaining({ botImId: 'bot-1' }),
        });
        expect(touchLedger.markSent).toHaveBeenLastCalledWith(
          expect.any(String),
          sessionRef.sessionId,
          sentAt,
        );
      },
    );

    it('成功续发后的本地收尾不受托管恢复等待期限影响', async () => {
      const acceptedAt = Date.now() - 60_000;
      hostingRecovery.continuePending.mockResolvedValue(true);
      await buildProcessor().process(
        onboardingJob({
          onboardingTouchAcceptedAt: acceptedAt,
          hostingRecovery: { firstDeferredAt: Date.now() - 25 * 3600_000, attempt: 1 },
        }),
      );
      expect(hostingRecovery.continuePending).not.toHaveBeenCalled();
      expect(touchLedger.markSent).toHaveBeenCalledWith(
        expect.any(String),
        sessionRef.sessionId,
        acceptedAt,
      );
      expect(scheduler.scheduleOnboardingCheck).toHaveBeenCalled();
      expect(delivery.deliver).not.toHaveBeenCalled();
    });

    it('does not schedule onboarding checks when the delivery result is unknown', async () => {
      sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 901, currentStatus: '面试成功' });
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
      systemConfig.getAgentReplyConfig.mockResolvedValue({
        reengagementEnabled: true,
        reengagementShadow: false,
        reengagementScenarioRollout: { post_interview_onboarding: true },
      });
      delivery.deliver.mockRejectedValue(new Error('provider timeout'));
      const job = onboardingJob() as Job<FollowUpJob>;
      await expect(buildProcessor().process(job)).rejects.toThrow('provider timeout');
      expect(job.update).not.toHaveBeenCalled();
      expect(scheduler.scheduleOnboardingCheck).not.toHaveBeenCalled();
      expect(touchLedger.markFailedOrUnknown).toHaveBeenCalledWith(expect.any(String), 'unknown');
    });

    it('ends the +48h check silently after the work order reaches onboarding success', async () => {
      sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 901, currentStatus: '上岗成功' });

      await buildProcessor().process(onboardingJob({ onboardingCheck: true }));

      expect(tracking.trackStopped).toHaveBeenCalledWith(expect.anything(), 'already_onboarded');
      expect(handoffRecorder.record).not.toHaveBeenCalled();
      expect(handoffNotifier.notify).not.toHaveBeenCalled();
      expect(session.getReengagementState).not.toHaveBeenCalled();
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('dispatches a non-pausing handoff when the +48h check is still not onboarded', async () => {
      sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 901, currentStatus: '面试成功' });

      await buildProcessor().process(onboardingJob({ onboardingCheck: true }));

      expect(handoffRecorder.record).toHaveBeenCalledWith(
        expect.objectContaining({
          reasonCode: 'onboarding_follow_up_required',
          workOrderId: 901,
          idempotencyKey: 'sess-1:post_interview_onboarding:wo901:onboarding_follow_up_required',
        }),
      );
      expect(handoffNotifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          reasonCode: 'onboarding_follow_up_required',
          diagnostics: expect.objectContaining({ hostingPaused: false }),
        }),
      );
      expect(tracking.trackStopped).toHaveBeenCalledWith(
        expect.anything(),
        'onboarding_intervention_dispatched',
      );
      expect(reengagementAgent.compose).not.toHaveBeenCalled();
    });

    it('carries the resolved channel identity and work-order context into the onboarding alert', async () => {
      // 入职巡检排程只带 botImId：昵称/托管账号必须来自 process() 的兜底身份，不能直接读 job.data
      tracking.resolveChannelIdentity.mockResolvedValue({
        candidateName: '兜底昵称',
        managerName: '兜底经理',
        botImId: 'bot-1',
        imContactId: 'contact-db',
        externalUserId: 'wx-ext-1',
      });
      sponge.getWorkOrderById.mockResolvedValue({
        workOrderId: 901,
        currentStatus: '上岗失败',
        brandName: '成都你六姐',
        jobName: '前厅服务员',
      });
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));

      await buildProcessor().process(onboardingJob({ channelIdentity: { botImId: 'bot-1' } }));

      expect(handoffNotifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          contactName: '兜底昵称',
          botUserName: '兜底经理',
          botImId: 'bot-1',
          currentMessageContent: expect.stringContaining('工单 901（成都你六姐 · 前厅服务员）'),
          diagnostics: expect.objectContaining({
            imContactId: 'contact-db',
            externalUserId: 'wx-ext-1',
            brandName: '成都你六姐',
            jobName: '前厅服务员',
          }),
        }),
      );
    });

    it('falls back to the candidate nickname from chat history when identity has none', async () => {
      sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 901, currentStatus: '上岗失败' });
      session.getReengagementState.mockResolvedValue(baseState({ terminal: 'booked' }));
      chatSession.getChatHistory.mockResolvedValue([
        {
          role: 'assistant',
          content: '你好',
          timestamp: passedAt - 2000,
          candidateName: '历史昵称',
        },
        { role: 'user', content: '在', timestamp: passedAt - 1000, candidateName: '历史昵称' },
      ]);

      await buildProcessor().process(
        onboardingJob({ channelIdentity: { botImId: 'bot-1', imContactId: 'contact-1' } }),
      );

      expect(handoffNotifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ contactName: '历史昵称' }),
      );
    });

    it('uses the handoff write outcome to suppress duplicate notifications for one work order', async () => {
      sponge.getWorkOrderById.mockResolvedValue({ workOrderId: 901, currentStatus: '上岗失败' });
      handoffRecorder.record.mockResolvedValueOnce('inserted').mockResolvedValueOnce('duplicate');

      await buildProcessor().process(onboardingJob());
      await buildProcessor().process(onboardingJob());

      expect(handoffRecorder.record).toHaveBeenCalledTimes(2);
      expect(handoffNotifier.notify).toHaveBeenCalledTimes(1);
      expect(handoffRecorder.record).toHaveBeenCalledWith(
        expect.objectContaining({
          reasonCode: 'onboarding_failed',
          idempotencyKey: 'sess-1:post_interview_onboarding:wo901:onboarding_failed',
        }),
      );
    });
  });
});
