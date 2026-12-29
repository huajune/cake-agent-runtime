import { RedisLeaseService } from '@infra/queue/redis-lease.service';
import { QueueFailureService } from '@infra/queue/queue-failure.service';
import { Test, TestingModule } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bull';
import { SimpleMergeService } from '@channels/gateway/runtime/simple-merge.service';
import { RedisService } from '@infra/redis/redis.service';
import { InboundMessage } from '@channels/gateway/contracts/inbound-message';
import { MessageType, ContactType, MessageSource } from '@enums/message-callback.enum';
import { MessageRuntimeConfigService } from '@channels/gateway/runtime/message-runtime-config.service';
import { WecomMessageObservabilityService } from '@channels/gateway/telemetry/wecom-message-observability.service';

describe('SimpleMergeService', () => {
  let service: SimpleMergeService;

  type ServicePrivateAccess = {
    delay(ms: number): Promise<void>;
    renewProcessingLock(chatId: string, ownerToken: string): Promise<boolean>;
  };

  const mockMessageQueue = {
    add: jest.fn(),
  };

  const mockRedisService = {
    setex: jest.fn(),
    get: jest.fn(),
    rpush: jest.fn(),
    expire: jest.fn(),
    llen: jest.fn(),
    lrange: jest.fn(),
    ltrim: jest.fn(),
    eval: jest.fn(),
    getClient: jest.fn(),
  };

  const mockRuntimeConfigService = {
    isMessageMergeEnabled: jest.fn().mockReturnValue(true),
    getMergeDelayMs: jest.fn(),
    syncSnapshot: jest.fn().mockResolvedValue(undefined),
  };

  const mockWecomObservability = {
    markQueueAdd: jest.fn().mockResolvedValue(undefined),
  };

  const validMessageData: InboundMessage = {
    orgId: 'org-123',
    token: 'token-123',
    botId: 'bot-123',
    imBotId: 'wxid-bot-123',
    chatId: 'chat-123',
    messageType: MessageType.TEXT,
    messageId: 'msg-123',
    timestamp: '1234567890',
    isSelf: false,
    source: MessageSource.MOBILE_PUSH,
    contactType: ContactType.PERSONAL_WECHAT,
    payload: { text: 'Hello!' },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RedisLeaseService,
        { provide: QueueFailureService, useValue: { report: jest.fn(), exhausted: jest.fn() } },
        SimpleMergeService,
        { provide: RedisService, useValue: mockRedisService },
        { provide: MessageRuntimeConfigService, useValue: mockRuntimeConfigService },
        { provide: WecomMessageObservabilityService, useValue: mockWecomObservability },
        {
          provide: getQueueToken('message-merge'),
          useValue: mockMessageQueue,
        },
      ],
    }).compile();

    service = module.get<SimpleMergeService>(SimpleMergeService);
    jest.clearAllMocks();

    // Default setup
    mockRuntimeConfigService.getMergeDelayMs.mockReturnValue(2000);
    mockRedisService.setex.mockResolvedValue(undefined);
    mockRedisService.get.mockResolvedValue(String(Date.now() - 3000));
    mockRedisService.rpush.mockResolvedValue(1);
    mockRedisService.expire.mockResolvedValue(1);
    mockRedisService.llen.mockResolvedValue(1);
    mockRedisService.ltrim.mockResolvedValue(undefined);
    mockRedisService.eval.mockResolvedValue(1);
    mockRedisService.getClient.mockReturnValue({
      set: jest.fn().mockResolvedValue('OK'),
      eval: jest.fn().mockResolvedValue(1),
    });
    mockMessageQueue.add.mockResolvedValue({ id: 'job-123' });
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('onModuleInit', () => {
    it('should read merge delay from runtime config on init', async () => {
      mockRuntimeConfigService.getMergeDelayMs.mockReturnValue(3000);

      await service.onModuleInit();

      expect(mockRuntimeConfigService.getMergeDelayMs).toHaveBeenCalled();
    });
  });

  describe('addMessage', () => {
    it('关闭聚合的存档输入不等静默窗口，重领时也只取一条', async () => {
      mockRuntimeConfigService.isMessageMergeEnabled.mockReturnValueOnce(false);
      await service.addMessage({
        ...validMessageData,
        archive: { corpId: 'corp', employeeUserId: 'u', msgid: 'm1', seq: '1', historyOnly: false },
        acceptedScope: { tenantId: 'tenant', queueKey: 'q', revision: 2, corpRevision: 3 },
      });
      const [, raw, , time] = mockRedisService.eval.mock.calls[0][2];
      expect(time).toBe('0');
      expect(mockMessageQueue.add).toHaveBeenCalledWith(
        'process',
        { chatId: 'q' },
        expect.objectContaining({ delay: 0 }),
      );
      mockRedisService.lrange.mockResolvedValueOnce([
        raw,
        { ...validMessageData, messageId: 'next' },
      ]);
      const { messages } = await service.claimPendingSnapshot('q');
      expect(messages.map((m) => m.messageId)).toEqual([validMessageData.messageId]);
    });

    it('should push message to Redis and create delayed job', async () => {
      mockRedisService.llen.mockResolvedValue(1);

      await service.addMessage(validMessageData);

      expect(mockRedisService.rpush).toHaveBeenCalled();
      expect(mockRedisService.expire).toHaveBeenCalled();
      expect(mockRedisService.setex).toHaveBeenCalledWith(
        'wecom:message:last-message-at:chat-123',
        300,
        expect.any(String),
      );
      expect(mockMessageQueue.add).toHaveBeenCalledWith(
        'process',
        { chatId: 'chat-123' },
        expect.objectContaining({
          delay: 2000,
          jobId: 'chat-123:msg-123',
        }),
      );
    });

    it('should create independent delayed checks for each new message', async () => {
      mockRedisService.llen.mockResolvedValue(2);

      await service.addMessage(validMessageData);
      await service.addMessage({ ...validMessageData, messageId: 'msg-456' });

      expect(mockMessageQueue.add).toHaveBeenNthCalledWith(
        1,
        'process',
        { chatId: 'chat-123' },
        expect.objectContaining({ jobId: 'chat-123:msg-123', delay: 2000 }),
      );
      expect(mockMessageQueue.add).toHaveBeenNthCalledWith(
        2,
        'process',
        { chatId: 'chat-123' },
        expect.objectContaining({ jobId: 'chat-123:msg-456', delay: 2000 }),
      );
    });

    it('job 创建持续失败时重试若干次后上抛（不再静默吞掉，交由上游记录失败）', async () => {
      mockMessageQueue.add.mockRejectedValue(new Error('Queue error'));

      await expect(service.addMessage(validMessageData)).rejects.toThrow('Queue error');
      // 重试到上限：本地多次尝试都打到队列
      expect(mockMessageQueue.add).toHaveBeenCalledTimes(3);
    });

    it('job 创建瞬时失败后重试成功 → 不上抛', async () => {
      mockMessageQueue.add
        .mockRejectedValueOnce(new Error('transient'))
        .mockResolvedValueOnce(undefined);

      await expect(service.addMessage(validMessageData)).resolves.toBeUndefined();
      expect(mockMessageQueue.add).toHaveBeenCalledTimes(2);
    });
  });

  describe('claimPendingSnapshot', () => {
    it('reads the entire current list without changing it', async () => {
      mockRedisService.lrange.mockResolvedValue([
        JSON.stringify(validMessageData),
        JSON.stringify({ ...validMessageData, messageId: 'msg-456' }),
      ]);
      const result = await service.claimPendingSnapshot('chat-123');
      expect(result.messages.map((message) => message.messageId)).toEqual(['msg-123', 'msg-456']);
      expect(result.batchId).toMatch(/^batch_chat-123_[a-f0-9]{32}$/);
      mockRedisService.lrange.mockResolvedValueOnce([...result.messages].reverse());
      expect((await service.claimPendingSnapshot('chat-123')).batchId).toBe(result.batchId);
      mockRedisService.lrange.mockResolvedValueOnce([validMessageData]);
      expect((await service.claimPendingSnapshot('chat-123')).batchId).not.toBe(result.batchId);
      expect(mockRedisService.lrange).toHaveBeenCalledWith('wecom:message:pending:chat-123', 0, -1);
      expect(mockRedisService.ltrim).not.toHaveBeenCalled();
      expect(mockRedisService.eval).not.toHaveBeenCalled();
    });

    it('returns an empty snapshot when the queue is empty', async () => {
      mockRedisService.lrange.mockResolvedValue([]);
      await expect(service.claimPendingSnapshot('chat-empty')).resolves.toEqual({
        messages: [],
        batchId: '',
      });
    });

    it('leaves malformed or unidentified rows intact and deduplicates identified inputs', async () => {
      mockRedisService.lrange.mockResolvedValue([
        JSON.stringify(validMessageData),
        'invalid-json-{{{',
        'null',
        'true',
        '42',
        '{}',
        '{"messageId":" "}',
        JSON.stringify(validMessageData),
        { ...validMessageData, messageId: 'msg-456' },
      ]);
      const result = await service.claimPendingSnapshot('chat-123');
      expect(result.messages.map((message) => message.messageId)).toEqual(['msg-123', 'msg-456']);
      expect(mockRedisService.ltrim).not.toHaveBeenCalled();
      expect(mockRedisService.eval).not.toHaveBeenCalled();
    });
  });

  describe('ackPendingMessageIds', () => {
    it('confirms original IDs atomically and deduplicates retry input', async () => {
      await service.ackPendingMessageIds('chat-123', ['msg-123', 'msg-456', 'msg-123']);
      expect(mockRedisService.eval).toHaveBeenCalledWith(
        expect.stringContaining("redis.call('LREM'"),
        ['wecom:message:pending:chat-123'],
        ['["msg-123","msg-456"]'],
      );
      expect(mockRedisService.ltrim).not.toHaveBeenCalled();
    });

    it('retries an uncertain response using exactly the same original IDs', async () => {
      const delaySpy = jest
        .spyOn(service as unknown as ServicePrivateAccess, 'delay')
        .mockResolvedValue(undefined);
      mockRedisService.eval
        .mockRejectedValueOnce(new Error('response lost'))
        .mockResolvedValueOnce(1);
      await expect(service.ackPendingMessageIds('chat-123', ['msg-123'])).resolves.toBeUndefined();
      expect(mockRedisService.eval).toHaveBeenCalledTimes(2);
      expect(mockRedisService.eval.mock.calls[1]).toEqual(mockRedisService.eval.mock.calls[0]);
      expect(delaySpy).toHaveBeenCalledWith(200);
    });

    it('throws the last error after bounded local retries', async () => {
      const delaySpy = jest
        .spyOn(service as unknown as ServicePrivateAccess, 'delay')
        .mockResolvedValue(undefined);
      const finalError = new Error('redis still down');
      mockRedisService.eval
        .mockRejectedValueOnce(new Error('redis down 1'))
        .mockRejectedValueOnce(new Error('redis down 2'))
        .mockRejectedValueOnce(finalError);
      await expect(service.ackPendingMessageIds('chat-123', ['msg-123'])).rejects.toBe(finalError);
      expect(mockRedisService.eval).toHaveBeenCalledTimes(3);
      expect(delaySpy).toHaveBeenNthCalledWith(1, 200);
      expect(delaySpy).toHaveBeenNthCalledWith(2, 400);
    });

    it('rejects missing identities without touching Redis', async () => {
      await expect(service.ackPendingMessageIds('chat-123', [''])).rejects.toThrow(
        'reply_pending_identity_missing',
      );
      await service.ackPendingMessageIds('chat-123', []);
      expect(mockRedisService.eval).not.toHaveBeenCalled();
    });

    it('does not report acknowledgement when Redis gives no confirmation', async () => {
      jest.spyOn(service as unknown as ServicePrivateAccess, 'delay').mockResolvedValue(undefined);
      mockRedisService.eval.mockResolvedValue(null);
      await expect(service.ackPendingMessageIds('chat-123', ['msg-123'])).rejects.toThrow(
        'reply_pending_ack_unconfirmed',
      );
      expect(mockRedisService.eval).toHaveBeenCalledTimes(3);
      expect(mockRedisService.ltrim).not.toHaveBeenCalled();
    });
  });

  describe('processing lock heartbeat', () => {
    it('should renew the processing lock only for the current owner via Lua', async () => {
      mockRedisService.eval.mockResolvedValue(1);

      const renewed = await (service as unknown as ServicePrivateAccess).renewProcessingLock(
        'chat-123',
        'owner-123',
      );

      expect(renewed).toBe(true);
      expect(mockRedisService.eval).toHaveBeenCalledWith(
        expect.stringContaining("redis.call('expire'"),
        ['wecom:message:lock:chat-123'],
        ['owner-123', 90],
      );
      expect(mockRedisService.eval.mock.calls[0][0]).toContain(
        "redis.call('get', KEYS[1]) == ARGV[1]",
      );
    });

    it('should report failed renewal when the lock is missing or owned by another worker', async () => {
      mockRedisService.eval.mockResolvedValue(0);

      const renewed = await (service as unknown as ServicePrivateAccess).renewProcessingLock(
        'chat-123',
        'owner-123',
      );

      expect(renewed).toBe(false);
    });

    it('should renew on heartbeat interval and stop cleanly', async () => {
      jest.useFakeTimers();
      mockRedisService.eval.mockResolvedValue(1);

      const stopHeartbeat = service.startLockHeartbeat('chat-123', 'owner-123');

      await jest.advanceTimersByTimeAsync(30000);
      expect(mockRedisService.eval).toHaveBeenCalledTimes(1);

      stopHeartbeat();
      await jest.advanceTimersByTimeAsync(30000);
      expect(mockRedisService.eval).toHaveBeenCalledTimes(1);

      jest.useRealTimers();
    });
  });

  describe('checkAndProcessNewMessages', () => {
    it('should create follow-up job using remaining quiet window', async () => {
      mockRedisService.llen.mockResolvedValue(3);
      mockRedisService.get.mockResolvedValue(String(Date.now() - 500));
      mockMessageQueue.add.mockResolvedValue({ id: 'retry-job' });

      const result = await service.checkAndProcessNewMessages('chat-123');

      expect(result).toBe(true);
      expect(mockMessageQueue.add).toHaveBeenCalledWith(
        'process',
        { chatId: 'chat-123' },
        expect.objectContaining({
          delay: expect.any(Number),
          jobId: expect.stringContaining('chat-123:followup:'),
        }),
      );
    });

    it('should return false when no pending messages', async () => {
      mockRedisService.llen.mockResolvedValue(0);

      const result = await service.checkAndProcessNewMessages('chat-empty');

      expect(result).toBe(false);
      expect(mockMessageQueue.add).not.toHaveBeenCalled();
    });

    it('should return false when job creation fails', async () => {
      mockRedisService.llen.mockResolvedValue(2);
      mockMessageQueue.add.mockRejectedValue(new Error('Queue error'));

      const result = await service.checkAndProcessNewMessages('chat-error');

      expect(result).toBe(false);
    });
  });

  describe('scheduleLockRetryCheck', () => {
    it('should refresh pending TTL and schedule a delayed re-check when pending exists', async () => {
      mockRedisService.llen.mockResolvedValue(2);

      await service.scheduleLockRetryCheck('chat-123');

      // 续期 pending / lastMessageAt，保证消息能活到孤悬锁过期之后
      expect(mockRedisService.expire).toHaveBeenCalledWith('wecom:message:pending:chat-123', 300);
      expect(mockRedisService.expire).toHaveBeenCalledWith(
        'wecom:message:last-message-at:chat-123',
        300,
      );
      expect(mockMessageQueue.add).toHaveBeenCalledWith(
        'process',
        { chatId: 'chat-123' },
        expect.objectContaining({
          delay: 30000,
          jobId: expect.stringContaining('chat-123:lockretry:'),
        }),
      );
    });

    it('should be a no-op when pending queue is empty', async () => {
      mockRedisService.llen.mockResolvedValue(0);

      await service.scheduleLockRetryCheck('chat-empty');

      expect(mockRedisService.expire).not.toHaveBeenCalled();
      expect(mockMessageQueue.add).not.toHaveBeenCalled();
    });

    it('should retry queue errors and then throw so Bull can mark/retry the current job', async () => {
      mockRedisService.llen.mockResolvedValue(1);
      mockMessageQueue.add.mockRejectedValue(new Error('Queue error'));
      jest.spyOn(service as unknown as ServicePrivateAccess, 'delay').mockResolvedValue(undefined);

      await expect(service.scheduleLockRetryCheck('chat-err')).rejects.toThrow('Queue error');
      expect(mockMessageQueue.add).toHaveBeenCalledTimes(3);
    });
  });

  describe('scheduleQuietWindowRetryCheck', () => {
    it('uses the remaining quiet window and refreshes pending leases', async () => {
      mockRedisService.llen.mockResolvedValue(1);
      mockRedisService.get.mockResolvedValue(String(Date.now() - 500));

      await expect(service.scheduleQuietWindowRetryCheck('chat-123')).resolves.toBe(true);

      expect(mockRedisService.expire).toHaveBeenCalledWith('wecom:message:pending:chat-123', 300);
      expect(mockMessageQueue.add).toHaveBeenCalledWith(
        'process',
        { chatId: 'chat-123' },
        expect.objectContaining({
          delay: expect.any(Number),
          jobId: expect.stringContaining('chat-123:quietretry:'),
        }),
      );
      expect(mockMessageQueue.add.mock.calls[0][2].delay).toBeGreaterThan(0);
    });

    it('throws after retry exhaustion instead of leaving pending to expire silently', async () => {
      mockRedisService.llen.mockResolvedValue(1);
      mockMessageQueue.add.mockRejectedValue(new Error('Queue error'));
      jest.spyOn(service as unknown as ServicePrivateAccess, 'delay').mockResolvedValue(undefined);

      await expect(service.scheduleQuietWindowRetryCheck('chat-err')).rejects.toThrow(
        'Queue error',
      );
      expect(mockMessageQueue.add).toHaveBeenCalledTimes(3);
    });

    it('does not create a retry job when pending is already empty', async () => {
      mockRedisService.llen.mockResolvedValue(0);

      await expect(service.scheduleQuietWindowRetryCheck('chat-empty')).resolves.toBe(false);
      expect(mockMessageQueue.add).not.toHaveBeenCalled();
    });
  });

  describe('isQuietWindowElapsed', () => {
    it('should return false when the last message is still within quiet window', async () => {
      mockRedisService.get.mockResolvedValue(String(Date.now() - 500));

      const result = await service.isQuietWindowElapsed('chat-123');

      expect(result).toBe(false);
    });

    it('should return true when the quiet window has elapsed', async () => {
      mockRedisService.get.mockResolvedValue(String(Date.now() - 3000));

      const result = await service.isQuietWindowElapsed('chat-123');

      expect(result).toBe(true);
    });
  });

  describe('getStats', () => {
    it('should return current merge configuration stats', () => {
      const stats = service.getStats();

      expect(stats).toMatchObject({
        mergeDelayMs: expect.any(Number),
      });
    });
  });
});
