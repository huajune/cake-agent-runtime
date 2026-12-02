import { ReplyRepairContextProvider } from '@agent/reply-repair/reply-repair-context.provider';

describe('ReplyRepairContextProvider', () => {
  it('回复修复也按摘要结束时间隔离旧偏好和旧消息，下一轮可参考历史', async () => {
    const messages = [
      { role: 'user', content: '想在天津上班\n[消息发送时间：2026-09-01 09:30]' },
      { role: 'assistant', content: '收到\n[消息发送时间：2026-09-01 10:00]' },
      { role: 'user', content: '你好\n[消息发送时间：2026-09-02 11:00]' },
    ];
    const snapshot = {
      shortTerm: { messageWindow: messages, sessionState: null, stage: {} },
      longTerm: {
        recentSessionSummary: { sessionId: 'session', endTime: '2026-09-01T10:00:00+08:00' },
        semantic: {
          profile: null,
          jobIntent: { city: { value: '天津' } },
        },
      },
    };
    const provider = new ReplyRepairContextProvider(
      { onTurnStart: jest.fn().mockResolvedValue(snapshot) } as never,
      {} as never,
      { get: jest.fn() } as never,
    );
    const input = { corpId: 'corp', userId: 'user', sessionId: 'session' };
    const otherSession = await provider.build({ ...input, sessionId: 'other-session' });
    expect(otherSession.recentMessages[0]?.content).toBe('想在天津上班');
    const first = await provider.build(input);
    expect(first.longTermPreferenceLines).toEqual([]);
    expect(first.recentMessages).toEqual([{ role: 'user', content: '你好' }]);
    messages.push(
      { role: 'assistant', content: '你想在哪找？' },
      { role: 'user', content: '南京' },
    );
    const second = await provider.build(input);
    expect(second.longTermPreferenceLines.join(' ')).toContain('天津');
    expect(second.recentMessages.map((item) => item.content)).toEqual([
      '你好',
      '你想在哪找？',
      '南京',
    ]);
  });

  it('builds repair context from memory and group inventory without using generator preparation', async () => {
    const memory = {
      onTurnStart: jest.fn().mockResolvedValue({
        shortTerm: {
          messageWindow: [
            { role: 'user', content: '上海有餐饮兼职吗【消息发送时间：昨天】' },
            { role: 'assistant', content: '可以，我帮你看看' },
          ],
          sessionState: {
            facts: {
              interview_info: {},
              preferences: {
                city: { value: '上海', confidence: 'high' },
              },
            },
            currentFocusJob: {
              jobId: 1,
              brandName: 'M Stand',
              jobName: '店员',
              storeName: '静安店',
              cityName: '上海',
              regionName: '静安',
              laborForm: '兼职',
              salaryDesc: '24元/小时',
              jobCategoryName: '餐饮',
            },
            presentedJobs: [],
            lastCandidatePool: [],
            invitedGroups: [
              {
                groupName: '上海餐饮兼职群',
                city: '上海',
                industry: '餐饮',
                invitedAt: '2026-07-09T10:00:00.000Z',
              },
            ],
          },
          stage: { currentStage: 'job_consultation' },
        },
        turnHints: null,
        longTerm: {
          semantic: { profile: { name: '候选人A' }, jobIntent: null },
        },
      }),
    };
    const groupResolver = {
      resolveGroups: jest.fn().mockResolvedValue([
        {
          city: '上海',
          industry: '餐饮',
          groupName: '上海餐饮兼职群',
          imRoomId: 'r1',
          tag: '兼职群',
          imBotId: 'bot',
          token: 'token',
          memberCount: 12,
        },
      ]),
    };
    const config = { get: jest.fn().mockReturnValue('200') };
    const provider = new ReplyRepairContextProvider(
      memory as never,
      groupResolver as never,
      config as never,
    );

    const result = await provider.build({
      corpId: 'corp-1',
      userId: 'user-1',
      sessionId: 'sess-1',
      currentUserMessage: '上海有餐饮兼职吗',
      shortTermEndTimeInclusive: 123,
    });

    expect(memory.onTurnStart).toHaveBeenCalledWith(
      'corp-1',
      'user-1',
      'sess-1',
      '上海有餐饮兼职吗',
      {
        includeShortTerm: true,
        shortTermEndTimeInclusive: 123,
      },
    );
    expect(result.recentMessages[0]).toEqual({ role: 'user', content: '上海有餐饮兼职吗' });
    expect(result.factLines).toContain('- 意向城市: 上海（置信度: high）');
    expect(result.jobLines[0]).toContain('静安店');
    expect(result.invitedGroupLines[0]).toContain('上海餐饮兼职群');
    expect(result.groupInventory).toEqual(
      expect.objectContaining({
        city: '上海',
        hasAnyGroup: true,
        lines: ['- 餐饮：1 个群（均有空位）'],
      }),
    );
  });
});
