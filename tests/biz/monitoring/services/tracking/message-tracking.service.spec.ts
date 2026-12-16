import {
  captureProviderFetch,
  captureReplyGeneration,
  withProcessingTurn,
} from '@observability/context/model-invocations';
import { Test, TestingModule } from '@nestjs/testing';
import { MessageTrackingService } from '@biz/monitoring/services/tracking/message-tracking.service';
import { MonitoringCacheService } from '@biz/monitoring/services/tracking/monitoring-cache.service';
import { MessageProcessingService } from '@biz/message/services/message-processing.service';
import { MonitoringErrorLogRepository } from '@biz/monitoring/repositories/error-log.repository';
import { UserHostingService } from '@biz/user/services/user-hosting.service';
import { AlertNotifierService } from '@notification/services/alert-notifier.service';
import { ScenarioType } from '@enums/agent.enum';

const flushPromises = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('MessageTrackingService', () => {
  let service: MessageTrackingService;
  let messageProcessingService: jest.Mocked<MessageProcessingService>;
  let errorLogRepository: jest.Mocked<MonitoringErrorLogRepository>;
  let userHostingService: jest.Mocked<UserHostingService>;
  let cacheService: jest.Mocked<MonitoringCacheService>;
  let activeRequests = 0;
  let peakActiveRequests = 0;

  const mockMessageProcessingService = {
    saveRecord: jest.fn().mockResolvedValue(true),
    deleteByMessageIds: jest.fn().mockResolvedValue(1),
    getMessageProcessingRecordById: jest.fn().mockResolvedValue(null),
    markSupersededProcessingRecords: jest.fn().mockResolvedValue(0),
  };

  const mockErrorLogRepository = {
    saveErrorLog: jest.fn().mockResolvedValue(undefined),
  };

  const mockUserHostingService = {
    upsertActivity: jest.fn().mockResolvedValue(undefined),
  };

  const mockAlertNotifier = {
    sendAlert: jest.fn().mockResolvedValue(undefined),
  };

  const mockCacheService = {
    incrementCounter: jest.fn().mockResolvedValue(undefined),
    incrementCounters: jest.fn().mockResolvedValue(undefined),
    incrementActiveRequests: jest.fn(),
    getActiveRequests: jest.fn(),
    getPeakActiveRequests: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessageTrackingService,
        {
          provide: MessageProcessingService,
          useValue: mockMessageProcessingService,
        },
        {
          provide: MonitoringErrorLogRepository,
          useValue: mockErrorLogRepository,
        },
        {
          provide: UserHostingService,
          useValue: mockUserHostingService,
        },
        {
          provide: MonitoringCacheService,
          useValue: mockCacheService,
        },
        {
          provide: AlertNotifierService,
          useValue: mockAlertNotifier,
        },
      ],
    }).compile();

    service = module.get(MessageTrackingService);
    messageProcessingService = module.get(MessageProcessingService);
    errorLogRepository = module.get(MonitoringErrorLogRepository);
    userHostingService = module.get(UserHostingService);
    cacheService = module.get(MonitoringCacheService);

    jest.clearAllMocks();
    activeRequests = 0;
    peakActiveRequests = 0;
    mockMessageProcessingService.saveRecord.mockResolvedValue(true);
    mockMessageProcessingService.getMessageProcessingRecordById.mockResolvedValue(null);
    mockMessageProcessingService.markSupersededProcessingRecords.mockResolvedValue(0);
    mockErrorLogRepository.saveErrorLog.mockResolvedValue(undefined);
    mockUserHostingService.upsertActivity.mockResolvedValue(undefined);
    mockAlertNotifier.sendAlert.mockResolvedValue(undefined);
    mockCacheService.incrementCounter.mockResolvedValue(undefined);
    mockCacheService.incrementCounters.mockResolvedValue(undefined);
    mockCacheService.incrementActiveRequests.mockImplementation(async (delta: number = 1) => {
      activeRequests = Math.max(activeRequests + delta, 0);
      peakActiveRequests = Math.max(peakActiveRequests, activeRequests);
      return activeRequests;
    });
    mockCacheService.getActiveRequests.mockImplementation(async () => activeRequests);
    mockCacheService.getPeakActiveRequests.mockImplementation(async () => peakActiveRequests);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should save a processing record immediately on message received', async () => {
    service.recordMessageReceived('msg-1', 'chat-1', 'user-1', 'User One', 'Hello World');

    await flushPromises();

    expect(await service.getActiveRequests()).toBe(1);
    expect(messageProcessingService.saveRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'msg-1',
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User One',
        status: 'processing',
        messagePreview: 'Hello World',
      }),
    );
    expect(cacheService.incrementCounter).toHaveBeenCalledWith('totalMessages', 1);
    expect(cacheService.incrementActiveRequests).toHaveBeenCalledWith(1);
    expect(userHostingService.upsertActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-1',
        odId: 'user-1',
        odName: 'User One',
        botUserId: undefined,
        imBotId: undefined,
        messageCount: 1,
        totalTokens: 0,
      }),
    );
  });

  it('waits for all overlapping intake writes before recycling only the merged sources', async () => {
    let release!: () => void;
    const slow = new Promise<boolean>((resolve) => {
      release = () => resolve(true);
    });
    mockMessageProcessingService.saveRecord.mockReturnValueOnce(slow);
    service.recordMessageReceived('source', 'chat');
    service.recordMessageReceived('source', 'chat');
    const recycling = service.dropMergedSourceRecords(['source'], 'batch');
    await flushPromises();
    expect(messageProcessingService.deleteByMessageIds).not.toHaveBeenCalled();
    await service.dropMergedSourceRecords(['other'], 'other-batch');
    expect(messageProcessingService.deleteByMessageIds).toHaveBeenCalledWith(['other']);
    release();
    await recycling;
    expect(messageProcessingService.deleteByMessageIds).toHaveBeenLastCalledWith(['source']);
  });

  it('reads the intake row for terminal accounting only after its write completes', async () => {
    let release!: () => void;
    mockMessageProcessingService.saveRecord.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          release = () => resolve(true);
        }),
    );
    mockMessageProcessingService.getMessageProcessingRecordById.mockResolvedValueOnce({
      messageId: 'fast',
      chatId: 'chat',
      receivedAt: Date.now(),
      status: 'processing',
    });
    service.recordMessageReceived('fast', 'chat');
    service.recordSuccess('fast');
    await flushPromises();
    expect(messageProcessingService.getMessageProcessingRecordById).not.toHaveBeenCalled();
    release();
    await flushPromises();
    expect(messageProcessingService.saveRecord).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: 'fast', status: 'success' }),
    );
  });

  it('should persist batchId on the initial processing record when provided', async () => {
    service.recordMessageReceived('batch-1', 'chat-1', 'user-1', 'User One', 'Hello World', {
      scenario: ScenarioType.CANDIDATE_CONSULTATION,
      batchId: 'batch-1',
    });

    await flushPromises();

    expect(messageProcessingService.saveRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'batch-1',
        status: 'processing',
        batchId: 'batch-1',
      }),
    );
  });

  it('should persist bot identity in user activity when provided', async () => {
    service.recordMessageReceived(
      'msg-bot',
      'chat-bot',
      'user-1',
      'User One',
      'Hello World',
      undefined,
      'Manager A',
      1700000000000,
      { botUserId: 'bot-a', imBotId: 'im-bot-a' },
    );

    await flushPromises();

    expect(userHostingService.upsertActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-bot',
        botUserId: 'bot-a',
        imBotId: 'im-bot-a',
      }),
    );
  });

  it.each(['success', 'failure'])(
    'retains HTTP exchanges after the %s handler leaves its processing scope',
    async (status) => {
      mockMessageProcessingService.getMessageProcessingRecordById.mockResolvedValue({
        messageId: 'wire',
        chatId: 'chat',
        receivedAt: 1000,
        status: 'processing',
      });
      const send = captureProviderFetch('qwen', async () => Response.json({ vendorOnly: 17 }));
      await withProcessingTurn('wire', async () => {
        await captureReplyGeneration(async () => {
          await (await send('https://model.invalid', { method: 'POST', body: '{}' })).json();
        });
        if (status === 'success') service.recordSuccess('wire');
        else service.recordFailure('wire', 'tool failed');
      });
      await flushPromises();
      expect(messageProcessingService.saveRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: 'wire',
          status,
          modelInvocations: [
            expect.objectContaining({
              complete: true,
              httpStatus: 200,
              responseBody: Buffer.from('{"vendorOnly":17}').toString('base64'),
            }),
          ],
        }),
      );
    },
  );

  it('keeps inbound handoff attribution on a successful turn with no reply segments', async () => {
    mockMessageProcessingService.getMessageProcessingRecordById.mockResolvedValue({
      messageId: 'msg-risk',
      chatId: 'chat-risk',
      receivedAt: 1000,
      status: 'processing',
    });
    const guardrailInput = {
      decision: 'handoff' as const,
      riskType: 'abuse',
      riskLabel: '辱骂',
      reasonCode: 'risk_intercept',
      reason: '命中辱骂关键词',
    };

    service.recordSuccess('msg-risk', {
      guardrailInput,
      replyPreview: '[入站转人工意图] 辱骂',
      replySegments: 0,
      isFallback: false,
    });
    await flushPromises();

    expect(messageProcessingService.saveRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'msg-risk',
        status: 'success',
        guardrailInput,
        guardrailOutput: undefined,
        replyPreview: '[入站转人工意图] 辱骂',
        replySegments: 0,
        isFallback: false,
      }),
    );
  });

  it('should rebuild a success record from agentInvocation timings instead of pending in-memory state', async () => {
    service.recordMessageReceived('msg-1', 'chat-1', 'user-1', 'User One', '上海杨浦肯德基');
    await flushPromises();
    jest.clearAllMocks();

    mockMessageProcessingService.getMessageProcessingRecordById.mockResolvedValue({
      messageId: 'msg-1',
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User One',
      receivedAt: 1000,
      status: 'processing',
      messagePreview: '上海杨浦肯德基',
    });

    service.recordSuccess('msg-1', {
      scenario: ScenarioType.CANDIDATE_CONSULTATION,
      tokenUsage: 200,
      replyPreview: '杨浦这边有两家门店在招。',
      replySegments: 2,
      toolCalls: [
        {
          toolName: 'duliday_job_list',
          args: {},
          resultCount: 7,
          status: 'ok',
        },
      ],
      agentInvocation: {
        request: {
          messageId: 'msg-1',
          chatId: 'chat-1',
          userId: 'user-1',
          userName: 'User One',
          managerName: 'bot-1',
          scenario: 'candidate-consultation',
          content: '上海杨浦肯德基',
          acceptedAt: 1000,
          batchId: 'batch-1',
          agentRequest: {
            messages: [{ role: 'user', content: '上海杨浦肯德基' }],
          },
        },
        response: {
          timings: {
            timestamps: {
              acceptedAt: 1000,
              aiStartAt: 3000,
              aiEndAt: 7000,
            },
            durations: {
              acceptedToWorkerStartMs: 1500,
              workerStartToAiStartMs: 500,
              aiStartToAiEndMs: 4000,
              deliveryDurationMs: 1200,
              totalMs: 8500,
            },
          },
          reply: {
            content: '杨浦这边有两家门店在招。',
            usage: { totalTokens: 200 },
          },
        },
        isFallback: false,
      },
    });

    await flushPromises();

    expect(messageProcessingService.saveRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'msg-1',
        chatId: 'chat-1',
        status: 'success',
        scenario: ScenarioType.CANDIDATE_CONSULTATION,
        totalDuration: 8500,
        queueDuration: 1500,
        prepDuration: 500,
        aiDuration: 4000,
        sendDuration: 1200,
        tokenUsage: 200,
        toolCalls: [
          expect.objectContaining({ toolName: 'duliday_job_list', resultCount: 7, status: 'ok' }),
        ],
        replyPreview: '杨浦这边有两家门店在招。',
        replySegments: 2,
        batchId: 'batch-1',
      }),
    );
    expect(cacheService.incrementCounters).toHaveBeenCalledWith(
      expect.objectContaining({ totalSuccess: 1 }),
    );
    expect(cacheService.incrementCounter).toHaveBeenCalledWith('totalAiDuration', 4000);
    expect(cacheService.incrementCounter).toHaveBeenCalledWith('totalSendDuration', 1200);
    expect(cacheService.incrementActiveRequests).toHaveBeenLastCalledWith(-1);
    expect(await service.getActiveRequests()).toBe(0);
    expect(userHostingService.upsertActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-1',
        totalTokens: 200,
      }),
    );
  });

  it('should mark stale processing siblings as superseded after a retry batch succeeds', async () => {
    mockMessageProcessingService.getMessageProcessingRecordById.mockResolvedValue({
      messageId: 'batch-new',
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User One',
      receivedAt: 1700000000000,
      status: 'processing',
      messagePreview: 'Hello',
    });
    mockMessageProcessingService.markSupersededProcessingRecords.mockResolvedValue(1);

    service.recordSuccess('batch-new', {
      scenario: ScenarioType.CANDIDATE_CONSULTATION,
      replyPreview: 'Hi',
      agentInvocation: {
        request: {
          chatId: 'chat-1',
          userId: 'user-1',
          userName: 'User One',
          content: 'Hello',
          acceptedAt: 1700000000000,
          batchId: 'batch-new',
        },
        response: {
          timings: {
            timestamps: { acceptedAt: 1700000000000 },
            durations: { totalMs: 1000 },
          },
          reply: { content: 'Hi' },
        },
        isFallback: false,
      },
    });

    await flushPromises();

    expect(messageProcessingService.markSupersededProcessingRecords).toHaveBeenCalledWith({
      currentMessageId: 'batch-new',
      replacementMessageId: 'batch-new',
      chatId: 'chat-1',
      receivedAt: 1700000000000,
      messagePreview: 'Hello',
    });
    expect(cacheService.incrementActiveRequests).toHaveBeenCalledWith(-1);
  });

  it('should persist alertType on failure terminal records', async () => {
    mockMessageProcessingService.getMessageProcessingRecordById.mockResolvedValue({
      messageId: 'msg-failure',
      chatId: 'chat-1',
      receivedAt: 1000,
      status: 'processing',
    });

    service.recordFailure('msg-failure', 'agent failed', {
      alertType: 'agent',
      scenario: ScenarioType.CANDIDATE_CONSULTATION,
      agentInvocation: {
        request: {
          messageId: 'msg-failure',
          chatId: 'chat-1',
          acceptedAt: 1000,
        },
        response: {
          error: 'agent failed',
          timings: {
            timestamps: {
              acceptedAt: 1000,
            },
            durations: {
              totalMs: 3000,
            },
          },
        },
        isFallback: false,
      },
    });

    await flushPromises();

    expect(messageProcessingService.saveRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'msg-failure',
        status: 'failure',
        alertType: 'agent',
      }),
    );
  });
  it('should still finalize a success record when only agentInvocation has the request context', async () => {
    service.recordSuccess('batch-1', {
      scenario: ScenarioType.CANDIDATE_CONSULTATION,
      agentInvocation: {
        request: {
          messageId: 'batch-1',
          chatId: 'chat-merged',
          userId: 'user-merged',
          userName: 'Merged User',
          content: '第一句\n第二句',
          acceptedAt: 2000,
          batchId: 'batch-1',
        },
        response: {
          timings: {
            timestamps: {
              acceptedAt: 2000,
            },
            durations: {
              totalMs: 6000,
            },
          },
          reply: {
            content: '我看到了，你继续说。',
          },
        },
        isFallback: false,
      },
    });

    await flushPromises();

    expect(messageProcessingService.saveRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'batch-1',
        chatId: 'chat-merged',
        status: 'success',
        messagePreview: '第一句\n第二句',
        totalDuration: 6000,
      }),
    );
  });

  it('should write failure records from agentInvocation and save an error log', async () => {
    service.recordMessageReceived('msg-2', 'chat-2', 'user-2', 'User Two', '我不满意');
    await flushPromises();
    jest.clearAllMocks();

    mockMessageProcessingService.getMessageProcessingRecordById.mockResolvedValue({
      messageId: 'msg-2',
      chatId: 'chat-2',
      userId: 'user-2',
      userName: 'User Two',
      receivedAt: 5000,
      status: 'processing',
      messagePreview: '我不满意',
    });

    service.recordFailure('msg-2', 'Agent 调用失败', {
      alertType: 'agent',
      scenario: ScenarioType.CANDIDATE_CONSULTATION,
      isFallback: true,
      fallbackSuccess: true,
      agentInvocation: {
        request: {
          messageId: 'msg-2',
          chatId: 'chat-2',
          userId: 'user-2',
          userName: 'User Two',
          acceptedAt: 5000,
          content: '我不满意',
        },
        response: {
          error: 'Agent 调用失败',
          fallback: { success: true },
          timings: {
            timestamps: {
              acceptedAt: 5000,
              aiStartAt: 6000,
              aiEndAt: 9000,
            },
            durations: {
              acceptedToWorkerStartMs: 400,
              workerStartToAiStartMs: 600,
              aiStartToAiEndMs: 3000,
              deliveryDurationMs: 800,
              totalMs: 5200,
            },
          },
        },
        isFallback: true,
      },
    });

    await flushPromises();

    expect(errorLogRepository.saveErrorLog).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'msg-2',
        error: 'Agent 调用失败',
        alertType: 'agent',
      }),
    );
    expect(messageProcessingService.saveRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'msg-2',
        chatId: 'chat-2',
        status: 'failure',
        error: 'Agent 调用失败',
        totalDuration: 5200,
        aiDuration: 3000,
        sendDuration: 800,
        isFallback: true,
        fallbackSuccess: true,
      }),
    );
    expect(cacheService.incrementCounters).toHaveBeenCalledWith(
      expect.objectContaining({
        totalFailure: 1,
        totalFallback: 1,
        totalFallbackSuccess: 1,
      }),
    );
    expect(await service.getActiveRequests()).toBe(0);
  });

  it('should skip terminal persistence when neither DB row nor agentInvocation request context exists', async () => {
    service.recordSuccess('missing-msg');

    await flushPromises();

    expect(messageProcessingService.saveRecord).not.toHaveBeenCalled();
    expect(cacheService.incrementCounters).not.toHaveBeenCalled();
    expect(await service.getActiveRequests()).toBe(0);
  });

  describe('recordReplySkipped', () => {
    it('increments totalOutputLeakSkipped when reason=output_leak', () => {
      service.recordReplySkipped('msg-9', 'output_leak');
      expect(cacheService.incrementCounter).toHaveBeenCalledWith('totalOutputLeakSkipped', 1);
    });

    it('increments totalHostingPausedSkipped when reason=hosting_paused', () => {
      service.recordReplySkipped('msg-10', 'hosting_paused');
      expect(cacheService.incrementCounter).toHaveBeenCalledWith('totalHostingPausedSkipped', 1);
    });
  });

  describe('recordProactiveTurn', () => {
    it('persists a terminal row keyed by batchId without touching intake stats or user_activity', async () => {
      service.recordProactiveTurn({
        messageId: 'proactive-batch-1',
        batchId: 'proactive-batch-1',
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User One',
        receivedAt: 1700000000000,
        status: 'success',
        messagePreview: '[主动触达] 面试前提醒',
        replyPreview: '明天下午两点的面试别忘了哦',
      });

      await flushPromises();

      // 直接 upsert 终态行，message_id = batchId
      expect(messageProcessingService.saveRecord).toHaveBeenCalledTimes(1);
      const saved = mockMessageProcessingService.saveRecord.mock.calls[0][0];
      expect(saved).toEqual(
        expect.objectContaining({
          messageId: 'proactive-batch-1',
          batchId: 'proactive-batch-1',
          chatId: 'chat-1',
          status: 'success',
          messagePreview: '[主动触达] 面试前提醒',
        }),
      );
      expect(saved.messageId).toBe(saved.batchId);

      // 与被动 intake 不同：不计 activeRequests / totalMessages 等计数
      expect(cacheService.incrementActiveRequests).not.toHaveBeenCalled();
      expect(cacheService.incrementCounter).not.toHaveBeenCalled();
      expect(cacheService.incrementCounters).not.toHaveBeenCalled();
      expect(await service.getActiveRequests()).toBe(0);

      // 主动触达 ≠ 候选人活跃信号：不写 user_activity
      expect(userHostingService.upsertActivity).not.toHaveBeenCalled();
    });

    it('computes anomalyFlags from toolCalls on the persisted row', async () => {
      service.recordProactiveTurn({
        messageId: 'proactive-batch-2',
        batchId: 'proactive-batch-2',
        chatId: 'chat-2',
        receivedAt: 1700000001000,
        status: 'success',
        toolCalls: [
          { toolName: 'duliday_job_list', args: {}, resultCount: 0, status: 'empty' },
          { toolName: 'duliday_job_list', args: {}, resultCount: 3, status: 'ok' },
          { toolName: 'duliday_job_list', args: {}, resultCount: 3, status: 'ok' },
        ],
      });

      await flushPromises();

      expect(messageProcessingService.saveRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: 'proactive-batch-2',
          anomalyFlags: expect.arrayContaining(['tool_loop', 'tool_empty_result']),
        }),
      );
    });

    it('leaves anomalyFlags undefined when there are no toolCalls', async () => {
      service.recordProactiveTurn({
        messageId: 'proactive-batch-3',
        batchId: 'proactive-batch-3',
        chatId: 'chat-3',
        receivedAt: 1700000002000,
        status: 'success',
      });

      await flushPromises();

      const saved = mockMessageProcessingService.saveRecord.mock.calls[0][0];
      expect(saved.anomalyFlags).toBeUndefined();
    });
  });
});
