import { MessagePipelineService } from '@channels/gateway/ingress/pipeline.service';
import { AcceptInboundMessageService } from '@channels/gateway/ingress/accept-inbound-message.service';
import { ReplyWorkflowService } from '@channels/gateway/ingress/reply-workflow.service';
import { PendingSourceResolver } from '@channels/gateway/contracts/channel-capabilities';
import {
  ContactType,
  InboundMessage,
  MessageSource,
  MessageType,
} from '@channels/gateway/contracts/inbound-message';

function createEnterpriseMessage(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    orgId: 'org_1',
    token: 'token_12345678',
    botId: 'bot_1',
    botUserId: 'Agent Test',
    imBotId: 'im_bot_1',
    chatId: 'chat_1',
    imContactId: 'contact_1',
    messageType: MessageType.TEXT,
    messageId: 'msg_1',
    timestamp: '1712044800000',
    isSelf: false,
    source: MessageSource.MOBILE_PUSH,
    contactType: ContactType.PERSONAL_WECHAT,
    payload: {
      text: '你好',
      pureText: '你好',
    },
    contactName: '候选人A',
    ...overrides,
  };
}

describe('MessagePipelineService', () => {
  const mockAcceptInboundMessage = {
    execute: jest.fn(),
  };

  const mockReplyWorkflow = {
    processSingleMessage: jest.fn(),
    processMergedMessages: jest.fn(),
  };

  let service: MessagePipelineService;
  const directory = { resolve: jest.fn() };
  const pending = { restore: jest.fn() };
  const progress = { fresh: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    directory.resolve.mockImplementation(async (sources: unknown[]) =>
      sources.map(() => 'qa-tenant'),
    );
    pending.restore.mockResolvedValue(false);
    mockAcceptInboundMessage.execute.mockResolvedValue({
      shouldDispatch: true,
      response: { success: true, message: 'Message received' },
      content: '你好',
    });
    mockReplyWorkflow.processSingleMessage.mockResolvedValue(undefined);
    mockReplyWorkflow.processMergedMessages.mockResolvedValue(undefined);

    service = new MessagePipelineService(
      mockAcceptInboundMessage as unknown as AcceptInboundMessageService,
      mockReplyWorkflow as unknown as ReplyWorkflowService,
      directory as never,
      pending as unknown as PendingSourceResolver,
      progress,
    );
  });

  it('should delegate inbound handling to AcceptInboundMessageService', async () => {
    const message = createEnterpriseMessage();

    const result = await service.execute(message);

    expect(mockAcceptInboundMessage.execute).toHaveBeenCalledWith(message);
    expect(result).toEqual({
      shouldDispatch: true,
      response: { success: true, message: 'Message received' },
      content: '你好',
    });
  });

  it('should forward single-message processing to ReplyWorkflowService', async () => {
    const message = createEnterpriseMessage();

    await service.processSingleMessage(message);

    expect(mockReplyWorkflow.processSingleMessage).toHaveBeenCalledWith(
      message,
      expect.any(Function),
    );
  });

  it('存档未追平时保留输入，按同一企业版本追平后才开始回复', async () => {
    const message = createEnterpriseMessage({
      archive: {
        corpId: 'corp',
        employeeUserId: 'employee',
        msgid: 'm1',
        seq: '1',
        historyOnly: false,
      },
      acceptedScope: { tenantId: 'qa-tenant', queueKey: 'q', revision: 2, corpRevision: 3 },
    });
    progress.fresh.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await service.processMergedMessages([message], 'batch')).toBe('archive_pending');
    expect(progress.fresh).toHaveBeenCalledWith('corp', 3);
    expect(mockReplyWorkflow.processMergedMessages).not.toHaveBeenCalled();
    await service.processMergedMessages([message], 'batch');
    expect(mockReplyWorkflow.processMergedMessages).toHaveBeenCalledTimes(1);
  });

  it('should forward merged-message processing to ReplyWorkflowService', async () => {
    const messages = [createEnterpriseMessage(), createEnterpriseMessage({ messageId: 'msg_2' })];

    const owned = jest.fn().mockResolvedValue(undefined);
    await service.processMergedMessages(messages, 'batch_1', owned);

    expect(mockReplyWorkflow.processMergedMessages).toHaveBeenCalledWith(
      messages,
      'batch_1',
      owned,
      expect.any(Function),
    );
  });

  it('delivers a verified queued message accepted by the previous worker after first binding', async () => {
    const message = createEnterpriseMessage();
    directory.resolve
      .mockResolvedValueOnce([null, 'first-tenant'])
      .mockResolvedValueOnce(['first-tenant', 'first-tenant']);
    pending.restore.mockResolvedValue(true);
    await service.processMergedMessages([message], 'across-cutover');
    expect(pending.restore).toHaveBeenCalledWith(message);
    expect(mockReplyWorkflow.processMergedMessages).toHaveBeenCalledTimes(1);
  });

  it('preserves a conflicting source and never sends the former tenant’s queued message to the new tenant', async () => {
    directory.resolve
      .mockResolvedValueOnce([null, 'new-tenant'])
      .mockResolvedValueOnce(['old-tenant', 'new-tenant']);
    pending.restore.mockResolvedValue(true);
    await service.processMergedMessages([createEnterpriseMessage()], 'after-transfer');
    expect(mockReplyWorkflow.processMergedMessages).not.toHaveBeenCalled();
  });
});
