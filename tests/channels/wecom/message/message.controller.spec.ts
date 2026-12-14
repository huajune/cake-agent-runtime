import { Test, TestingModule } from '@nestjs/testing';
import { MessageIngressController } from '@channels/adapters/wecom-stride/ingress/message-ingress.controller';
import { StrideWebhookService } from '@channels/adapters/wecom-stride/ingress/stride-webhook.service';
import { MessageType, ContactType, MessageSource } from '@enums/message-callback.enum';
import { MessageCallbackAdapterService } from '@channels/adapters/wecom-stride/ingress/callback-adapter.service';

describe('MessageController', () => {
  let ingressController: MessageIngressController;
  let service: StrideWebhookService;

  const mockMessageService = {
    handleMessage: jest.fn(),
    handleSentResult: jest.fn(),
  };

  const mockCallbackAdapterService = {
    detectCallbackType: jest.fn().mockReturnValue('enterprise'),
    normalizeCallback: jest.fn().mockImplementation((body) => body),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [MessageIngressController],
      providers: [
        {
          provide: StrideWebhookService,
          useValue: mockMessageService,
        },
        {
          provide: MessageCallbackAdapterService,
          useValue: mockCallbackAdapterService,
        },
      ],
    }).compile();

    ingressController = module.get<MessageIngressController>(MessageIngressController);
    service = module.get<StrideWebhookService>(StrideWebhookService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(ingressController).toBeDefined();
  });

  describe('receiveMessage', () => {
    it('should call messageService.handleMessage with correct body', async () => {
      const mockBody = {
        orgId: 'test_org_123',
        token: 'test_token',
        botId: 'test_bot_123',
        imBotId: 'test_bot_wxid',
        chatId: 'test_chat_123',
        messageType: MessageType.TEXT,
        messageId: 'test_msg_123',
        timestamp: '1234567890',
        isSelf: false,
        source: MessageSource.NEW_CUSTOMER_ANSWER_SOP,
        contactType: ContactType.PERSONAL_WECHAT,
        payload: {
          text: 'test message',
        },
      };
      const mockResult = { success: true };

      mockMessageService.handleMessage.mockResolvedValue(mockResult);

      const result = await ingressController.receiveMessage(mockBody as any);

      expect(service.handleMessage).toHaveBeenCalledWith(mockBody);
      expect(result).toEqual(mockResult);
    });

    it('should handle enterprise callback with all fields', async () => {
      const mockBody = {
        orgId: 'org_456',
        token: 'token_456',
        botId: 'bot_456',
        imBotId: 'wxid_456',
        chatId: 'chat_456',
        messageType: MessageType.TEXT,
        messageId: 'msg_456',
        timestamp: '9876543210',
        isSelf: false,
        source: MessageSource.MOBILE_PUSH,
        contactType: ContactType.ENTERPRISE_WECHAT,
        payload: {
          text: 'test message in group',
          mention: ['@all'],
        },
      };
      const mockResult = { success: true };

      mockMessageService.handleMessage.mockResolvedValue(mockResult);

      const result = await ingressController.receiveMessage(mockBody as any);

      expect(service.handleMessage).toHaveBeenCalledWith(mockBody);
      expect(result).toEqual(mockResult);
    });

    it('should handle errors from messageService.handleMessage', async () => {
      const mockBody = {
        orgId: 'test_org',
        token: 'test_token',
        botId: 'test_bot',
        imBotId: 'test_wxid',
        chatId: 'test_chat',
        messageType: MessageType.TEXT,
        messageId: 'test_msg',
        timestamp: '1234567890',
        isSelf: false,
        source: MessageSource.NEW_CUSTOMER_ANSWER_SOP,
        contactType: ContactType.PERSONAL_WECHAT,
        payload: { text: 'test' },
      };
      const error = new Error('Service error');

      mockMessageService.handleMessage.mockRejectedValue(error);

      await expect(ingressController.receiveMessage(mockBody as any)).rejects.toThrow(
        'Service error',
      );
    });
  });

  describe('receiveSentResult', () => {
    it('should call messageService.handleSentResult with correct body', async () => {
      const mockBody = {
        msgId: '123',
        status: 'success',
        timestamp: 1234567890,
      };
      const mockResult = { received: true };

      mockMessageService.handleSentResult.mockResolvedValue(mockResult);

      const result = await ingressController.receiveSentResult(mockBody);

      expect(service.handleSentResult).toHaveBeenCalledWith(mockBody);
      expect(result).toEqual(mockResult);
    });

    it('should handle failed status in sent result', async () => {
      const mockBody = {
        msgId: '123',
        status: 'failed',
        error: 'Send failed',
      };
      const mockResult = { received: true };

      mockMessageService.handleSentResult.mockResolvedValue(mockResult);

      const result = await ingressController.receiveSentResult(mockBody);

      expect(service.handleSentResult).toHaveBeenCalledWith(mockBody);
      expect(result).toEqual(mockResult);
    });

    it('should handle errors from messageService.handleSentResult', async () => {
      const mockBody = { msgId: '123' };
      const error = new Error('Service error');

      mockMessageService.handleSentResult.mockRejectedValue(error);

      await expect(ingressController.receiveSentResult(mockBody)).rejects.toThrow('Service error');
    });
  });
});
