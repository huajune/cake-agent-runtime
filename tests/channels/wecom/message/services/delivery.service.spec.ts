import { STRIDE_PRIMARY_CONNECTION } from '@/types/hosting-route';
import { HttpRequestError } from '@infra/client-http/http-request-error';
import { ProviderBusinessError } from '@infra/client-http/provider-business-error';
import { Test, TestingModule } from '@nestjs/testing';
import { MessageDeliveryService } from '@channels/gateway/delivery/delivery.service';
import { DurableReplyDeliveryService } from '@channels/gateway/delivery/durable-reply-delivery.service';
import type { ReplyTurn } from '@biz/reply-execution/reply-execution.types';
import { StrideAdapter } from '@channels/adapters/wecom-stride/stride.adapter';
import { ChannelRouter } from '@channels/gateway/routing/channel-router';
import { MessageTrackingService } from '@biz/monitoring/services/tracking/message-tracking.service';
import { ActionPermitService } from '@biz/action-permit/services/action-permit.service';
import { DeliveryContext, DeliveryFailureError, AgentReply } from '@channels/gateway/contracts';
import { WecomMessageObservabilityService } from '@channels/gateway/telemetry/wecom-message-observability.service';
import { TypingPolicyService } from '@channels/gateway/delivery/typing-policy.service';
import { MessageSplitter } from '@channels/gateway/utils/message-splitter.util';
import { MESSAGE_SPLIT_MAX_SEGMENTS } from '@infra/config/constants/message.constants';

describe('MessageDeliveryService', () => {
  let service: MessageDeliveryService;

  const mockMessageSenderService = {
    sendMessage: jest.fn(),
  };

  const mockMonitoringService = {
    recordReplySkipped: jest.fn(),
  };

  const mockTypingPolicyService = {
    shouldSplit: jest.fn(),
    getSnapshot: jest.fn(),
    calculateDelay: jest.fn(),
  };

  const mockWecomObservabilityService = {
    markDeliveryStart: jest.fn(),
    markFirstSegmentSent: jest.fn(),
    markDeliveryEnd: jest.fn(),
  };

  const mockActionPermitService = {
    evaluate: jest.fn(),
  };

  const deliveryContext: DeliveryContext = {
    token: 'token-123',
    imBotId: 'wxid-bot-123',
    imContactId: 'wxid-contact-123',
    imRoomId: '',
    contactName: 'Alice',
    messageId: 'msg-123',
    chatId: 'chat-123',
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessageDeliveryService,
        {
          provide: ChannelRouter,
          useValue: new ChannelRouter(
            [new StrideAdapter(mockMessageSenderService as never, {} as never, {} as never)],
            STRIDE_PRIMARY_CONNECTION,
          ),
        },
        { provide: MessageTrackingService, useValue: mockMonitoringService },
        { provide: TypingPolicyService, useValue: mockTypingPolicyService },
        { provide: WecomMessageObservabilityService, useValue: mockWecomObservabilityService },
        { provide: ActionPermitService, useValue: mockActionPermitService },
      ],
    }).compile();

    service = module.get<MessageDeliveryService>(MessageDeliveryService);
    jest.clearAllMocks();
    mockMessageSenderService.sendMessage.mockReset();

    mockMessageSenderService.sendMessage.mockResolvedValue({ errcode: 0 });
    mockTypingPolicyService.shouldSplit.mockImplementation((content: string) =>
      MessageSplitter.needsSplit(content),
    );
    mockTypingPolicyService.getSnapshot.mockReturnValue({
      splitSend: true,
      typingSpeedCharsPerSec: 8,
      paragraphGapMs: 2000,
    });
    mockTypingPolicyService.calculateDelay.mockReturnValue(0);
    mockActionPermitService.evaluate.mockResolvedValue({ allowed: true });

    jest
      .spyOn(service as unknown as { sleep(ms: number): Promise<void> }, 'sleep')
      .mockImplementation(async () => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('最终许可复查外部联系人黑名单，拒绝后无渠道调用', async () => {
    mockActionPermitService.evaluate.mockImplementationOnce(async ({ candidateIds }) =>
      candidateIds.includes('blocked-external')
        ? { allowed: false, reason: 'candidate_blacklisted' }
        : { allowed: true },
    );
    const result = await service.deliverReply(
      { content: '样例' },
      { ...deliveryContext, externalUserId: 'blocked-external' },
      false,
    );
    expect(mockActionPermitService.evaluate).toHaveBeenCalledWith(
      expect.objectContaining({ candidateIds: [deliveryContext.imContactId, 'blocked-external'] }),
    );
    expect(result.skipped).toBe(true);
    expect(mockMessageSenderService.sendMessage).not.toHaveBeenCalled();
  });

  it.each(['提醒面试', '提醒面试\n\n请准时到场'])(
    '掉线明确拒收保留零发送证据：%s',
    async (content) => {
      mockMessageSenderService.sendMessage.mockRejectedValue(
        new ProviderBusinessError(400101, '托管账号离线'),
      );
      await expect(
        service.deliverReply({ content }, { ...deliveryContext, action: 'proactive' }, false),
      ).rejects.toMatchObject({
        result: {
          deliveredSegments: 0,
          unknownSegments: 0,
          failureReason: 'hosting_unavailable',
        },
      });
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(1);
    },
  );

  it('部分段已受理后掉线仍保留已发段，不伪装成整条未发送', async () => {
    mockMessageSenderService.sendMessage
      .mockResolvedValueOnce({ errcode: 0 })
      .mockRejectedValue(new ProviderBusinessError(400101, '托管账号离线'));
    await expect(
      service.deliverReply(
        { content: '第一段\n\n第二段' },
        { ...deliveryContext, action: 'proactive' },
        false,
      ),
    ).rejects.toMatchObject({
      result: {
        deliveredSegments: 1,
        unknownSegments: 0,
        acceptedText: '第一段',
        failureReason: 'hosting_unavailable',
      },
    });
  });

  describe('deliverReply', () => {
    it('should send single message for short content', async () => {
      const reply: AgentReply = { content: 'Short message' };

      const result = await service.deliverReply(reply, deliveryContext, true);

      expect(result.success).toBe(true);
      expect(result.segmentCount).toBe(1);
      expect(result.deliveredSegments).toBe(1);
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ payload: { text: 'Short message' } }),
      );
      expect(mockWecomObservabilityService.markDeliveryStart).toHaveBeenCalledWith('msg-123');
      expect(mockWecomObservabilityService.markDeliveryEnd).toHaveBeenCalledWith(
        'msg-123',
        expect.objectContaining({ success: true }),
      );
      expect(mockWecomObservabilityService.markFirstSegmentSent).toHaveBeenCalledWith('msg-123');
    });

    it('uses a stable externalRequestId for a single proactive message', async () => {
      await service.deliverReply(
        { content: '主动提醒' },
        { ...deliveryContext, externalRequestId: 'batch-chat-123' },
        false,
      );

      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ externalRequestId: 'batch-chat-123' }),
      );
    });

    it('should strip trailing punctuation for single-message delivery', async () => {
      const result = await service.deliverReply({ content: '收到～' }, deliveryContext, true);

      expect(result.success).toBe(true);
      expect(result.segmentCount).toBe(1);
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ payload: { text: '收到' } }),
      );
    });

    it('should split and send multiple messages when content contains double newlines', async () => {
      const reply: AgentReply = {
        content: 'First paragraph\n\nSecond paragraph\n\nThird paragraph',
      };

      const result = await service.deliverReply(reply, deliveryContext, true);

      expect(result.success).toBe(true);
      expect(result.segmentCount).toBe(3);
      expect(result.deliveredSegments).toBe(3);
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(3);
      expect(mockWecomObservabilityService.markFirstSegmentSent).toHaveBeenCalledTimes(1);
    });

    it('assigns stable per-segment externalRequestIds and reuses them on retry', async () => {
      mockMessageSenderService.sendMessage
        .mockRejectedValueOnce(
          new HttpRequestError('connection refused', undefined, 'ECONNREFUSED'),
        )
        .mockResolvedValue({ errcode: 0 });

      await service.deliverReply(
        { content: 'First paragraph\n\nSecond paragraph' },
        { ...deliveryContext, externalRequestId: 'batch-chat-123' },
        false,
      );

      expect(mockMessageSenderService.sendMessage).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ externalRequestId: 'batch-chat-123:segment:1' }),
      );
      expect(mockMessageSenderService.sendMessage).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ externalRequestId: 'batch-chat-123:segment:1' }),
      );
      expect(mockMessageSenderService.sendMessage).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({ externalRequestId: 'batch-chat-123:segment:2' }),
      );
    });

    it('should split and send two messages when content contains wave mark', async () => {
      const reply: AgentReply = {
        content: '你好呀～你平时在哪个区域方便点？',
      };

      const result = await service.deliverReply(reply, deliveryContext, true);

      expect(result.success).toBe(true);
      expect(result.segmentCount).toBe(2);
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(2);
      expect(mockMessageSenderService.sendMessage).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ payload: { text: '你好呀' } }),
      );
      expect(mockMessageSenderService.sendMessage).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ payload: { text: '你平时在哪个区域方便点' } }),
      );
    });

    it('should split and send two messages when content contains full stop', async () => {
      const reply: AgentReply = {
        content: '好的。请把你方便的位置发我下。',
      };

      const result = await service.deliverReply(reply, deliveryContext, true);

      expect(result.success).toBe(true);
      expect(result.segmentCount).toBe(2);
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(2);
      expect(mockMessageSenderService.sendMessage).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ payload: { text: '好的' } }),
      );
      expect(mockMessageSenderService.sendMessage).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ payload: { text: '请把你方便的位置发我下' } }),
      );
    });

    it('coalesces overlong replies to the max segment cap', async () => {
      // cc1fb40s 实景：Agent 一次发 8 段（门店 + 距离 + 薪资 + 阶梯 + 班次 + 时长 + 要求 + 是否方便）
      const reply: AgentReply = {
        content: [
          '查到永德路附近这两家在招：',
          '成都你六姐（浦江万达店），距离 5.7km',
          '薪资 24 元/时，做满 40 小时涨到 26。',
          '班次是 11:00-14:00，午高峰 3 小时左右。',
          '要求 18-40 岁男生，得有食品健康证。',
          '成都你六姐（鑫都满天星店），距离 5.8km',
          '班次是晚上 21:00 到 00:30，大概 3 个半小时。',
          '你看哪个时间段比较方便？',
        ].join('\n\n'),
      };

      const result = await service.deliverReply(reply, deliveryContext, true);

      expect(result.success).toBe(true);
      expect(result.segmentCount).toBe(MESSAGE_SPLIT_MAX_SEGMENTS);
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(
        MESSAGE_SPLIT_MAX_SEGMENTS,
      );
      expect(mockMessageSenderService.sendMessage).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          payload: { text: expect.stringContaining('查到永德路附近这两家在招') },
        }),
      );
      expect(mockMessageSenderService.sendMessage).toHaveBeenNthCalledWith(
        MESSAGE_SPLIT_MAX_SEGMENTS,
        expect.objectContaining({
          payload: { text: expect.stringContaining('你看哪个时间段比较方便') },
        }),
      );
    });

    it('coalesces booking-success closing to the max segment cap', async () => {
      // 约面收尾业务上必须一次说全（时间 + 门店 + 注意事项 + 健康证 + 入群 + 自报家门）
      const reply: AgentReply = {
        content: [
          '帮你约好啦，明天（周三）13:30 去凤起汇店面试。',
          '门店地址：上海市青浦区凤阁路 55 号凤起汇 F1。',
          '到了跟店长说你是独立客介绍来的，注意着装整洁。',
          '上岗前记得准备好食品健康证，到时候店里会核对。',
          '入群邀请已发，点一下就能进群。',
          '路上注意安全，有问题随时问我。',
        ].join('\n\n'),
      };

      const result = await service.deliverReply(reply, deliveryContext, true);

      expect(result.success).toBe(true);
      expect(result.segmentCount).toBe(MESSAGE_SPLIT_MAX_SEGMENTS);
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(
        MESSAGE_SPLIT_MAX_SEGMENTS,
      );
      expect(mockMessageSenderService.sendMessage).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ payload: { text: expect.stringContaining('帮你约好啦') } }),
      );
      expect(mockMessageSenderService.sendMessage).toHaveBeenNthCalledWith(
        MESSAGE_SPLIT_MAX_SEGMENTS,
        expect.objectContaining({ payload: { text: expect.stringContaining('路上注意安全') } }),
      );
    });

    it('should skip monitoring when recordMonitoring=false', async () => {
      await service.deliverReply({ content: 'Hello' }, deliveryContext, false);

      expect(mockWecomObservabilityService.markDeliveryStart).not.toHaveBeenCalled();
      expect(mockWecomObservabilityService.markDeliveryEnd).not.toHaveBeenCalled();
      expect(mockWecomObservabilityService.markFirstSegmentSent).toHaveBeenCalledWith('msg-123');
    });

    it('should throw DeliveryFailureError when single send fails', async () => {
      mockMessageSenderService.sendMessage.mockRejectedValue(new Error('Send failed'));

      await expect(
        service.deliverReply({ content: 'Hello' }, deliveryContext, true),
      ).rejects.toBeInstanceOf(DeliveryFailureError);
    });

    it('does not own output-leak blocking (guardrail handles badcase vllg7hlu before delivery)', async () => {
      const reply: AgentReply = {
        content: '阶段已切换到 job_consultation，等待候选人回复年龄信息。',
      };

      const result = await service.deliverReply(reply, deliveryContext, true);

      expect(result.success).toBe(true);
      expect(result.skipped).toBeUndefined();
      expect(result.segmentCount).toBe(1);
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockMonitoringService.recordReplySkipped).not.toHaveBeenCalled();
    });

    it('sends same-brand collapse content instead of silently dropping it', async () => {
      const reply: AgentReply = {
        content: '有肯德基，17-27.5 元、肯德基，17-27.5 元可以选',
      };

      const result = await service.deliverReply(reply, deliveryContext, true);

      expect(result.success).toBe(true);
      expect(result.skipped).toBeUndefined();
      expect(result.segmentCount).toBe(1);
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockMonitoringService.recordReplySkipped).not.toHaveBeenCalled();
    });

    it('sends payroll defer content instead of silently dropping it', async () => {
      const reply: AgentReply = {
        content: '工资怎么发可以到店再问下店长确认。',
      };

      const result = await service.deliverReply(reply, deliveryContext, true);

      expect(result.success).toBe(true);
      expect(result.skipped).toBeUndefined();
      expect(result.segmentCount).toBe(1);
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockMonitoringService.recordReplySkipped).not.toHaveBeenCalled();
    });

    it('drops entire reply when hosting is paused before delivery (badcase 1tsdimfg)', async () => {
      mockActionPermitService.evaluate.mockResolvedValueOnce({
        allowed: false,
        reason: 'hosting_paused',
        matchedId: 'chat-123',
      });

      const result = await service.deliverReply(
        { content: 'Hello\n\nWorld\n\nAgain' },
        deliveryContext,
        true,
      );

      expect(result.success).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toBe('hosting_paused');
      expect(result.segmentCount).toBe(0);
      expect(mockMessageSenderService.sendMessage).not.toHaveBeenCalled();
      expect(mockMonitoringService.recordReplySkipped).toHaveBeenCalledWith(
        'msg-123',
        'hosting_paused',
      );
    });

    it('truncates segment loop when hosting becomes paused mid-delivery', async () => {
      // 投递前不暂停，第二段前命中暂停 → 第一段已发，第二/三段被丢弃
      mockActionPermitService.evaluate
        .mockResolvedValueOnce({ allowed: true }) // 投递前 pre-check
        .mockResolvedValueOnce({ allowed: true }) // 第一段前
        .mockResolvedValueOnce({ allowed: false, reason: 'hosting_paused', matchedId: 'chat-123' }); // 第二段前

      const result = await service.deliverReply(
        { content: 'First\n\nSecond\n\nThird' },
        deliveryContext,
        true,
      );

      expect(result.segmentCount).toBe(3);
      expect(result.deliveredSegments).toBe(1);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toBe('hosting_paused');
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockMonitoringService.recordReplySkipped).toHaveBeenCalledWith(
        'msg-123',
        'hosting_paused',
      );
    });

    it('stops at an unknown second segment without retrying it or sending the third', async () => {
      // First accepted, second ambiguous: never send the second again or reach the third.
      mockMessageSenderService.sendMessage
        .mockResolvedValueOnce({ errcode: 0 })
        .mockRejectedValueOnce(new Error('Segment 2 failed'))
        .mockRejectedValueOnce(new Error('Segment 2 retry failed'))
        .mockResolvedValueOnce({ errcode: 0 });

      let error: DeliveryFailureError | null = null;
      try {
        await service.deliverReply(
          { content: 'First part\n\nSecond part\n\nThird part' },
          deliveryContext,
          true,
        );
      } catch (caught) {
        error = caught as DeliveryFailureError;
      }

      expect(error).toBeInstanceOf(DeliveryFailureError);
      expect(error?.result.segmentCount).toBe(3);
      expect(error?.result.failedSegments).toBe(1);
      expect(error?.result.deliveredSegments).toBe(1);
      expect(error?.result.unknownSegments).toBe(1);
      expect(error?.result.acceptedText).toBe('First part');
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(2);
    });

    it('should recover a transient segment failure via one retry', async () => {
      // 段 2 首次失败、重试成功 → 整体投递成功,不抛 DeliveryFailureError。
      mockMessageSenderService.sendMessage
        .mockResolvedValueOnce({ errcode: 0 }) // seg1
        .mockRejectedValueOnce(
          new HttpRequestError('connection refused', undefined, 'ECONNREFUSED'),
        ) // seg2 first attempt
        .mockResolvedValueOnce({ errcode: 0 }) // seg2 retry
        .mockResolvedValueOnce({ errcode: 0 }); // seg3

      const result = await service.deliverReply(
        { content: 'First part\n\nSecond part\n\nThird part' },
        deliveryContext,
        true,
      );

      expect(result.success).toBe(true);
      expect(result.failedSegments).toBe(0);
      expect(result.deliveredSegments).toBe(3);
      // 4 次调用 = 3 段 + 1 次重试
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(4);
    });
  });

  describe('calculateDelay', () => {
    it('should keep first segment delay at 0 even when paragraphGapMs is configured', async () => {
      mockTypingPolicyService.getSnapshot.mockReturnValue({
        splitSend: true,
        typingSpeedCharsPerSec: 8,
        paragraphGapMs: 2500,
      });
      mockTypingPolicyService.calculateDelay.mockImplementation(
        (_: string, isFirstSegment = false) => (isFirstSegment ? 0 : 2500),
      );

      await service.onModuleInit();

      expect(service['calculateDelay']('第一段消息', true)).toBe(0);
    });

    it('should respect paragraphGapMs as the minimum delay for non-first segments', async () => {
      mockTypingPolicyService.getSnapshot.mockReturnValue({
        splitSend: true,
        typingSpeedCharsPerSec: 8,
        paragraphGapMs: 2500,
      });
      mockTypingPolicyService.calculateDelay.mockReturnValue(2500);

      await service.onModuleInit();

      expect(service['calculateDelay']('短句', false)).toBe(2500);
    });
  });
  it.each([undefined, {}, { errcode: '0' }, { success: true }])(
    'does not accept an unconfirmed API response %p',
    async (response) => {
      mockMessageSenderService.sendMessage.mockResolvedValue(response);
      await expect(
        service.deliverReply({ content: 'one' }, deliveryContext, false),
      ).rejects.toMatchObject({
        result: { segmentCount: 1, unknownSegments: 1, deliveredSegments: 0 },
      });
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(1);
    },
  );

  it('does not project unsent text when hosting is paused between segments', async () => {
    mockActionPermitService.evaluate
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValue({ allowed: false, reason: 'hosting_paused' });
    const result = await service.deliverReply(
      { content: 'accepted text\n\nunsent text' },
      deliveryContext,
      false,
    );
    expect(result).toMatchObject({
      skipped: true,
      acceptedText: 'accepted text',
      deliveredSegments: 1,
    });
  });

  it('PeaShot 正常连发两段，即使 Stride 设置较长也不计算或等待打字时间', async () => {
    mockTypingPolicyService.calculateDelay.mockReturnValue(10000);
    const send = jest.spyOn(service['router'], 'sendText').mockResolvedValue(undefined);
    const result = await service.deliverReply(
      { content: '第一段\n\n第二段' },
      { ...deliveryContext, connectionId: 'wecom-peashot-test' },
      false,
    );
    expect(result.deliveredSegments).toBe(2);
    expect(send.mock.calls.map(([, command]) => command.text)).toEqual(['第一段', '第二段']);
    expect(mockTypingPolicyService.calculateDelay).not.toHaveBeenCalled();
    expect(service['sleep']).not.toHaveBeenCalled();
  });

  it('PeaShot 分段不计算打字时间，仍在第二段前检查暂停', async () => {
    mockTypingPolicyService.calculateDelay.mockReturnValue(10000);
    mockActionPermitService.evaluate
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false, reason: 'hosting_paused' });
    const send = jest.spyOn(service['router'], 'sendText').mockResolvedValue(undefined);
    const result = await service.deliverReply(
      { content: '第一段\n\n第二段' },
      { ...deliveryContext, connectionId: 'wecom-peashot-test' },
      false,
    );
    expect(result).toMatchObject({ deliveredSegments: 1, skipReason: 'hosting_paused' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(mockTypingPolicyService.calculateDelay).not.toHaveBeenCalled();
    expect(service['sleep']).not.toHaveBeenCalled();
  });

  it('PeaShot 恢复已审核的多段回复时不读取打字设置', async () => {
    const turn = {
      accountId: 'bot',
      logicalTurnId: 'turn',
      recovery: { replySegments: ['第一段', '第二段'] },
    } as ReplyTurn;
    const durable = new DurableReplyDeliveryService(
      { settle: jest.fn().mockResolvedValue(turn) } as never,
      null,
      null,
      null,
      null,
    );
    const send = jest.spyOn(durable, 'sendOrdinarySegment').mockResolvedValue(undefined);
    const delivery = new MessageDeliveryService(
      null,
      null,
      mockTypingPolicyService as never,
      null,
      null,
      durable,
    );
    await delivery.resumeDelivery(turn, {
      ...deliveryContext,
      connectionId: 'wecom-peashot-test',
      resolveToken: async () => '',
    });
    expect(send.mock.calls.map((call) => call[3])).toEqual([0, 1]);
    expect(mockTypingPolicyService.calculateDelay).not.toHaveBeenCalled();
  });

  it.each([STRIDE_PRIMARY_CONNECTION, undefined])(
    'Stride 和旧请求保留打字间隔 %s',
    async (connectionId) => {
      mockTypingPolicyService.calculateDelay.mockImplementation((_t: string, first: boolean) =>
        first ? 0 : 2500,
      );
      await service.deliverReply(
        { content: '第一段\n\n第二段' },
        { ...deliveryContext, connectionId },
        false,
      );
      expect(mockMessageSenderService.sendMessage).toHaveBeenCalledTimes(2);
      expect(service['sleep']).toHaveBeenCalledTimes(1);
      expect(service['sleep']).toHaveBeenCalledWith(2500);
    },
  );
});
