import { ChannelIntakeService } from '@channels/gateway/ingress/channel-intake.service';
import { ChannelGatewayService } from '@channels/gateway/ingress/channel-gateway.service';
import { GroupRouteCredentialsService } from '@channels/adapters/wecom-stride/credentials/group-route-credentials.service';
import { ReplyTurnsRepository } from '@biz/reply-execution/reply-turns.repository';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { StrideWebhookService } from '@channels/adapters/wecom-stride/ingress/stride-webhook.service';
import { SimpleMergeService } from '@channels/gateway/runtime/simple-merge.service';
import { MessageDeduplicationService } from '@channels/gateway/runtime/deduplication.service';
import { MessagePipelineService } from '@channels/gateway/ingress/pipeline.service';
import { MessageTrackingService } from '@biz/monitoring/services/tracking/message-tracking.service';
import { WecomMessageObservabilityService } from '@channels/gateway/telemetry/wecom-message-observability.service';
import { InboundMessage } from '@channels/gateway/contracts/inbound-message';
import { MessageType, ContactType, MessageSource } from '@enums/message-callback.enum';
import { MessageRuntimeConfigService } from '@channels/gateway/runtime/message-runtime-config.service';
import { STRIDE_PRIMARY_CONNECTION, VERIFIED_HOSTING_ROUTE } from '@/types/hosting-route';

describe('StrideWebhookService', () => {
  let service: StrideWebhookService;
  let gateway: ChannelGatewayService;
  const replyRecords = { appendCallback: jest.fn() };
  const config = { get: jest.fn() };
  const groupCredentials = { verifyCallback: jest.fn() };

  const mockSimpleMergeService = {
    addMessage: jest.fn(),
  };

  const mockDeduplicationService = {
    clearAll: jest.fn(),
    markMessageAsProcessedAsync: jest.fn(),
  };

  const mockPipelineService = {
    execute: jest.fn(),
    processSingleMessage: jest.fn(),
    processMergedMessages: jest.fn(),
  };

  const mockMonitoringService = {
    recordSuccess: jest.fn(),
    recordFailure: jest.fn(),
  };

  const mockWecomObservabilityService = {
    hasTrace: jest.fn().mockReturnValue(false),
    startTrace: jest.fn(),
    startRequestTrace: jest.fn(),
    updateDispatch: jest.fn(),
    buildSuccessMetadata: jest.fn(),
    buildFailureMetadata: jest.fn(),
  };

  const mockRuntimeConfigService = {
    isAiReplyEnabled: jest.fn(),
    isMessageMergeEnabled: jest.fn(),
    syncSnapshot: jest.fn().mockResolvedValue(undefined),
  };

  const validMessageData: InboundMessage = {
    orgId: 'org-123',
    token: 'token-123',
    botId: 'bot-123',
    botUserId: 'manager-bob',
    imBotId: 'wxid-bot-123',
    chatId: 'chat-123',
    messageType: MessageType.TEXT,
    messageId: 'msg-123',
    timestamp: '1700000000000',
    isSelf: false,
    source: MessageSource.MOBILE_PUSH,
    contactType: ContactType.PERSONAL_WECHAT,
    imContactId: 'contact-123',
    contactName: 'Alice',
    payload: { text: 'Hello!' },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: ChannelIntakeService,
          useValue: { receive: (_message: unknown, next: () => Promise<void>) => next() },
        },
        StrideWebhookService,
        ChannelGatewayService,
        { provide: ReplyTurnsRepository, useValue: replyRecords },
        { provide: ConfigService, useValue: config },
        { provide: GroupRouteCredentialsService, useValue: groupCredentials },
        { provide: SimpleMergeService, useValue: mockSimpleMergeService },
        { provide: MessageDeduplicationService, useValue: mockDeduplicationService },
        { provide: MessagePipelineService, useValue: mockPipelineService },
        { provide: WecomMessageObservabilityService, useValue: mockWecomObservabilityService },
        { provide: MessageTrackingService, useValue: mockMonitoringService },
        { provide: MessageRuntimeConfigService, useValue: mockRuntimeConfigService },
      ],
    }).compile();

    gateway = module.get(ChannelGatewayService);
    service = module.get<StrideWebhookService>(StrideWebhookService);
    jest.clearAllMocks();
    replyRecords.appendCallback.mockReset().mockResolvedValue(true);
    config.get.mockReset().mockReturnValue('token-123');
    groupCredentials.verifyCallback.mockReset().mockResolvedValue(null);

    mockRuntimeConfigService.isAiReplyEnabled.mockReturnValue(true);
    mockRuntimeConfigService.isMessageMergeEnabled.mockReturnValue(true);
    mockWecomObservabilityService.buildSuccessMetadata.mockReturnValue({
      replyPreview: '[AI回复已禁用]',
      replySegments: 0,
      extraResponse: { disabledAiReply: true },
    });
    mockWecomObservabilityService.buildFailureMetadata.mockReturnValue({
      alertType: 'merge',
    });
    mockPipelineService.execute.mockImplementation(async (message) => ({
      shouldDispatch: !message.isSelf,
      response: { success: true, message: 'Message received' },
    }));
    mockPipelineService.processSingleMessage.mockResolvedValue(undefined);
    mockPipelineService.processMergedMessages.mockResolvedValue(undefined);
    mockSimpleMergeService.addMessage.mockResolvedValue(undefined);
    mockDeduplicationService.markMessageAsProcessedAsync.mockResolvedValue(true);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('onModuleInit', () => {
    it('should read current toggle states from runtime config', async () => {
      await gateway.onModuleInit();

      expect(mockRuntimeConfigService.isAiReplyEnabled).toHaveBeenCalled();
      expect(mockRuntimeConfigService.isMessageMergeEnabled).toHaveBeenCalled();
    });
  });

  describe('handleMessage', () => {
    it('overwrites untrusted connection fields without granting verified source evidence', async () => {
      const message = {
        ...validMessageData,
        token: 'incorrect',
        connectionId: 'forged',
        [VERIFIED_HOSTING_ROUTE]: { connectionId: 'forged' },
      };
      expect(await service.handleMessage(message)).toEqual({
        success: true,
        message: 'Message received',
      });
      await Promise.resolve();
      expect(mockPipelineService.execute).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: STRIDE_PRIMARY_CONNECTION }),
      );
      expect(message[VERIFIED_HOSTING_ROUTE]).toBeUndefined();
      expect(replyRecords.appendCallback).not.toHaveBeenCalled();
    });

    it.each([{ token: 'token-456' }, { token: '' }, { _apiType: 'group' as const }])(
      'does not treat an unverified callback as terminal evidence: %j',
      async (override) => {
        await service.handleMessage({
          ...validMessageData,
          isSelf: true,
          source: MessageSource.API_SEND,
          externalRequestId: 'cake_registered_request',
          ...override,
        });
        expect(replyRecords.appendCallback).not.toHaveBeenCalled();
      },
    );

    it('matches group callbacks only within directory-verified legacy and actual corp scopes', async () => {
      groupCredentials.verifyCallback.mockResolvedValue({
        groupId: 'trusted-group',
        corpIds: ['group_callback_org', 'directory-corp'],
      });
      replyRecords.appendCallback.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      await service.handleMessage({
        ...validMessageData,
        orgId: 'group_callback_org',
        _apiType: 'group',
        isSelf: true,
        source: MessageSource.API_SEND,
        externalRequestId: 'cake_group_request',
      });
      expect(replyRecords.appendCallback.mock.calls.map(([input]) => input.corpId)).toEqual([
        'group_callback_org',
        'directory-corp',
      ]);
      expect(replyRecords.appendCallback).toHaveBeenLastCalledWith(
        expect.objectContaining({
          accountId: validMessageData.imBotId,
          chatId: validMessageData.chatId,
          requestId: 'cake_group_request',
          messageType: MessageType.TEXT,
        }),
      );
      await flushAsync();
      expect(mockPipelineService.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'group_callback_org',
          groupId: 'trusted-group',
          _apiType: 'group',
        }),
      );
    });

    it('does not ACK a managed group callback when its trusted directory is unavailable', async () => {
      groupCredentials.verifyCallback.mockRejectedValue(
        new Error('group_route_credentials_unavailable'),
      );
      await expect(
        service.handleMessage({
          ...validMessageData,
          _apiType: 'group',
          isSelf: true,
          source: MessageSource.API_SEND,
          externalRequestId: 'cake_group_request',
        }),
      ).rejects.toThrow('group_route_credentials_unavailable');
      expect(replyRecords.appendCallback).not.toHaveBeenCalled();
      expect(mockPipelineService.execute).not.toHaveBeenCalled();
    });

    it('does not ACK a group callback before durable evidence is saved', async () => {
      groupCredentials.verifyCallback.mockResolvedValue({
        groupId: 'trusted-group',
        corpIds: ['group_callback_org'],
      });
      replyRecords.appendCallback.mockRejectedValue(new Error('evidence write timeout'));
      await expect(
        service.handleMessage({
          ...validMessageData,
          orgId: 'group_callback_org',
          _apiType: 'group',
          isSelf: true,
          source: MessageSource.AGGREGATED_CHAT_MANUAL,
          _sourceInferred: true,
          externalRequestId: 'cake_group_request',
        }),
      ).rejects.toThrow('evidence write timeout');
      expect(mockPipelineService.execute).toHaveBeenCalledTimes(1);
      expect(mockSimpleMergeService.addMessage).not.toHaveBeenCalled();
    });

    it('freezes trusted group identity on new execute inputs without changing their legacy namespace', async () => {
      config.get.mockImplementation((key: string) =>
        key === 'ACTION_EXECUTION_MODE' ? 'execute' : 'token-123',
      );
      groupCredentials.verifyCallback.mockResolvedValue({
        groupId: 'trusted-group',
        corpIds: ['group_callback_org', 'directory-corp'],
      });
      await service.handleMessage({
        ...validMessageData,
        orgId: 'group_callback_org',
        _apiType: 'group',
      });
      await flushAsync();
      expect(mockPipelineService.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'group_callback_org',
          groupId: 'trusted-group',
          _apiType: 'group',
        }),
      );
      expect(replyRecords.appendCallback).not.toHaveBeenCalled();
    });

    it('rejects an unverified execute group input before enqueueing it', async () => {
      config.get.mockImplementation((key: string) =>
        key === 'ACTION_EXECUTION_MODE' ? 'execute' : 'token-123',
      );
      await expect(
        service.handleMessage({ ...validMessageData, _apiType: 'group' }),
      ).rejects.toThrow('group_route_identity_unverified');
      expect(mockPipelineService.execute).not.toHaveBeenCalled();
      expect(mockSimpleMergeService.addMessage).not.toHaveBeenCalled();
    });

    it('acknowledges observe group inputs after route verification', async () => {
      groupCredentials.verifyCallback.mockResolvedValue({
        groupId: 'confirmed-group',
        corpIds: ['qa-corp'],
      });
      const response = await service.handleMessage({ ...validMessageData, _apiType: 'group' });
      expect(response).toEqual({ success: true, message: 'Message received' });
      await flushAsync();
      expect(groupCredentials.verifyCallback).toHaveBeenCalledTimes(1);
      expect(mockPipelineService.execute.mock.calls[0][0][VERIFIED_HOSTING_ROUTE]).toEqual({
        connectionId: STRIDE_PRIMARY_CONNECTION,
        observedGroupId: 'confirmed-group',
      });
    });

    it('keeps the original enterprise group only for an authenticated connection', async () => {
      service.handleMessage({ ...validMessageData, groupId: 'event-group' });
      await flushAsync();
      expect(mockPipelineService.execute.mock.calls[0][0][VERIFIED_HOSTING_ROUTE]).toEqual({
        connectionId: STRIDE_PRIMARY_CONNECTION,
        groupId: 'event-group',
      });
      config.get.mockReturnValue(undefined);
      service.handleMessage({ ...validMessageData, groupId: 'event-group' });
      await flushAsync();
      expect(mockPipelineService.execute.mock.calls[1][0][VERIFIED_HOSTING_ROUTE]).toBeUndefined();
    });

    it('keeps callbacks unknown when the enterprise credential is unavailable', async () => {
      config.get.mockReturnValue(undefined);
      await service.handleMessage({
        ...validMessageData,
        isSelf: true,
        source: MessageSource.API_SEND,
        externalRequestId: 'cake_registered_request',
      });
      expect(replyRecords.appendCallback).not.toHaveBeenCalled();
    });

    it('accepts a trusted matching callback with an inferred source', async () => {
      await service.handleMessage({
        ...validMessageData,
        isSelf: true,
        source: MessageSource.AGGREGATED_CHAT_MANUAL,
        _sourceInferred: true,
        externalRequestId: 'cake_registered_request',
      });
      expect(replyRecords.appendCallback).toHaveBeenCalledTimes(1);
      await flushAsync();
    });
    it('does not treat explicit manual source as managed callback', async () => {
      await service.handleMessage({
        ...validMessageData,
        isSelf: true,
        source: MessageSource.AGGREGATED_CHAT_MANUAL,
        _sourceInferred: false,
        externalRequestId: 'cake_registered_request',
      });
      expect(replyRecords.appendCallback).not.toHaveBeenCalled();
      await flushAsync();
    });
    it('uses text when callback pureText is empty', async () => {
      await service.handleMessage({
        ...validMessageData,
        isSelf: true,
        source: MessageSource.API_SEND,
        externalRequestId: 'cake_registered_request',
        payload: { pureText: '', text: 'sent text' },
      });
      expect(replyRecords.appendCallback).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'sent text' }),
      );
      await flushAsync();
    });
    it('persists managed callback evidence before acknowledging it', async () => {
      let release!: (value: boolean) => void;
      replyRecords.appendCallback.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            release = resolve;
          }),
      );
      const response = service.handleMessage({
        ...validMessageData,
        isSelf: true,
        source: MessageSource.API_SEND,
        externalRequestId: 'cake_registered_request',
        payload: { text: 'exact original' },
      });
      expect(response).toBeInstanceOf(Promise);
      await flushAsync();
      expect(mockPipelineService.execute).toHaveBeenCalledTimes(1);
      expect(replyRecords.appendCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          corpId: 'org-123',
          accountId: 'wxid-bot-123',
          chatId: 'chat-123',
          requestId: 'cake_registered_request',
          text: 'exact original',
          messageType: MessageType.TEXT,
        }),
      );
      release(true);
      await expect(response).resolves.toEqual({ success: true, message: 'Message received' });
      await flushAsync();
    });

    it('does not acknowledge a managed callback when evidence persistence is uncertain', async () => {
      replyRecords.appendCallback.mockRejectedValue(new Error('evidence write timeout'));
      await expect(
        service.handleMessage({
          ...validMessageData,
          isSelf: true,
          source: MessageSource.API_SEND,
          externalRequestId: 'cake_registered_request',
        }),
      ).rejects.toThrow('evidence write timeout');
      expect(mockPipelineService.execute).toHaveBeenCalledTimes(1);
      expect(mockSimpleMergeService.addMessage).not.toHaveBeenCalled();
    });

    it('refuses to settle a callback before the original message is verified and stored', async () => {
      mockPipelineService.execute.mockRejectedValueOnce(new Error('inbound_identity_conflict'));
      await expect(
        service.handleMessage({
          ...validMessageData,
          isSelf: true,
          source: MessageSource.API_SEND,
          externalRequestId: 'cake_request',
        }),
      ).rejects.toThrow('inbound_identity_conflict');
      expect(replyRecords.appendCallback).not.toHaveBeenCalled();
    });

    beforeEach(async () => {
      await gateway.onModuleInit();
    });

    const flushAsync = () => new Promise((resolve) => setImmediate(resolve));

    it('uses the same ACK after durable intake even when a duplicate is ignored', async () => {
      mockPipelineService.execute.mockResolvedValue({
        shouldDispatch: false,
        response: { success: true, message: 'Duplicate message ignored' },
      });

      const result = await service.handleMessage(validMessageData);

      expect(result).toEqual({ success: true, message: 'Message received' });
      await flushAsync();
      expect(mockSimpleMergeService.addMessage).not.toHaveBeenCalled();
    });

    it('should mark message processed when AI reply is disabled (async side-effects)', async () => {
      mockRuntimeConfigService.isAiReplyEnabled.mockReturnValue(false);

      const result = await service.handleMessage(validMessageData);
      expect(result).toEqual({ success: true, message: 'Message received' });

      // 异步处理需要经过多个 await（syncSnapshot + pipeline + observability），多次 flush 才能结算完。
      for (let i = 0; i < 10; i += 1) await flushAsync();

      expect(mockWecomObservabilityService.startRequestTrace).toHaveBeenCalledWith(
        expect.objectContaining({ traceId: 'msg-123' }),
      );
      expect(mockMonitoringService.recordSuccess).toHaveBeenCalledWith(
        'msg-123',
        expect.objectContaining({ replyPreview: '[AI回复已禁用]' }),
      );
      expect(mockDeduplicationService.markMessageAsProcessedAsync).toHaveBeenCalledWith('msg-123');
    });

    it('should enqueue messages when merge is enabled', async () => {
      const result = await service.handleMessage(validMessageData);

      expect(result).toEqual({ success: true, message: 'Message received' });
      for (let i = 0; i < 10; i += 1) await flushAsync();
      expect(mockSimpleMergeService.addMessage).toHaveBeenCalledWith(validMessageData);
      expect(mockPipelineService.processSingleMessage).not.toHaveBeenCalled();
    });

    it('should record failure when merge enqueue fails', async () => {
      mockSimpleMergeService.addMessage.mockRejectedValue(new Error('redis down'));

      await expect(service.handleMessage(validMessageData)).rejects.toThrow('redis down');
      expect(mockWecomObservabilityService.startRequestTrace).toHaveBeenCalledWith(
        expect.objectContaining({ traceId: 'msg-123' }),
      );
      expect(mockWecomObservabilityService.updateDispatch).toHaveBeenCalledWith(
        'msg-123',
        'merged',
      );
      expect(mockWecomObservabilityService.buildFailureMetadata).toHaveBeenCalledWith(
        'msg-123',
        expect.objectContaining({ errorType: 'merge', errorMessage: 'redis down' }),
      );
      expect(mockMonitoringService.recordFailure).toHaveBeenCalledWith(
        'msg-123',
        'redis down',
        expect.anything(),
      );
      expect(mockDeduplicationService.markMessageAsProcessedAsync).not.toHaveBeenCalled();
    });

    it('关闭聚合时存档入队后即可继续拉页，不同步等待回复', async () => {
      mockRuntimeConfigService.isMessageMergeEnabled.mockReturnValue(false);
      const message = {
        ...validMessageData,
        archive: { corpId: 'corp', employeeUserId: 'u', msgid: 'm1', seq: '1', historyOnly: false },
      };
      await gateway.accept(message);
      expect(mockSimpleMergeService.addMessage).toHaveBeenCalledWith(message);
      expect(mockPipelineService.processSingleMessage).not.toHaveBeenCalled();
    });

    it('should process message immediately when merge is disabled', async () => {
      mockRuntimeConfigService.isMessageMergeEnabled.mockReturnValue(false);

      const result = await service.handleMessage(validMessageData);

      expect(result).toEqual({ success: true, message: 'Message received' });
      for (let i = 0; i < 10; i += 1) await flushAsync();
      expect(mockPipelineService.processSingleMessage).toHaveBeenCalledWith(validMessageData);
      expect(mockSimpleMergeService.addMessage).not.toHaveBeenCalled();
    });

    it('withholds ACK until the durable receipt is complete', async () => {
      let pipelineResolve: (value: unknown) => void = () => undefined;
      mockPipelineService.execute.mockReturnValueOnce(
        new Promise((resolve) => {
          pipelineResolve = resolve;
        }),
      );

      const result = service.handleMessage(validMessageData);

      const ack = jest.fn();
      void result.then(ack);
      await flushAsync();
      expect(ack).not.toHaveBeenCalled();
      pipelineResolve({
        shouldDispatch: false,
        response: { success: true, message: 'Message received' },
      });
      await expect(result).resolves.toEqual({ success: true, message: 'Message received' });
    });
  });
});
