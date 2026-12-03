import { readEpisodeWindow } from '../../helpers/episode-window.fixture';
import { cityFixture, sessionFactsOf } from '../../helpers/session-facts.fixture';
import { ReplyRepairContextProvider } from '@agent/reply-repair/reply-repair-context.provider';
import type { GroupContext } from '@biz/group-task/group-task.types';
import type { CityAttestation } from '@shared-types/turn.types';

describe('ReplyRepairContextProvider', () => {
  it('回复修复读取源头咨询段，下一轮可参考历史意向', async () => {
    const messages = [
      { role: 'user', content: '想在天津上班\n[消息发送时间：2026-09-01 09:30]' },
      { role: 'assistant', content: '收到\n[消息发送时间：2026-09-01 10:00]' },
      { role: 'user', content: '你好\n[消息发送时间：2026-09-20 11:00]' },
    ];
    const snapshot = {
      shortTerm: {
        messageWindow: await readEpisodeWindow(messages),
        sessionState: null,
        stage: {},
      },
      longTerm: {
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
    const first = await provider.build(input);
    expect(first.longTermPreferenceLines).toEqual([]);
    expect(first.recentMessages).toEqual([{ role: 'user', content: '你好' }]);
    messages.push(
      { role: 'assistant', content: '你想在哪找？\n[消息发送时间：2026-09-20 11:01]' },
      { role: 'user', content: '南京\n[消息发送时间：2026-09-20 11:02]' },
    );
    snapshot.shortTerm.messageWindow = await readEpisodeWindow(messages);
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
            facts: sessionFactsOf({ preferences: { city: cityFixture('上海') } }),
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
    expect(result.factLines).toContain('- 意向城市: 上海（置信度: high，来源: rule）');
    expect(result.jobLines[0]).toContain('静安店');
    expect(result.invitedGroupLines[0]).toContain('上海餐饮兼职群');
    expect(result.groupInventory).toEqual({
      city: '上海',
      industries: [{ industry: '餐饮', groupCount: 1, availableCount: 1 }],
    });
    expect(groupResolver.resolveGroups).toHaveBeenCalledWith('兼职群', { requireComplete: true });
  });

  describe('兼职群库存', () => {
    const input = { corpId: 'corp', userId: 'user', sessionId: 'session' };
    const attested: CityAttestation = {
      city: '杭州',
      source: 'location_share',
      evidence: '定位分享',
    };
    const nationwideResult: CityAttestation = {
      city: '北京',
      source: 'geocode_unique',
      nationwideSearch: true,
      evidence: '全国唯一地址',
    };

    function setup(
      sessionCity: ReturnType<typeof cityFixture> | null,
      groups: Pick<GroupContext, 'city' | 'industry' | 'imRoomId' | 'memberCount'>[] = [],
    ) {
      const snapshot = {
        shortTerm: {
          messageWindow: [],
          sessionState: { facts: sessionFactsOf({ preferences: { city: sessionCity } }) },
          stage: {},
        },
        longTerm: { semantic: {} },
      };
      const resolveGroups = jest.fn().mockResolvedValue(groups);
      const provider = new ReplyRepairContextProvider(
        { onTurnStart: jest.fn().mockResolvedValue(snapshot) } as never,
        { resolveGroups } as never,
        { get: jest.fn().mockReturnValue('200') } as never,
      );
      return { provider, resolveGroups };
    }

    it.each([null, cityFixture('佛山')])(
      '优先选首版定位确权的杭州（归档城市 %j）',
      async (city) => {
        const { provider } = setup(city, [
          { city: '杭州市', industry: '零售', imRoomId: 'hz', memberCount: 199 },
          { city: '佛山', industry: '餐饮', imRoomId: 'fs' },
        ]);
        const result = await provider.build({ ...input, turnGeo: { cityAttestation: attested } });
        expect(result.groupInventory).toEqual({
          city: '杭州',
          industries: [{ industry: '零售', groupCount: 1, availableCount: 1 }],
        });
      },
    );

    it('全国唯一结果仅回退高置信会话城市', async () => {
      const { provider } = setup(cityFixture('佛山'), [
        { city: '佛山', imRoomId: 'fs' },
        { city: '北京', imRoomId: 'bj' },
      ]);
      const result = await provider.build({
        ...input,
        turnGeo: { cityAttestation: nationwideResult },
      });
      expect(result.groupInventory).toEqual({
        city: '佛山',
        industries: [{ industry: '未分类', groupCount: 1, availableCount: 1 }],
      });
    });

    it.each([
      [cityFixture('佛山', 'medium'), undefined],
      [null, nationwideResult],
      [cityFixture('佛山', 'medium'), nationwideResult],
    ] as const)('未确认城市不读取任何群库存（%j，%j）', async (city, cityAttestation) => {
      const { provider, resolveGroups } = setup(city);
      const result = await provider.build({ ...input, turnGeo: { cityAttestation } });
      expect(resolveGroups).not.toHaveBeenCalled();
      expect(result.groupInventory).toBeUndefined();
    });

    it('全城只有满员群或缺少房间 ID 时，各行业可用数均为零', async () => {
      const { provider } = setup(cityFixture('杭州'), [
        { city: '杭州', industry: '餐饮', imRoomId: 'full', memberCount: 200 },
        { city: '杭州市', industry: '零售', imRoomId: '' },
        { city: '上海', industry: '餐饮', imRoomId: 'available', memberCount: 1 },
      ]);
      expect((await provider.build(input)).groupInventory).toEqual({
        city: '杭州',
        industries: [
          { industry: '餐饮', groupCount: 1, availableCount: 0 },
          { industry: '零售', groupCount: 1, availableCount: 0 },
        ],
      });
    });

    it('群库读取失败时保持未知', async () => {
      const { provider, resolveGroups } = setup(cityFixture('杭州'));
      resolveGroups.mockRejectedValueOnce(new Error('群库超时'));
      expect((await provider.build(input)).groupInventory).toBeUndefined();
    });
  });
});
