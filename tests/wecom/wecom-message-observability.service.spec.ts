import { ScenarioType } from '@enums/agent.enum';
import { WecomMessageObservabilityService } from '@channels/gateway/telemetry/wecom-message-observability.service';
import {
  StorageContactType,
  StorageMessageSource,
  StorageMessageType,
} from '@channels/gateway/contracts';

describe('WecomMessageObservabilityService', () => {
  const mockTrackingService = {
    recordMessageReceived: jest.fn(),
    recordWorkerStart: jest.fn(),
    recordAiStart: jest.fn(),
    recordAiEnd: jest.fn(),
    dropMergedSourceRecords: jest.fn(),
  };

  const traceState = new Map<string, unknown>();
  const mockTraceStore = {
    get: jest.fn(async (messageId: string) => traceState.get(messageId)),
    getFields: jest.fn(async (messageId: string, fields: string[]) => {
      const trace = traceState.get(messageId) as Record<string, unknown> | undefined;
      if (!trace) return undefined;
      return Object.fromEntries(
        fields.filter((field) => field in trace).map((field) => [field, trace[field]]),
      );
    }),
    getTimings: jest.fn(async (messageId: string, fields: string[]) => {
      const trace = traceState.get(messageId) as { timings?: Record<string, number> } | undefined;
      if (!trace) return undefined;
      return Object.fromEntries(
        fields
          .filter((field) => trace.timings?.[field] !== undefined)
          .map((field) => [field, trace.timings?.[field]]),
      );
    }),
    exists: jest.fn(async (messageId: string) => traceState.has(messageId)),
    set: jest.fn(async (messageId: string, trace: unknown) => {
      traceState.set(messageId, trace);
    }),
    patch: jest.fn(async (messageId: string, patch: Record<string, unknown>) => {
      const trace = traceState.get(messageId) as Record<string, unknown> | undefined;
      if (trace) traceState.set(messageId, { ...trace, ...patch });
    }),
    patchTimings: jest.fn(async (messageId: string, patch: Record<string, number>) => {
      const trace = traceState.get(messageId) as
        | (Record<string, unknown> & { timings?: Record<string, number> })
        | undefined;
      if (trace) {
        traceState.set(messageId, {
          ...trace,
          timings: { ...(trace.timings ?? {}), ...patch },
        });
      }
    }),
    setTiming: jest.fn(
      async (messageId: string, field: string, value: number, onlyIfAbsent: boolean) => {
        const trace = traceState.get(messageId) as
          | (Record<string, unknown> & { timings?: Record<string, number> })
          | undefined;
        if (!trace) return -1;
        if (onlyIfAbsent && trace.timings?.[field] !== undefined) return 0;
        traceState.set(messageId, {
          ...trace,
          timings: { ...(trace.timings ?? {}), [field]: value },
        });
        return 1;
      },
    ),
    delete: jest.fn(async (messageId: string) => {
      traceState.delete(messageId);
    }),
  };

  let service: WecomMessageObservabilityService;

  beforeEach(() => {
    jest.clearAllMocks();
    traceState.clear();
    service = new WecomMessageObservabilityService(
      mockTrackingService as never,
      mockTraceStore as never,
    );
  });

  it('should build structured success metadata for primary message', async () => {
    const messageId = 'msg_primary_1';
    await service.startTrace({
      messageId,
      chatId: 'chat_1',
      userId: 'contact_1',
      userName: '候选人A',
      managerName: 'Agent Test',
      scenario: ScenarioType.CANDIDATE_CONSULTATION,
      content: '你好',
      imageCount: 0,
      messageType: StorageMessageType.TEXT,
      messageSource: StorageMessageSource.MOBILE_PUSH,
      contactType: StorageContactType.PERSONAL_WECHAT,
    });
    await service.markWorkerStart(messageId);
    await service.markAiStart(messageId);
    const toolDefinitions = [
      {
        name: 'book_interview',
        type: 'function',
        description: '执行时预约说明',
        inputSchema: { type: 'object', properties: { time: { description: '预约时间' } } },
      },
    ];
    await service.recordAgentRequest(messageId, { toolDefinitions });
    await service.recordAgentResult(messageId, {
      reply: {
        content: '已帮你安排面试',
        usage: {
          inputTokens: 128,
          outputTokens: 256,
          totalTokens: 384,
        },
      },
      isFallback: false,
      processingTime: 920,
      responseMessages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: '先确认候选人时间，再安排面试',
            },
            {
              type: 'tool-call',
              toolCallId: 'call-1',
              toolName: 'book_interview',
              input: { time: '2026-04-03 15:00:00' },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-1',
              toolName: 'book_interview',
              output: { success: true },
            },
          ],
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: '已帮你安排面试',
            },
          ],
        },
      ],
      toolCalls: [
        {
          toolName: 'book_interview',
          args: { time: '2026-04-03 15:00:00' },
          result: { success: true },
        },
      ],
    });
    await service.markAiEnd(messageId);
    await service.markDeliveryStart(messageId);
    await service.markFirstSegmentSent(messageId);
    await service.markDeliveryEnd(messageId, {
      success: true,
      segmentCount: 1,
      failedSegments: 0,
      deliveredSegments: 1,
      totalTime: 180,
    });

    const metadata = await service.buildSuccessMetadata(messageId, {
      scenario: ScenarioType.CANDIDATE_CONSULTATION,
      replySegments: 1,
      replyPreview: '已帮你安排面试',
    });

    expect(metadata.tokenUsage).toBe(384);
    expect(metadata.toolCalls?.map((call) => call.toolName)).toEqual(['book_interview']);
    expect(metadata.agentInvocation).toBeDefined();
    expect(metadata.agentInvocation?.request?.agentRequest).toEqual({ toolDefinitions });
    expect(metadata.agentInvocation?.response?.timings?.durations?.totalMs).toBeGreaterThanOrEqual(
      0,
    );
    expect(
      metadata.agentInvocation?.response?.timings?.durations?.requestToFirstTextDeltaMs,
    ).toBeGreaterThanOrEqual(0);
    expect(metadata.agentInvocation?.response?.delivery).toEqual(
      expect.objectContaining({
        success: true,
        segmentCount: 1,
      }),
    );
    expect(metadata.agentInvocation?.response?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          content: expect.arrayContaining([
            expect.objectContaining({
              type: 'reasoning',
              text: '先确认候选人时间，再安排面试',
            }),
          ]),
        }),
        expect.objectContaining({
          role: 'tool',
          content: expect.arrayContaining([
            expect.objectContaining({
              type: 'tool-result',
              toolCallId: 'call-1',
              toolName: 'book_interview',
            }),
          ]),
        }),
      ]),
    );
    await expect(service.hasTrace(messageId)).resolves.toBe(false);
  });

  it('should keep batch-level invocation metadata for merged request traces', async () => {
    const messageId = 'batch_1';
    const acceptedAt = 1710000000000;
    const clock = jest.spyOn(Date, 'now');
    try {
      await service.startRequestTrace({
        traceId: messageId,
        primaryMessage: {
          orgId: 'org_1',
          token: 'token_1',
          botId: 'bot_1',
          imBotId: 'im_bot_1',
          chatId: 'chat_2',
          messageType: 7,
          messageId: 'msg_b',
          timestamp: String(acceptedAt + 1500),
          isSelf: false,
          source: 0,
          contactType: 1,
          payload: { text: '还有别的岗位吗' },
          imContactId: 'contact_2',
          contactName: '候选人B',
          botUserId: 'Agent Test',
          _receivedAtMs: acceptedAt + 1500,
        } as never,
        scenario: ScenarioType.CANDIDATE_CONSULTATION,
        content: '还有别的岗位吗',
        batchId: 'batch_1',
        mergeWindowMs: 2000,
        allMessages: [
          {
            orgId: 'org_1',
            token: 'token_1',
            botId: 'bot_1',
            imBotId: 'im_bot_1',
            chatId: 'chat_2',
            messageType: 7,
            messageId: 'msg_a',
            timestamp: String(acceptedAt),
            isSelf: false,
            source: 0,
            contactType: 1,
            payload: { text: '你好' },
            imContactId: 'contact_2',
            contactName: '候选人B',
            botUserId: 'Agent Test',
            _receivedAtMs: acceptedAt,
          },
          {
            orgId: 'org_1',
            token: 'token_1',
            botId: 'bot_1',
            imBotId: 'im_bot_1',
            chatId: 'chat_2',
            messageType: 7,
            messageId: 'msg_b',
            timestamp: String(acceptedAt + 1500),
            isSelf: false,
            source: 0,
            contactType: 1,
            payload: { text: '还有别的岗位吗' },
            imContactId: 'contact_2',
            contactName: '候选人B',
            botUserId: 'Agent Test',
            _receivedAtMs: acceptedAt + 1500,
          },
        ] as never,
      });
      clock.mockReturnValue(acceptedAt + 4200);
      await service.markWorkerStart(messageId);
      clock.mockReturnValue(acceptedAt + 4300);

      const metadata = await service.buildSuccessMetadata(messageId, {
        scenario: ScenarioType.CANDIDATE_CONSULTATION,
        batchId: 'batch_1',
        extraResponse: {
          phase: 'merged-request',
        },
      });

      expect(metadata.batchId).toBe('batch_1');
      expect(metadata.agentInvocation).toBeDefined();
      expect(metadata.agentInvocation?.request?.sourceMessageIds).toEqual(['msg_a', 'msg_b']);
      expect(metadata.agentInvocation?.request?.sourceMessageCount).toBe(2);
      expect(metadata.agentInvocation?.response?.timings?.durations?.quietWindowWaitMs).toBe(3500);
      expect(metadata.agentInvocation?.response?.timings?.durations?.queueWaitMs).toBe(700);
    } finally {
      clock.mockRestore();
    }
  });

  it('should treat first sent segment latency as ttft for wecom traces', async () => {
    const messageId = 'msg_ttft_1';
    const acceptedAt = 1710000000000;
    const clock = jest.spyOn(Date, 'now');

    try {
      await service.startTrace({
        messageId,
        chatId: 'chat_ttft',
        userId: 'contact_ttft',
        userName: '候选人TTFT',
        managerName: 'Agent Test',
        scenario: ScenarioType.CANDIDATE_CONSULTATION,
        content: '在吗',
        imageCount: 0,
        acceptedAt,
        messageType: StorageMessageType.TEXT,
        messageSource: StorageMessageSource.MOBILE_PUSH,
        contactType: StorageContactType.PERSONAL_WECHAT,
      });

      clock.mockReturnValue(acceptedAt + 2600);
      await service.markFirstSegmentSent(messageId);

      clock.mockReturnValue(acceptedAt + 3200);
      const metadata = await service.buildSuccessMetadata(messageId, {
        scenario: ScenarioType.CANDIDATE_CONSULTATION,
        replySegments: 1,
        replyPreview: '我在呢',
      });

      expect(metadata.agentInvocation?.response?.timings?.durations).toEqual(
        expect.objectContaining({
          acceptedToFirstSegmentSentMs: 2600,
          requestToFirstTextDeltaMs: 2600,
        }),
      );
    } finally {
      clock.mockRestore();
    }
  });
});
