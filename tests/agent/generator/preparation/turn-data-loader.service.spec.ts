import { CallerKind } from '@enums/agent.enum';
import {
  buildGroupInventoryView,
  TurnDataLoaderService,
} from '@agent/generator/preparation/turn-data-loader.service';
import { GroupInventorySection } from '@agent/generator/context/sections/working/group-inventory.section';
import { sessionFactsOf } from '../../../helpers/session-facts.fixture';
import { testTurnHint, testTurnHints } from '../../../helpers/turn-hints.fixture';

describe('TurnDataLoaderService', () => {
  it.each([true, false])('按当前消息窗口过滤海报，兼容分钟时间与本轮消息 ID %s', async (exact) => {
    const endTime = '2026-11-01T10:00:00+08:00';
    const visualFacts = {
      kind: 'job_posting',
      rawDescription: '海报',
      fields: [{ key: 'brand', value: '肯德基' }],
    };
    const getVisualFacts = jest.fn().mockResolvedValue([
      { messageId: 'historical', content: '旧海报', visualFacts, timestamp: endTime },
      {
        messageId: 'fresh',
        content: '新海报',
        visualFacts,
        timestamp: '2026-11-20T10:00:00.231+08:00',
      },
      {
        messageId: 'earlier',
        content: '毫秒边界前',
        visualFacts,
        timestamp: '2026-11-20T10:00:00.230+08:00',
      },
      { messageId: 'current', content: '本轮缺时间戳', visualFacts },
      { messageId: 'unknown', content: '无法核实的旧图', visualFacts },
    ]);
    const onTurnStart = jest.fn().mockResolvedValue({
      shortTerm: {
        stage: {},
        messageWindow: [
          {
            role: 'user',
            content: '你好\n[消息发送时间：2026-11-20 10:00]',
            timestamp: exact ? Date.parse('2026-11-20T10:00:00.231+08:00') : undefined,
          },
        ],
      },
      longTerm: {},
    });
    const snapshot = await buildLoader({ getVisualFacts, onTurnStart }).load(
      {
        callerKind: CallerKind.WECOM,
        corpId: 'c',
        userId: 'u',
        sessionId: 'session',
        imageMessageIds: ['current'],
        messages: [],
      } as never,
      baseInput(),
    );
    expect(snapshot.visualFacts?.map((entry) => entry.content)).toEqual(
      exact ? ['新海报', '本轮缺时间戳'] : ['新海报', '毫秒边界前', '本轮缺时间戳'],
    );
  });

  it('only connects screenshots with identities present in the visible window', async () => {
    const content = '[图片消息] 岗位海报';
    const row = (messageId: string, brand: string) => ({
      messageId,
      content,
      timestamp: '2026-11-20T10:00:00.000+08:00',
      visualFacts: {
        rawDescription: content,
        kind: 'job_posting',
        fields: [{ key: 'brand', value: brand }],
      },
    });
    const getVisualFacts = jest
      .fn()
      .mockResolvedValue([row('new', '麦当劳'), row('old', '星巴克')]);
    const onTurnStart = jest.fn().mockResolvedValue({
      longTerm: {},
      shortTerm: { stage: {}, messageWindow: [{ messageId: 'new', role: 'user', content }] },
    });
    const snapshot = await buildLoader({ getVisualFacts, onTurnStart }).load(
      {
        callerKind: CallerKind.WECOM,
        corpId: 'c',
        userId: 'u',
        sessionId: 'chat',
        messages: [],
      } as never,
      baseInput(),
    );
    expect(snapshot.visualFacts?.find((entry) => entry.messageId === 'new')?.sheet.fields).toEqual([
      expect.objectContaining({ key: 'brand', value: '麦当劳' }),
    ]);
  });

  it.each(['new', 'missing'])('本轮视觉提示只使用所指的图片 ID %s', async (messageId) => {
    const content = '[图片消息] 招聘海报';
    const rows = [
      ['new', '麦当劳'],
      ['old', '星巴克'],
    ].map(([id, brand]) => ({
      messageId: id,
      content,
      visualFacts: {
        kind: 'job_posting',
        rawDescription: content,
        fields: [{ key: 'brand', value: brand }],
      },
    }));
    let finish!: (result: typeof rows) => void;
    const onTurnStart = jest.fn().mockResolvedValue(buildMemory());
    const pending = buildLoader({
      onTurnStart,
      getVisualFacts: jest.fn(
        () =>
          new Promise<typeof rows>((resolve) => {
            finish = resolve;
          }),
      ),
      fetchBrandList: jest.fn().mockResolvedValue([
        { name: '星巴克', aliases: [] },
        { name: '麦当劳', aliases: [] },
      ]),
    }).load(
      {
        callerKind: CallerKind.WECOM,
        corpId: 'c',
        userId: 'u',
        sessionId: 's',
        messages: [],
        imageMessageIds: [messageId],
      } as never,
      { ...baseInput(), currentTurnTexts: ['我25岁', content] },
    );
    await new Promise((resolve) => setImmediate(resolve));
    try {
      expect(onTurnStart).not.toHaveBeenCalled();
    } finally {
      finish(rows);
      await pending;
    }
    const reasoning = onTurnStart.mock.calls[0][4].turnHints.reasoning;
    if (messageId === 'new') expect(reasoning).toContain('麦当劳');
    else expect(reasoning).not.toContain('麦当劳');
    expect(reasoning).not.toContain('星巴克');
  });

  it('同轮同正文的两张海报各按自己的品牌槽提取，旧海报不进入本轮提示', async () => {
    const content = '[图片消息] 海报';
    const brands = ['麦当劳', '星巴克', '肯德基'];
    const rows = brands.map((brand, index) => ({
      messageId: String(index),
      content,
      visualFacts: {
        kind: 'job_posting',
        rawDescription: '海报',
        fields: [{ key: 'brand', value: brand }],
      },
    }));
    const onTurnStart = jest.fn().mockResolvedValue(buildMemory());
    await buildLoader({
      onTurnStart,
      getVisualFacts: jest.fn().mockResolvedValue(rows),
      fetchBrandList: jest.fn().mockResolvedValue(brands.map((name) => ({ name, aliases: [] }))),
    }).load(
      {
        callerKind: CallerKind.WECOM,
        corpId: 'c',
        userId: 'u',
        sessionId: 's',
        messages: [],
        imageMessageIds: ['1', '0'],
      } as never,
      { ...baseInput(), currentTurnTexts: ['我25岁', content, content] },
    );
    const reasoning = onTurnStart.mock.calls[0][4].turnHints.reasoning;
    expect(reasoning).toContain('星巴克');
    expect(reasoning).toContain('麦当劳');
    expect(reasoning).not.toContain('肯德基');
  });

  it('keeps memory and visual IO in flight together on a text-only turn', async () => {
    let finishVisual: (value: []) => void;
    const visual = new Promise<[]>((resolve) => {
      finishVisual = resolve;
    });
    let finishMemory: (value: ReturnType<typeof buildMemory>) => void;
    const memory = new Promise<ReturnType<typeof buildMemory>>((resolve) => {
      finishMemory = resolve;
    });
    const getVisualFacts = jest.fn(() => visual);
    const onTurnStart = jest.fn(() => memory);
    const load = buildLoader({ getVisualFacts, onTurnStart }).load(
      {
        callerKind: CallerKind.WECOM,
        corpId: 'c',
        userId: 'u',
        sessionId: 'chat',
        messages: [],
      } as never,
      baseInput(),
    );
    await new Promise((resolve) => setImmediate(resolve));
    try {
      expect(getVisualFacts).toHaveBeenCalledTimes(1);
      expect(onTurnStart).toHaveBeenCalledTimes(1);
    } finally {
      finishVisual!([]);
      finishMemory!(buildMemory());
      await load;
    }
  });

  it('shares the loaded brand catalog and keeps catalog failures distinct from an empty mention set', async () => {
    const fetchBrandList = jest.fn().mockRejectedValue(new Error('brand catalog down'));
    const service = buildLoader({ fetchBrandList });
    const snapshot = await service.load(
      {
        callerKind: CallerKind.WECOM,
        corpId: 'corp',
        userId: 'user',
        sessionId: 'session',
        messages: [],
      } as never,
      baseInput(),
    );
    expect(snapshot.brandCatalog).toBeNull();
    expect(snapshot.warnings).toContainEqual(expect.objectContaining({ source: 'brand_catalog' }));
    expect(snapshot.sourceObservations).toContainEqual(
      expect.objectContaining({ source: 'brand_catalog', status: 'degraded' }),
    );
    expect(fetchBrandList).toHaveBeenCalledTimes(1);
  });

  it('builds a typed, high-confidence city inventory view for the rendering section', () => {
    const memory = {
      shortTerm: {
        sessionState: {
          facts: sessionFactsOf({
            preferences: {
              city: { value: '上海', confidence: 'high', evidence: 'explicit_city' },
            },
          }),
        },
      },
    } as never;
    const view = buildGroupInventoryView(
      memory,
      [
        {
          imRoomId: 'r1',
          groupName: '上海餐饮群',
          city: '上海市',
          industry: '餐饮',
          memberCount: 100,
        },
        {
          imRoomId: 'r2',
          groupName: '上海餐饮群2',
          city: '上海',
          industry: '餐饮',
          memberCount: 250,
        },
      ] as never,
      200,
    );

    expect(view).toEqual({
      city: '上海',
      industries: [{ industry: '餐饮', groupCount: 2, availableCount: 1 }],
    });
    expect(buildGroupInventoryView(memory, [], 200, '柳州')).toEqual({
      city: '柳州',
      industries: [],
    });
    expect(
      new GroupInventorySection().build({ groupInventory: view } as never)[0]?.content,
    ).toContain('可用 1/2');
  });

  it('does not turn a failed group source into a false empty-inventory claim', () => {
    const memory = {
      shortTerm: {
        sessionState: {
          facts: sessionFactsOf({
            preferences: {
              city: { value: '上海', confidence: 'high', evidence: 'explicit_city' },
            },
          }),
        },
      },
    } as never;
    expect(buildGroupInventoryView(memory, undefined, 200)).toBeUndefined();
  });

  it('uses a high-confidence city first supplied in the current turn for group inventory', () => {
    const memory = {
      shortTerm: {},
      turnHints: testTurnHints(testTurnHint('preferences.city', '柳州', 'explicit_city')),
    } as never;
    expect(buildGroupInventoryView(memory, [], 200)).toEqual({ city: '柳州', industries: [] });
  });

  it('loads one shared source snapshot and derives its dependent views from it', async () => {
    const memory = buildMemory();
    const groups = [
      {
        imRoomId: 'room-1',
        groupName: '上海餐饮群',
        city: '上海',
        industry: '餐饮',
        memberCount: 100,
      },
      { imRoomId: '', groupName: '无房间 ID', city: '上海市', industry: '餐饮', memberCount: 1 },
      { imRoomId: 'room-2', groupName: '已满群', city: '北京', industry: '餐饮', memberCount: 200 },
      { imRoomId: '', groupName: '待建群', city: '天津', industry: '餐饮' },
      { imRoomId: 'room-3', groupName: '杭州餐饮群', city: '杭州市', industry: '餐饮' },
      { imRoomId: 'room-4', groupName: '杭州零售群', city: '杭州', industry: '零售' },
    ];
    const booking = {
      load: jest.fn().mockResolvedValue({ state: 'none' }),
    };
    const memoryService = { onTurnStart: jest.fn().mockResolvedValue(memory) };
    const sponge = { fetchBrandList: jest.fn().mockResolvedValue([]) };
    const groupResolver = { resolveGroups: jest.fn().mockResolvedValue(groups) };
    const groupMembership = {
      lookupUserRooms: jest.fn().mockResolvedValue({ rooms: ['room-1'], verified: true }),
    };
    const accountIdentity = {
      resolveAgentAccountIdentity: jest.fn().mockResolvedValue({ nickname: '小蛋', gender: '女' }),
    };
    const brand = {
      deriveTurnBrandContext: jest.fn().mockResolvedValue({
        state: { currentBrand: null, excludedBrands: [] },
        persisted: false,
        nicknameBrands: [],
      }),
    };
    const enrichment = { enrich: jest.fn().mockImplementation(async (snapshot) => snapshot) };
    const chatSession = { getVisualFacts: jest.fn().mockResolvedValue([]) };
    const strategyRecord = { stage_goals: { stages: [] }, red_lines: { thresholds: [] } };
    const strategy = { getActiveConfig: jest.fn().mockResolvedValue(strategyRecord) };
    const config = { get: jest.fn().mockReturnValue('200') };
    const tracer = { emit: jest.fn() };
    const service = new TurnDataLoaderService(
      booking as never,
      memoryService as never,
      sponge as never,
      groupResolver as never,
      groupMembership as never,
      accountIdentity as never,
      brand as never,
      enrichment as never,
      chatSession as never,
      strategy as never,
      config as never,
      undefined,
      tracer as never,
    );

    const snapshot = await service.load(
      {
        callerKind: CallerKind.WECOM,
        corpId: 'corp-1',
        userId: 'user-1',
        sessionId: 'session-1',
        messages: [{ role: 'user', content: '上海有餐饮工作吗' }],
        imContactId: 'contact-1',
        botImId: 'bot-1',
        contactName: '候选人',
        strategySource: 'testing',
      },
      {
        truncatedMessages: [{ role: 'user', content: '上海有餐饮工作吗' }],
        currentUserMessage: '上海有餐饮工作吗',
        currentTurnTexts: ['上海有餐饮工作吗'],
        laborFormIntent: { kind: 'unknown' } as never,
      },
    );

    expect(memoryService.onTurnStart).toHaveBeenCalledWith(
      'corp-1',
      'user-1',
      'session-1',
      '上海有餐饮工作吗',
      expect.objectContaining({ includeShortTerm: true }),
    );
    expect(groupResolver.resolveGroups).toHaveBeenCalledTimes(1);
    expect(groupResolver.resolveGroups).toHaveBeenCalledWith('兼职群', { requireComplete: true });
    expect(groupMembership.lookupUserRooms).toHaveBeenCalledWith('contact-1', expect.anything());
    expect(strategy.getActiveConfig).toHaveBeenCalledWith('testing');
    expect(booking.load).toHaveBeenCalledWith(
      memory,
      expect.objectContaining({ sessionId: 'session-1' }),
      '上海有餐饮工作吗',
    );
    expect(snapshot).toEqual(
      expect.objectContaining({
        memory,
        booking: { state: 'none' },
        realtimeGroups: [{ groupName: '上海餐饮群', city: '上海' }],
        availableGroupCities: new Set(['上海', '杭州']),
        groupInventory: {
          city: '上海',
          industries: [{ industry: '餐饮', groupCount: 2, availableCount: 1 }],
        },
        accountIdentity: { nickname: '小蛋', gender: '女' },
        strategyConfig: strategyRecord,
        warnings: [],
      }),
    );
    expect(snapshot.sourceObservations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'memory', status: 'success' }),
        expect.objectContaining({ source: 'strategy', status: 'success' }),
        expect.objectContaining({ source: 'groups', status: 'success' }),
      ]),
    );
    expect(
      snapshot.sourceObservations.every(
        (source) => source.durationMs >= 0 && Boolean(source.observedAt),
      ),
    ).toBe(true);
    expect(tracer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'turn_data_sources',
        status: 'success',
        sources: snapshot.sourceObservations,
      }),
    );
  });

  it('keeps optional source failures explicit without rejecting the turn', async () => {
    const memory = buildMemory();
    const booking = {
      load: jest.fn().mockResolvedValue({ state: 'none' }),
    };
    const tracer = { emit: jest.fn() };
    const service = new TurnDataLoaderService(
      booking as never,
      { onTurnStart: jest.fn().mockResolvedValue(memory) } as never,
      { fetchBrandList: jest.fn().mockResolvedValue([]) } as never,
      { resolveGroups: jest.fn().mockRejectedValue(new Error('group source down')) } as never,
      { lookupUserRooms: jest.fn() } as never,
      {
        resolveAgentAccountIdentity: jest.fn().mockRejectedValue(new Error('identity down')),
      } as never,
      {
        deriveTurnBrandContext: jest.fn().mockRejectedValue(new Error('brand down')),
      } as never,
      { enrich: jest.fn().mockImplementation(async (snapshot) => snapshot) } as never,
      { getVisualFacts: jest.fn().mockRejectedValue(new Error('visual source down')) } as never,
      {
        getActiveConfig: jest
          .fn()
          .mockResolvedValue({ stage_goals: { stages: [] }, red_lines: { thresholds: [] } }),
      } as never,
      { get: jest.fn().mockReturnValue('200') } as never,
      undefined,
      tracer as never,
    );

    const snapshot = await service.load(
      {
        callerKind: CallerKind.WECOM,
        corpId: 'corp-1',
        userId: 'user-1',
        sessionId: 'session-1',
        messages: [{ role: 'user', content: '你好' }],
      },
      {
        truncatedMessages: [{ role: 'user', content: '你好' }],
        currentUserMessage: '你好',
        currentTurnTexts: ['你好'],
        laborFormIntent: { kind: 'unknown' } as never,
      },
    );

    expect(snapshot.groupInventory).toBeUndefined();
    expect(snapshot.availableGroupCities).toBeUndefined();
    expect(snapshot.accountIdentity).toEqual({ nickname: null, gender: null });
    expect(snapshot.turnBrandContext).toEqual({
      state: { currentBrand: null, excludedBrands: [] },
      persisted: false,
      nicknameBrands: [],
    });
    expect(snapshot.visualFacts).toBeUndefined();
    expect(snapshot.warnings.map((warning) => warning.source).sort()).toEqual([
      'account_identity',
      'brand',
      'groups',
      'visual_facts',
    ]);
    expect(snapshot.sourceObservations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'groups', status: 'degraded' }),
        expect.objectContaining({ source: 'account_identity', status: 'degraded' }),
        expect.objectContaining({ source: 'brand', status: 'degraded' }),
        expect.objectContaining({ source: 'visual_facts', status: 'degraded' }),
        // 上游群资源失败 ⇒ 成员核验根本没跑过，不能落成「已核验：不在任何群」。
        expect.objectContaining({ source: 'group_membership', status: 'degraded' }),
      ]),
    );
  });

  it('marks the memory source degraded when the short-term window failed to load', async () => {
    const memory = {
      ...(buildMemory() as Record<string, unknown>),
      _warnings: ['shortTerm: redis timeout'],
    };
    const tracer = { emit: jest.fn() };
    const service = new TurnDataLoaderService(
      {
        load: jest.fn().mockResolvedValue({ state: 'none' }),
      } as never,
      { onTurnStart: jest.fn().mockResolvedValue(memory) } as never,
      { fetchBrandList: jest.fn().mockResolvedValue([]) } as never,
      { resolveGroups: jest.fn().mockResolvedValue([]) } as never,
      { lookupUserRooms: jest.fn().mockResolvedValue({ rooms: [], verified: true }) } as never,
      {
        resolveAgentAccountIdentity: jest.fn().mockResolvedValue({ nickname: null, gender: null }),
      } as never,
      {
        deriveTurnBrandContext: jest.fn().mockResolvedValue({
          state: { currentBrand: null, excludedBrands: [] },
          persisted: false,
          nicknameBrands: [],
        }),
      } as never,
      { enrich: jest.fn().mockImplementation(async (snapshot) => snapshot) } as never,
      { getVisualFacts: jest.fn().mockResolvedValue([]) } as never,
      {
        getActiveConfig: jest
          .fn()
          .mockResolvedValue({ stage_goals: { stages: [] }, red_lines: { thresholds: [] } }),
      } as never,
      { get: jest.fn().mockReturnValue('200') } as never,
      undefined,
      tracer as never,
    );

    const snapshot = await service.load(
      {
        callerKind: CallerKind.WECOM,
        corpId: 'corp-1',
        userId: 'user-1',
        sessionId: 'session-1',
        messages: [{ role: 'user', content: '你好' }],
      } as never,
      {
        truncatedMessages: [{ role: 'user', content: '你好' }],
        currentUserMessage: '你好',
        currentTurnTexts: ['你好'],
        laborFormIntent: { kind: 'ignore' } as never,
      },
    );

    // 记忆域的失败既不抛错也不记 warning，只挂 `_warnings`；不显式认领就会被当成 success，
    // 「Agent 零历史作答」这类事故在档案里将完全看不出来。
    expect(snapshot.sourceObservations).toEqual(
      expect.arrayContaining([expect.objectContaining({ source: 'memory', status: 'degraded' })]),
    );
  });

  it('waits for in-flight sources before emitting the failure event', async () => {
    const tracer = { emit: jest.fn() };
    let resolveSlowMemory: (value: unknown) => void = () => {};
    const slowMemory = new Promise((resolve) => {
      resolveSlowMemory = resolve;
    });
    const service = new TurnDataLoaderService(
      {
        load: jest.fn().mockResolvedValue({ state: 'none' }),
      } as never,
      { onTurnStart: jest.fn().mockReturnValue(slowMemory) } as never,
      { fetchBrandList: jest.fn().mockResolvedValue([]) } as never,
      { resolveGroups: jest.fn().mockResolvedValue([]) } as never,
      { lookupUserRooms: jest.fn().mockResolvedValue({ rooms: [], verified: true }) } as never,
      {
        resolveAgentAccountIdentity: jest.fn().mockResolvedValue({ nickname: null, gender: null }),
      } as never,
      {
        deriveTurnBrandContext: jest.fn().mockResolvedValue({
          state: { currentBrand: null, excludedBrands: [] },
          persisted: false,
          nicknameBrands: [],
        }),
      } as never,
      { enrich: jest.fn().mockImplementation(async (snapshot) => snapshot) } as never,
      { getVisualFacts: jest.fn().mockResolvedValue([]) } as never,
      // 策略先崩，memory 还挂着——档案必须两个源都有，否则排障会把慢源读成「没参与本轮」。
      { getActiveConfig: jest.fn().mockRejectedValue(new Error('strategy down')) } as never,
      { get: jest.fn().mockReturnValue('200') } as never,
      undefined,
      tracer as never,
    );

    const load = service.load(
      {
        callerKind: CallerKind.WECOM,
        corpId: 'corp-1',
        userId: 'user-1',
        sessionId: 'session-1',
        messages: [{ role: 'user', content: '你好' }],
      } as never,
      {
        truncatedMessages: [{ role: 'user', content: '你好' }],
        currentUserMessage: '你好',
        currentTurnTexts: ['你好'],
        laborFormIntent: { kind: 'ignore' } as never,
      },
    );
    const assertion = expect(load).rejects.toThrow('strategy down');
    resolveSlowMemory(buildMemory());
    await assertion;

    const failureEvent = tracer.emit.mock.calls
      .map(([event]) => event)
      .find((event) => event.type === 'turn_data_sources' && event.status === 'failure');
    expect(failureEvent.sources.map((source: { source: string }) => source.source)).toEqual(
      expect.arrayContaining(['memory', 'strategy']),
    );
  });

  it('forwards the replay cutoff and enrichment identity to memory.onTurnStart', async () => {
    const onTurnStart = jest.fn().mockResolvedValue(buildMemory());
    const enrich = jest.fn().mockImplementation(async (snapshot) => snapshot);
    const service = buildLoader({ onTurnStart, enrich });

    await service.load(
      {
        callerKind: CallerKind.WECOM,
        corpId: 'corp-1',
        userId: 'user-1',
        sessionId: 'session-1',
        token: 'token-1',
        botImId: 'bot-im-1',
        shortTermEndTimeInclusive: 1710900000000,
        messages: [{ role: 'user', content: '你好' }],
      } as never,
      baseInput(),
    );

    // 回放定局依赖这个上界：漏传会让本轮之后到达的消息漏进被重放的那一回合。
    expect(onTurnStart).toHaveBeenCalledWith(
      'corp-1',
      'user-1',
      'session-1',
      '你好',
      expect.objectContaining({ shortTermEndTimeInclusive: 1710900000000 }),
    );
    expect(enrich).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ token: 'token-1', imBotId: 'bot-im-1' }),
    );
  });

  it('skips snapshot enrichment when no token is available', async () => {
    const enrich = jest.fn();
    const service = buildLoader({ enrich });

    await service.load(
      {
        callerKind: CallerKind.WECOM,
        corpId: 'corp-1',
        userId: 'user-1',
        sessionId: 'session-1',
        messages: [{ role: 'user', content: '你好' }],
      } as never,
      baseInput(),
    );

    // 无 token 时补全接口必然失败，跑一次只是白付一次外部调用。
    expect(enrich).not.toHaveBeenCalled();
  });
});

function buildMemory() {
  return {
    shortTerm: {
      messageWindow: [],
      sessionState: {
        facts: sessionFactsOf({
          preferences: {
            city: { value: '上海', confidence: 'high', evidence: 'explicit_city' },
          },
        }),
      },
      stage: { currentStage: 'job_consultation' },
    },
    longTerm: { semantic: { profile: null } },
    turnHints: null,
  } as never;
}

function baseInput() {
  return {
    truncatedMessages: [{ role: 'user' as const, content: '你好' }],
    currentUserMessage: '你好',
    currentTurnTexts: ['你好'],
    laborFormIntent: { kind: 'ignore' } as never,
  };
}

/** 最小 loader；只覆盖被测那一两个协作者，其余给无害缺省。 */
function buildLoader(
  overrides: {
    getVisualFacts?: jest.Mock;
    onTurnStart?: jest.Mock;
    enrich?: jest.Mock;
    fetchBrandList?: jest.Mock;
  } = {},
) {
  return new TurnDataLoaderService(
    {
      load: jest.fn().mockResolvedValue({ state: 'none' }),
    } as never,
    { onTurnStart: overrides.onTurnStart ?? jest.fn().mockResolvedValue(buildMemory()) } as never,
    { fetchBrandList: overrides.fetchBrandList ?? jest.fn().mockResolvedValue([]) } as never,
    { resolveGroups: jest.fn().mockResolvedValue([]) } as never,
    { lookupUserRooms: jest.fn().mockResolvedValue({ rooms: [], verified: true }) } as never,
    {
      resolveAgentAccountIdentity: jest.fn().mockResolvedValue({ nickname: null, gender: null }),
    } as never,
    {
      deriveTurnBrandContext: jest.fn().mockResolvedValue({
        state: { currentBrand: null, excludedBrands: [] },
        persisted: false,
        nicknameBrands: [],
      }),
    } as never,
    {
      enrich: overrides.enrich ?? jest.fn().mockImplementation(async (snapshot) => snapshot),
    } as never,
    { getVisualFacts: overrides.getVisualFacts ?? jest.fn().mockResolvedValue([]) } as never,
    {
      getActiveConfig: jest
        .fn()
        .mockResolvedValue({ stage_goals: { stages: [] }, red_lines: { thresholds: [] } }),
    } as never,
    { get: jest.fn().mockReturnValue('200') } as never,
    undefined,
    { emit: jest.fn() } as never,
  );
}
