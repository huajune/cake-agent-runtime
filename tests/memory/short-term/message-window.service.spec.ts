import { MessageWindowService } from '@memory/short-term/message-window.service';
import { buildChatHistoryCacheKey } from '@memory/short-term/chat-history-cache.util';
import { StorageMessageSource, StorageMessageType } from '@enums/storage-message.enum';

describe('MessageWindowService', () => {
  const BASE = Date.parse('2026-11-20T09:00:00+08:00');

  const mockRepo = {
    getChatHistory: jest.fn(),
  };

  const mockRedis = {
    lrange: jest.fn(),
    eval: jest.fn(),
    rpush: jest.fn(),
    expire: jest.fn(),
    ltrim: jest.fn(),
    setex: jest.fn(),
  };

  const mockConfig = {
    sessionWindowMaxMessages: 60,
    sessionWindowMaxChars: 100, // small for testing trim
    sessionTtlDays: 1,
    sessionTtl: 86400,
    historyWindowSeconds: 7 * 86400,
    consolidationGapSeconds: 7 * 86400,
  };

  /** 回填脚本 ARGV = [maxMessages, ttlSeconds, ...payloads]，取出 payload 段。 */
  const rebuildPayloads = (): string[] => {
    const [, , args] = mockRedis.eval.mock.calls[0] as [string, string[], (string | number)[]];
    return args.slice(2) as string[];
  };

  let service: MessageWindowService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new MessageWindowService(mockRepo as never, mockConfig as never, mockRedis as never);
  });

  it('should return empty array when repo returns empty', async () => {
    mockRedis.lrange.mockResolvedValue([]);
    mockRepo.getChatHistory.mockResolvedValue([]);

    const result = await service.getMessages('chat_1');

    expect(result).toEqual([]);
    expect(mockRepo.getChatHistory).toHaveBeenCalledWith('chat_1', 60, { requireAvailable: true });
  });

  it('should inject time context into messages', async () => {
    mockRedis.lrange.mockResolvedValue([]);
    mockRepo.getChatHistory.mockResolvedValue([
      { messageId: 'm1', role: 'user', content: '你好', timestamp: BASE },
    ]);

    const result = await service.getMessages('chat_1');

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ role: 'user', messageId: 'm1', timestamp: BASE });
    expect(result[0].content).toContain('你好');
    expect(result[0].content).toContain('[消息发送时间');
  });

  it('should trim messages when exceeding char limit', async () => {
    mockRedis.lrange.mockResolvedValue([]);
    mockRepo.getChatHistory.mockResolvedValue([
      { messageId: 'm1', role: 'user', content: 'A'.repeat(60), timestamp: BASE },
      {
        messageId: 'm2',
        role: 'assistant',
        content: 'B'.repeat(60),
        timestamp: BASE + 1000,
      },
      { messageId: 'm3', role: 'user', content: 'C'.repeat(30), timestamp: BASE + 2000 },
    ]);

    const result = await service.getMessages('chat_1');

    // With time context added, each message is longer than raw content.
    // The trim should keep the most recent messages within 100 chars.
    // At minimum, the last message should be kept.
    expect(result.length).toBeLessThanOrEqual(3);
    expect(result[result.length - 1].content).toContain('C');
  });

  it('should return empty array on error', async () => {
    mockRedis.lrange.mockResolvedValue([]);
    mockRepo.getChatHistory.mockRejectedValue(new Error('db error'));

    const result = await service.getMessages('chat_1');

    expect(result).toEqual([]);
  });

  it('should prefer redis cache over db history', async () => {
    mockRedis.lrange.mockResolvedValue([
      JSON.stringify({
        chatId: 'chat_1',
        messageId: 'm1',
        role: 'user',
        content: '缓存消息',
        timestamp: BASE,
        provenanceVersion: 2,
      }),
    ]);

    const result = await service.getMessages('chat_1');

    expect(mockRedis.lrange).toHaveBeenCalledWith(buildChatHistoryCacheKey('chat_1'), 0, -1);
    expect(mockRepo.getChatHistory).not.toHaveBeenCalled();
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ messageId: 'm1', timestamp: BASE });
    expect(result[0].content).toContain('缓存消息');
  });

  it('should filter cached messages after the inclusive cutoff', async () => {
    mockRedis.lrange.mockResolvedValue([
      JSON.stringify({
        chatId: 'chat_1',
        messageId: 'm1',
        role: 'user',
        content: '本批消息',
        timestamp: BASE,
        provenanceVersion: 2,
      }),
      JSON.stringify({
        chatId: 'chat_1',
        messageId: 'm2',
        role: 'user',
        content: '下一批 pending',
        timestamp: BASE + 1000,
        provenanceVersion: 2,
      }),
    ]);

    const result = await service.getMessages('chat_1', {
      endTimeInclusive: BASE,
    });

    expect(mockRepo.getChatHistory).not.toHaveBeenCalled();
    expect(result).toHaveLength(1);
    expect(result[0].content).toContain('本批消息');
    expect(result[0].content).not.toContain('下一批 pending');
  });

  it('should not push the inclusive cutoff down to db and filter only user messages in memory', async () => {
    const customService = new MessageWindowService(
      mockRepo as never,
      { ...mockConfig, sessionWindowMaxChars: 100000 } as never,
      mockRedis as never,
    );
    mockRedis.lrange.mockResolvedValue([]);
    mockRepo.getChatHistory.mockResolvedValue([
      { messageId: 'u1', role: 'user', content: '好的', timestamp: BASE + 1000 },
      { messageId: 'a1', role: 'assistant', content: '岗位卡片已投递', timestamp: BASE + 2000 },
      { messageId: 'u2', role: 'user', content: '下一批 pending', timestamp: BASE + 3000 },
    ]);

    const result = await customService.getMessages('chat_1', {
      endTimeInclusive: BASE + 1000,
    });

    // 边界与滚动窗口都不下推到 SQL（SQL 无法区分角色），DB 只按条数封顶
    expect(mockRepo.getChatHistory).toHaveBeenCalledWith('chat_1', 60, { requireAvailable: true });

    // 边界后的 assistant 保留（插到触发块之前），边界后的 user 裁掉
    expect(result.map((m) => m.role)).toEqual(['assistant', 'user']);
    expect(result[0].content).toContain('岗位卡片已投递');
    expect(result[1].content).toContain('好的');
    expect(result.some((m) => m.content.includes('下一批 pending'))).toBe(false);

    // 缓存回填保留未裁剪的完整窗口
    expect(rebuildPayloads()).toHaveLength(3);
  });

  it('should keep post-cutoff assistant messages from cache, reinserted before the trailing user block', async () => {
    const customService = new MessageWindowService(
      mockRepo as never,
      { ...mockConfig, sessionWindowMaxChars: 100000 } as never,
      mockRedis as never,
    );
    mockRedis.lrange.mockResolvedValue([
      JSON.stringify({
        chatId: 'chat_1',
        messageId: 'a1',
        role: 'assistant',
        content: '给你看最近的3家',
        timestamp: BASE,
        provenanceVersion: 2,
      }),
      JSON.stringify({
        chatId: 'chat_1',
        messageId: 'u1',
        role: 'user',
        content: '好的',
        timestamp: BASE + 1000,
        provenanceVersion: 2,
      }),
      JSON.stringify({
        chatId: 'chat_1',
        messageId: 'a2',
        role: 'assistant',
        content: '1. 必胜客岗位卡片',
        timestamp: BASE + 2000,
        provenanceVersion: 2,
      }),
      JSON.stringify({
        chatId: 'chat_1',
        messageId: 'u2',
        role: 'user',
        content: '下一批 pending',
        timestamp: BASE + 3000,
        provenanceVersion: 2,
      }),
    ]);

    const result = await customService.getMessages('chat_1', {
      endTimeInclusive: BASE + 1000,
    });

    expect(mockRepo.getChatHistory).not.toHaveBeenCalled();
    // 已投递的岗位卡片保留，且插在本轮触发消息「好的」之前，窗口仍以 user 收尾
    expect(result.map((m) => m.role)).toEqual(['assistant', 'assistant', 'user']);
    expect(result[1].content).toContain('必胜客岗位卡片');
    expect(result[2].content).toContain('好的');
    expect(result.some((m) => m.content.includes('下一批 pending'))).toBe(false);
  });

  it('按回调 ID 分开已经处理的提问、本批连发及下一轮输入', async () => {
    mockRedis.lrange.mockResolvedValue([]);
    mockRepo.getChatHistory.mockResolvedValue([
      { messageId: 'old', role: 'user', content: '品牌', timestamp: BASE },
      { messageId: 'a', role: 'user', content: '品牌', timestamp: BASE + 1000 },
      { messageId: 'part', role: 'assistant', content: '刚查过', timestamp: BASE + 1500 },
      { messageId: 'b', role: 'user', content: '不招了吗', timestamp: BASE + 2000 },
      { messageId: 'pending', role: 'user', content: '再看看', timestamp: BASE + 2000 },
      { messageId: 'later', role: 'user', content: '还有呢', timestamp: BASE + 3000 },
      { messageId: 'sent', role: 'assistant', content: '刚查过，暂无空缺', timestamp: BASE + 4000 },
    ]);
    const customService = new MessageWindowService(
      mockRepo as never,
      { ...mockConfig, sessionWindowMaxChars: 1000 } as never,
      mockRedis as never,
    );
    const result = await customService.getMessages('x', {
      endTimeInclusive: BASE + 2000,
      currentUserMessage: '品牌\n不招了吗',
      currentInputIds: ['a', 'b'],
    });
    expect(result.map((m) => m.messageId)).toEqual(['old', 'part', 'sent', 'a', 'b']);
  });

  it('本批未完整入库时不把旧问题当作新消息', async () => {
    mockRedis.lrange.mockResolvedValue([]);
    mockRepo.getChatHistory.mockResolvedValue([
      { messageId: 'old', role: 'user', content: '品牌', timestamp: BASE },
    ]);
    expect(
      await service.getMessages('x', {
        endTimeInclusive: BASE + 1000,
        currentUserMessage: '不招了吗',
        currentInputIds: ['new'],
      }),
    ).toEqual([]);
  });

  it('should read the latest N rows from DB without a time predicate', async () => {
    // 滚动窗口锚在末条可见消息，按 now 过滤会让主动复聊丢失上次咨询，
    // 所以 DB 侧只留条数硬上限，窗口在内存里套。
    mockRedis.lrange.mockResolvedValue([]);
    mockRepo.getChatHistory.mockResolvedValue([]);

    await service.getMessages('chat_custom');

    expect(mockRepo.getChatHistory).toHaveBeenCalledTimes(1);
    expect(mockRepo.getChatHistory).toHaveBeenCalledWith('chat_custom', 60, {
      requireAvailable: true,
    });
  });

  it('should preserve provenance from DB history through time injection and cache backfill', async () => {
    mockRedis.lrange.mockResolvedValue([]);
    mockRepo.getChatHistory.mockResolvedValue([
      {
        messageId: 'manual-1',
        role: 'assistant',
        content: '上海嘉定同济园是吧',
        timestamp: BASE,
        source: StorageMessageSource.MOBILE_PUSH,
        messageType: StorageMessageType.TEXT,
        isSelf: true,
      },
    ]);

    const result = await service.getMessages('chat_1');

    expect(result[0]).toMatchObject({
      role: 'assistant',
      source: StorageMessageSource.MOBILE_PUSH,
      messageType: StorageMessageType.TEXT,
      isSelf: true,
    });
    const serialized = rebuildPayloads()[0];
    expect(JSON.parse(serialized)).toMatchObject({
      source: StorageMessageSource.MOBILE_PUSH,
      messageType: StorageMessageType.TEXT,
      isSelf: true,
    });
  });

  it('should rebuild the cache with a single atomic script carrying limits and ttl', async () => {
    mockRedis.lrange.mockResolvedValue([]);
    mockRepo.getChatHistory.mockResolvedValue([
      { messageId: 'u1', role: 'user', content: '你好', timestamp: Date.now() - 1000 },
    ]);

    await service.getMessages('chat_1');

    // 不再是 del → rpush → expire → ltrim 四次往返，避免并发追加插进 DEL 与 RPUSH 之间
    expect(mockRedis.rpush).not.toHaveBeenCalled();
    expect(mockRedis.ltrim).not.toHaveBeenCalled();
    expect(mockRedis.expire).not.toHaveBeenCalled();
    expect(mockRedis.eval).toHaveBeenCalledTimes(1);
    const [, keys, args] = mockRedis.eval.mock.calls[0] as [string, string[], (string | number)[]];
    expect(keys).toEqual([buildChatHistoryCacheKey('chat_1')]);
    expect(args.slice(0, 2)).toEqual([60, 86400]);
    expect(args).toHaveLength(3);
  });

  it('should not create the cache key when DB history is empty', async () => {
    mockRedis.lrange.mockResolvedValue([]);
    mockRepo.getChatHistory.mockResolvedValue([]);

    const result = await service.getMessages('chat_empty');

    expect(result).toEqual([]);
    expect(mockRedis.eval).not.toHaveBeenCalled();
  });

  describe('按真实消息间隔和当前段末条时间确定窗口', () => {
    const DAY = 86400 * 1000;
    const entry = (
      messageId: string,
      role: 'user' | 'assistant',
      content: string,
      timestamp: number,
    ) => ({ chatId: 'chat_1', messageId, role, content, timestamp });
    const wide = () =>
      new MessageWindowService(
        mockRepo as never,
        { ...mockConfig, sessionWindowMaxChars: 100000 } as never,
        mockRedis as never,
      );

    it('回访首轮与下一轮共享同一段起点，无需摘要', async () => {
      const now = Date.now();
      const anchor = now - 20 * DAY; // 上一段咨询里候选人最后一次开口
      const history = [
        JSON.stringify(entry('too-old', 'user', '一个月前', anchor - 8 * DAY)),
        JSON.stringify(entry('u-old', 'user', '上一段开头', anchor - 2 * DAY)),
        JSON.stringify(entry('a-old', 'assistant', '上一段回复', anchor - DAY)),
        JSON.stringify(entry('u-anchor', 'user', '上一段最后一句', anchor)),
        JSON.stringify(entry('a-tail', 'assistant', '上一段收尾', anchor + 60_000)),
        JSON.stringify(entry('u-now', 'user', '还在招吗', now)),
      ];
      mockRedis.lrange.mockResolvedValue(history);

      const result = await wide().getMessages('chat_1');

      expect(mockRepo.getChatHistory).not.toHaveBeenCalled();
      expect(result.map((m) => m.timestamp)).toEqual([now]);
      mockRedis.lrange.mockResolvedValue([
        ...history,
        JSON.stringify(entry('a', 'assistant', '你在哪', now + 1000)),
        JSON.stringify(entry('u2', 'user', '上海', now + 2000)),
      ]);
      expect((await wide().getMessages('chat_1')).map((m) => m.timestamp)).toEqual([
        now,
        now + 1000,
        now + 2000,
      ]);
    });

    it('闲置后已送达的复聊触达与候选人新答复进入同一段', async () => {
      const now = Date.now();
      mockRedis.lrange.mockResolvedValue([
        JSON.stringify(entry('u-old', 'user', '半月前咨询', now - 15 * DAY)),
        JSON.stringify(entry('a-old', 'assistant', '半月前回复', now - 15 * DAY + 60_000)),
        JSON.stringify(entry('touch', 'assistant', '复聊触达', now - 2 * DAY)),
        JSON.stringify(entry('u-now', 'user', '在的', now)),
      ]);

      const result = await wide().getMessages('chat_1');

      expect(result.map((m) => m.content.split('\n')[0])).toEqual(['复聊触达', '在的']);
    });

    it('首次咨询排除上月已发送的招呼', async () => {
      const now = Date.now();
      mockRedis.lrange.mockResolvedValue([
        JSON.stringify(entry('greet', 'assistant', '你好呀', now - 30 * DAY)),
        JSON.stringify(entry('u1', 'user', '我想找工作', now - 1000)),
        JSON.stringify(entry('u2', 'user', '有岗位吗', now)),
      ]);

      const result = await wide().getMessages('chat_1');

      expect(result.map((m) => m.timestamp)).toEqual([now - 1000, now]);
    });

    it('尚未收到新消息的主动复聊仍可读取末次咨询', async () => {
      const old = Date.parse('2026-11-01T09:00:00+08:00');
      mockRedis.lrange.mockResolvedValue(
        [entry('u', 'user', '找工作', old), entry('a', 'assistant', '好的', old + 1000)].map((m) =>
          JSON.stringify(m),
        ),
      );
      expect((await wide().getMessages('chat_1')).map((m) => m.timestamp)).toEqual([
        old,
        old + 1000,
      ]);
    });
    it('连续十天每两天发言，只回看末条之前七天', async () => {
      mockRedis.lrange.mockResolvedValue([]);
      const rows = [0, 2, 4, 6, 8, 10].map((day) =>
        entry(String(day), 'user', '查岗', BASE + day * DAY),
      );
      mockRepo.getChatHistory.mockResolvedValue(rows);
      expect((await wide().getMessages('chat_1')).map((m) => m.timestamp)).toEqual(
        rows.slice(2).map((m) => m.timestamp),
      );
    });
    it('已知本轮回调跨过断层且 Redis 滞后时，DB 补全本轮连发消息', async () => {
      const old = entry('old', 'user', '上月求职', BASE - 20 * DAY);
      const latest = entry('new', 'user', '附近有岗吗', BASE);
      mockRedis.lrange.mockResolvedValue([JSON.stringify(old)]);
      mockRepo.getChatHistory.mockResolvedValue([
        old,
        entry('new-1', 'user', '我住南京', BASE - 1_000),
        latest,
      ]);
      const result = await wide().getMessages('chat_1', {
        endTimeInclusive: BASE,
        currentUserMessage: '我住南京\n附近有岗吗',
      });
      expect(mockRepo.getChatHistory).toHaveBeenCalledTimes(1);
      expect(result.map((message) => message.messageId)).toEqual(['new-1', 'new']);
    });

    it('DB 也尚未写入回访时交回空窗口，让 lifecycle 使用当前回调', async () => {
      const old = entry('old', 'user', '旧段求职', BASE - 7 * DAY);
      mockRedis.lrange.mockResolvedValue([JSON.stringify(old)]);
      mockRepo.getChatHistory.mockResolvedValue([old]);
      expect(
        await wide().getMessages('chat_1', {
          endTimeInclusive: BASE,
          currentUserMessage: '你好',
        }),
      ).toEqual([]);
    });

    it('缓存含当前回调时不回查 DB，乱序写入仍按时间取最新段', async () => {
      const current = entry('new', 'user', '新输入', BASE);
      const old = entry('old', 'assistant', '上月咨询', BASE - 20 * DAY);
      mockRedis.lrange.mockResolvedValue([current, old].map((item) => JSON.stringify(item)));
      const result = await wide().getMessages('chat_1', {
        endTimeInclusive: BASE,
        currentUserMessage: '新输入',
      });
      expect(mockRepo.getChatHistory).not.toHaveBeenCalled();
      expect(result.map((message) => message.messageId)).toEqual(['new']);
    });

    it('回放既有批次时不让随后另一咨询段的回复覆盖原触发消息', async () => {
      mockRedis.lrange.mockResolvedValue(
        [
          entry('trigger', 'user', '原触发', BASE),
          entry('reply', 'assistant', '两周后回复', BASE + 14 * DAY),
        ].map((item) => JSON.stringify(item)),
      );
      const result = await wide().getMessages('chat_1', {
        endTimeInclusive: BASE,
        currentUserMessage: '原触发',
      });
      expect(result.map((message) => message.messageId)).toEqual(['trigger']);
    });

    it('applies the same window on the DB fallback path', async () => {
      const now = Date.now();
      const anchor = now - 20 * DAY;
      mockRedis.lrange.mockResolvedValue([]);
      mockRepo.getChatHistory.mockResolvedValue([
        { messageId: 'too-old', role: 'user', content: '一个月前', timestamp: anchor - 8 * DAY },
        {
          messageId: 'a-old',
          role: 'assistant',
          content: '一个月前回复',
          timestamp: anchor - 8 * DAY + 60_000,
        },
        { messageId: 'u-anchor', role: 'user', content: '上一段最后一句', timestamp: anchor },
        {
          messageId: 'a-tail',
          role: 'assistant',
          content: '上一段收尾',
          timestamp: anchor + 60_000,
        },
        { messageId: 'u-now', role: 'user', content: '还在招吗', timestamp: now },
      ]);

      const result = await wide().getMessages('chat_1');

      expect(result.map((m) => m.content.split('\n')[0])).toEqual(['还在招吗']);
      // 回填仍存完整快照，窗口只是读取视图
      expect(rebuildPayloads()).toHaveLength(5);
    });
  });

  it('distinguishes a failed history read from a successful empty read', async () => {
    mockRedis.lrange.mockResolvedValue([]);
    mockRepo.getChatHistory.mockRejectedValueOnce(new Error('db error')).mockResolvedValueOnce([]);
    await expect(service.readMessages('chat_1')).rejects.toThrow('db error');
    await expect(service.readMessages('chat_1')).resolves.toEqual([]);
  });

  it('uses the loaded history if Redis cannot cache it', async () => {
    mockRedis.lrange.mockRejectedValueOnce(new Error('redis offline'));
    mockRedis.eval.mockRejectedValueOnce(new Error('redis offline'));
    mockRepo.getChatHistory.mockResolvedValueOnce([
      { messageId: 'm1', role: 'assistant', content: '时薪25元/时', timestamp: BASE },
    ]);
    const history = await service.readMessages('chat_1');
    expect(history).toHaveLength(1);
    expect(history[0].content).toContain('时薪25元/时');
  });
});
