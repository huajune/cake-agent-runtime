import { MemoryLifecycleService } from '@memory/lifecycle.service';
import { produceTurnHints } from '@resolution/turn-hints/producers/rule-track';
import { getTurnHint } from '@resolution/turn-hints/reducer';
import { FALLBACK_EXTRACTION } from '@memory/short-term/short-term.types';

describe('MemoryLifecycleService', () => {
  const mockShortTerm = {
    readMessages: jest.fn(),
  };

  const mockSessionService = {
    getSessionState: jest.fn(),
    saveLastCandidatePool: jest.fn().mockResolvedValue(undefined),
    saveLastJobListQuery: jest.fn().mockResolvedValue(undefined),
    projectAssistantTurn: jest.fn().mockResolvedValue(undefined),
    saveAttestedFocusJob: jest.fn().mockResolvedValue(undefined),
    extractAndSave: jest.fn().mockResolvedValue({ llmDegraded: false, brandIntents: [] }),
    saveToolAttestedCity: jest.fn().mockResolvedValue('written'),
  };

  const mockBrandState = {
    applyTurnResolutions: jest.fn().mockResolvedValue({ changed: false, initialized: false }),
  };

  const mockConsolidationScheduler = {
    idleGapMs: 7 * 86400000,
    schedule: jest.fn().mockResolvedValue('memory-consolidation:sess-1'),
  };

  const mockWorkbench = {
    getStage: jest.fn(),
  };

  const mockLongTerm = {
    getProfile: jest.fn(),
    getPreferences: jest.fn().mockResolvedValue(null),
    getSessionSummaries: jest.fn().mockResolvedValue(null),
  };

  const mockSponge = {
    fetchBrandList: jest.fn().mockResolvedValue([
      { name: '来伊份', aliases: ['来一份', '来1份'] },
      { name: '肯德基', aliases: ['KFC'] },
    ]),
  };

  const mockMessageProcessing = {
    updatePostProcessingStatus: jest.fn().mockResolvedValue(true),
  };

  let service: MemoryLifecycleService;

  const prepTurnHints = async (text: string) =>
    produceTurnHints([text], await mockSponge.fetchBrandList());

  beforeEach(() => {
    jest.clearAllMocks();
    mockConsolidationScheduler.schedule.mockResolvedValue('memory-consolidation:sess-1');
    mockLongTerm.getProfile.mockResolvedValue(null);
    mockLongTerm.getPreferences.mockResolvedValue(null);
    mockSessionService.getSessionState.mockResolvedValue({
      facts: null,
      lastCandidatePool: null,
      presentedJobs: null,
      currentFocusJob: null,
    });
    mockMessageProcessing.updatePostProcessingStatus.mockResolvedValue(true);

    mockSessionService.extractAndSave.mockResolvedValue({ llmDegraded: false, brandIntents: [] });
    mockBrandState.applyTurnResolutions.mockResolvedValue({ changed: false, initialized: false });

    service = new MemoryLifecycleService(
      mockShortTerm as never,
      mockWorkbench as never,
      mockLongTerm as never,
      mockConsolidationScheduler as never,
      mockSessionService as never,
      mockSponge as never,
      mockMessageProcessing as never,
      mockBrandState as never,
    );
  });

  it('回访首轮与连续轮均按需读取历史，不预取摘要', async () => {
    await service.onTurnStart('corp', 'u', 's', '你好', {
      botUserId: 'bot',
      includeShortTerm: false,
    });
    mockSessionService.getSessionState.mockResolvedValueOnce({
      lastProcessedCandidateMessageAt: new Date().toISOString(),
    });
    await service.onTurnStart('corp', 'u', 's', '好的', {
      botUserId: 'bot',
      includeShortTerm: false,
    });
    expect(mockLongTerm.getSessionSummaries).not.toHaveBeenCalled();
  });

  it('should load full runtime memory on turn start', async () => {
    mockShortTerm.readMessages.mockResolvedValue([{ role: 'user', content: 'hello' }]);
    mockSessionService.getSessionState.mockResolvedValue({
      facts: { interview_info: { name: '张三' }, preferences: {}, reasoning: '' },
      lastCandidatePool: null,
      presentedJobs: null,
      currentFocusJob: null,
    });
    mockWorkbench.getStage.mockResolvedValue({
      currentStage: 'job_consultation',
      fromStage: 'trust_building',
      advancedAt: null,
      reason: null,
    });
    mockLongTerm.getProfile.mockResolvedValue({
      name: {
        value: '张三',
        confidence: 'high',
        source: 'system',
        evidence: '测试写入',
        updatedAt: '2026-05-22T10:00:00.000Z',
      },
      phone: {
        value: '138',
        confidence: 'high',
        source: 'system',
        evidence: '测试写入',
        updatedAt: '2026-05-22T10:00:00.000Z',
      },
    });

    const ctx = await service.onTurnStart('corp-1', 'user-1', 'sess-1', undefined, {
      botUserId: 'bot-user-1',
    });

    expect(mockShortTerm.readMessages).toHaveBeenCalledWith('sess-1', {
      endTimeInclusive: undefined,
      currentUserMessage: undefined,
    });
    expect(mockSessionService.getSessionState).toHaveBeenCalledWith('corp-1', 'user-1', 'sess-1');
    expect(mockWorkbench.getStage).toHaveBeenCalledWith('corp-1', 'user-1', 'sess-1');
    expect(mockLongTerm.getProfile).toHaveBeenCalledWith('corp-1', 'user-1', 'bot-user-1');
    expect(ctx.shortTerm.sessionState).not.toBeNull();
    expect(ctx.turnHints).toBeNull();
    expect(ctx.shortTerm.messageWindow).toEqual([{ role: 'user', content: 'hello' }]);
  });

  it('should retain a session state that only contains the last job-list query', async () => {
    mockShortTerm.readMessages.mockResolvedValue([{ role: 'user', content: '再看看' }]);
    mockSessionService.getSessionState.mockResolvedValue({
      facts: null,
      lastCandidatePool: null,
      presentedJobs: null,
      currentFocusJob: null,
      lastJobListQuery: {
        signature: '{"city":["上海"]}',
        turnId: 'turn-1',
        updatedAtMs: 1,
      },
    });
    mockWorkbench.getStage.mockResolvedValue(null);
    mockLongTerm.getProfile.mockResolvedValue(null);

    const ctx = await service.onTurnStart('corp-1', 'user-1', 'sess-1');

    expect(ctx.shortTerm.sessionState?.lastJobListQuery).toEqual(
      expect.objectContaining({ turnId: 'turn-1' }),
    );
  });

  it('长期记忆按稳定 botUserId 直接查询关系行，不再做跨会话来源研判', async () => {
    mockShortTerm.readMessages.mockResolvedValue([{ role: 'user', content: 'hi' }]);
    mockWorkbench.getStage.mockResolvedValue({ currentStage: null });
    mockLongTerm.getProfile.mockResolvedValue({
      name: {
        value: '兮兮',
        confidence: 'high',
        source: 'system',
        evidence: 'booking',
        updatedAt: '2026-08-20T10:00:00.000Z',
      },
    });

    const ctx = await service.onTurnStart('corp-1', 'user-1', 'session-B', '继续', {
      botUserId: 'wecom-user-B',
    });

    expect(mockLongTerm.getProfile).toHaveBeenCalledWith('corp-1', 'user-1', 'wecom-user-B');
    expect(mockLongTerm.getPreferences).toHaveBeenCalledWith('corp-1', 'user-1', 'wecom-user-B');
    expect(mockLongTerm.getSessionSummaries).not.toHaveBeenCalled();
    expect(ctx.longTerm.semantic.profile?.name).toEqual(expect.objectContaining({ value: '兮兮' }));
  });

  it('缺少稳定 botUserId 时长期召回 fail-closed', async () => {
    mockShortTerm.readMessages.mockResolvedValue([{ role: 'user', content: 'hi' }]);
    mockWorkbench.getStage.mockResolvedValue({ currentStage: null });

    const ctx = await service.onTurnStart('corp-1', 'user-1', 'session-B');

    expect(mockLongTerm.getProfile).not.toHaveBeenCalled();
    expect(mockLongTerm.getPreferences).not.toHaveBeenCalled();
    expect(ctx.longTerm.semantic).toEqual({ profile: null, jobIntent: null });
  });

  it('should forward short-term cutoff on turn start', async () => {
    mockShortTerm.readMessages.mockResolvedValue([{ role: 'user', content: 'hello' }]);
    mockWorkbench.getStage.mockResolvedValue({
      currentStage: 'trust_building',
      fromStage: null,
      advancedAt: null,
      reason: null,
    });
    mockLongTerm.getProfile.mockResolvedValue(null);

    await service.onTurnStart('corp-1', 'user-1', 'sess-1', 'hello', {
      shortTermEndTimeInclusive: 1710900000000,
    });

    expect(mockShortTerm.readMessages).toHaveBeenCalledWith('sess-1', {
      endTimeInclusive: 1710900000000,
      currentUserMessage: 'hello',
    });
  });

  it('should propagate short-term load warnings into runtime memory context', async () => {
    mockShortTerm.readMessages.mockRejectedValueOnce(new Error('Connection timeout'));
    mockWorkbench.getStage.mockResolvedValue({
      currentStage: 'trust_building',
      fromStage: null,
      advancedAt: null,
      reason: null,
    });
    mockLongTerm.getProfile.mockResolvedValue(null);

    const ctx = await service.onTurnStart('corp-1', 'user-1', 'sess-1');

    expect(ctx._warnings).toEqual(['shortTerm: Connection timeout']);
  });

  it('keeps read failures scoped to the concurrent session that encountered them', async () => {
    mockShortTerm.readMessages
      .mockRejectedValueOnce(new Error('history unavailable'))
      .mockResolvedValueOnce([]);
    const [failed, healthy] = await Promise.all([
      service.onTurnStart('corp', 'user-a', 'chat-a', '看看岗位'),
      service.onTurnStart('corp', 'user-b', 'chat-b', '了解一下'),
    ]);
    expect(failed._warnings).toEqual(['shortTerm: history unavailable']);
    expect(failed.shortTerm.messageWindow).toEqual([{ role: 'user', content: '看看岗位' }]);
    expect(healthy._warnings).toBeUndefined();
    expect(healthy.shortTerm.messageWindow).toEqual([{ role: 'user', content: '了解一下' }]);
  });

  it('should expose high-confidence facts separately on turn start', async () => {
    // 品牌写入收口（§9.2）后，前置识别不再把品牌写进 preferences.brands
    // （品牌真相只在 brand_state），但品牌线索仍进 reasoning 供排障参考；
    // 用带其它规则信号的消息验证前置识别本身照常工作。
    mockShortTerm.readMessages.mockResolvedValue([{ role: 'user', content: '来一份，我25岁' }]);
    mockSessionService.getSessionState.mockResolvedValue({
      facts: null,
      lastCandidatePool: null,
      presentedJobs: null,
      currentFocusJob: null,
    });
    mockWorkbench.getStage.mockResolvedValue({
      currentStage: 'trust_building',
      fromStage: null,
      advancedAt: null,
      reason: null,
    });
    mockLongTerm.getProfile.mockResolvedValue(null);

    const text = '来一份，我25岁';
    const ctx = await service.onTurnStart('corp-1', 'user-1', 'sess-1', text, {
      turnHints: await prepTurnHints(text),
    });

    expect(mockSponge.fetchBrandList).toHaveBeenCalled();
    expect(ctx.shortTerm.sessionState).toBeNull();
    expect(ctx.turnHints?.claims.some((claim) => claim.field.includes('brands'))).toBe(false);
    expect(ctx.turnHints?.reasoning).toContain('来伊份');
    expect(getTurnHint(ctx.turnHints, 'interview_info.age')).toEqual(
      expect.objectContaining({ value: '25' }),
    );
  });

  it('should keep persisted session memory unchanged and return high-confidence facts separately', async () => {
    mockShortTerm.readMessages.mockResolvedValue([
      { role: 'user', content: '上海杨浦，我是男生，25岁，有健康证，想找兼职服务员，周末有空' },
    ]);
    mockSessionService.getSessionState.mockResolvedValue({
      facts: FALLBACK_EXTRACTION,
      lastCandidatePool: null,
      presentedJobs: null,
      currentFocusJob: null,
    });
    mockWorkbench.getStage.mockResolvedValue({
      currentStage: 'trust_building',
      fromStage: null,
      advancedAt: null,
      reason: null,
    });
    mockLongTerm.getProfile.mockResolvedValue(null);

    const text = '上海杨浦，我是男生，25岁，有健康证，想找兼职服务员，周末有空';
    const ctx = await service.onTurnStart('corp-1', 'user-1', 'sess-1', text, {
      turnHints: await prepTurnHints(text),
    });

    // preferences.brands 字段已删（记忆审计 S9）：品牌唯一真相是 brand_state。
    expect(ctx.shortTerm.sessionState?.facts?.preferences).not.toHaveProperty('brands');
    expect(ctx.shortTerm.sessionState?.facts?.preferences.city).toBeNull();
    expect(getTurnHint(ctx.turnHints, 'preferences.city')).toEqual(
      expect.objectContaining({
        value: '上海',
        confidence: 'high',
        producer: 'rule',
        evidence: expect.objectContaining({ code: 'municipality_compact' }),
      }),
    );
    expect(getTurnHint(ctx.turnHints, 'preferences.district')?.value).toEqual(['杨浦']);
    expect(getTurnHint(ctx.turnHints, 'interview_info.gender')).toEqual(
      expect.objectContaining({ value: '男' }),
    );
    expect(getTurnHint(ctx.turnHints, 'interview_info.age')).toEqual(
      expect.objectContaining({
        value: '25',
        confidence: 'high',
        producer: 'rule',
        evidence: expect.objectContaining({ label: '年龄识别：25' }),
      }),
    );
  });

  it('should normalize compact structured age into standard high-confidence facts', async () => {
    mockShortTerm.readMessages.mockResolvedValue([
      { role: 'user', content: '姓名：张琰\n电话：19986247174\n年龄24\n明天吧\n有' },
    ]);
    mockWorkbench.getStage.mockResolvedValue({
      currentStage: 'interview_scheduling',
      fromStage: 'trust_building',
      advancedAt: null,
      reason: null,
    });
    mockLongTerm.getProfile.mockResolvedValue(null);

    const text = '姓名：张琰\n电话：19986247174\n年龄24\n明天吧\n有';
    const ctx = await service.onTurnStart('corp-1', 'user-1', 'sess-1', text, {
      turnHints: await prepTurnHints(text),
    });

    expect(getTurnHint(ctx.turnHints, 'interview_info.name')?.value).toBe('张琰');
    expect(getTurnHint(ctx.turnHints, 'interview_info.phone')?.value).toBe('19986247174');
    expect(getTurnHint(ctx.turnHints, 'interview_info.age')?.value).toBe('24');
  });

  it('should fallback to current user message when short-term window is empty', async () => {
    mockShortTerm.readMessages.mockResolvedValue([]);
    mockWorkbench.getStage.mockResolvedValue({
      currentStage: 'trust_building',
      fromStage: null,
      advancedAt: null,
      reason: null,
    });
    mockLongTerm.getProfile.mockResolvedValue(null);

    const ctx = await service.onTurnStart('corp-1', 'user-1', 'sess-1', '救急消息');

    expect(ctx.shortTerm.messageWindow).toEqual([{ role: 'user', content: '救急消息' }]);
  });

  it('should not apply fallback when short-term window is non-empty', async () => {
    mockShortTerm.readMessages.mockResolvedValue([{ role: 'user', content: '历史消息' }]);
    mockWorkbench.getStage.mockResolvedValue({
      currentStage: 'trust_building',
      fromStage: null,
      advancedAt: null,
      reason: null,
    });
    mockLongTerm.getProfile.mockResolvedValue(null);

    const ctx = await service.onTurnStart('corp-1', 'user-1', 'sess-1', '救急消息');

    expect(ctx.shortTerm.messageWindow).toEqual([{ role: 'user', content: '历史消息' }]);
  });

  it('should not fallback to short-term history when current turn messages are absent', async () => {
    mockShortTerm.readMessages.mockResolvedValue([{ role: 'user', content: '来一份' }]);
    mockWorkbench.getStage.mockResolvedValue({
      currentStage: 'trust_building',
      fromStage: null,
      advancedAt: null,
      reason: null,
    });
    mockLongTerm.getProfile.mockResolvedValue(null);

    const ctx = await service.onTurnStart('corp-1', 'user-1', 'sess-1');

    expect(mockSponge.fetchBrandList).not.toHaveBeenCalled();
    expect(ctx.turnHints).toBeNull();
  });

  it('should schedule consolidation, project jobs, and trigger extraction on turn end', async () => {
    mockSessionService.getSessionState.mockResolvedValue({
      facts: null,
      lastCandidatePool: null,
      presentedJobs: null,
      currentFocusJob: null,
    });

    await service.onTurnEnd(
      {
        corpId: 'corp-1',
        userId: 'user-1',
        sessionId: 'sess-1',
        botUserId: 'wecom-user-1',
        botImId: 'bot-wxid-1',
        turnHints: null,
        laborFormIntent: { kind: 'ignore' },
        normalizedMessages: [
          { role: 'assistant', content: '杨浦这边有长白这家店。' },
          {
            role: 'user',
            content: [
              { type: 'text', text: '[图片 messageId=img-1]' },
              { type: 'image', image: new URL('https://example.com/test.png') },
              { type: 'text', text: '我想报名长白' },
            ],
          },
        ],
        candidatePool: [
          {
            jobId: 519709,
            brandName: '奥乐齐',
            jobName: '分拣打包',
            storeName: '长白',
            cityName: '上海',
            regionName: '杨浦',
            laborForm: '全职',
            salaryDesc: '6200-9800 元/月',
            jobCategoryName: '分拣员',
          },
        ],
        lastJobListQuery: {
          signature: '{"city":["上海"]}',
          resultCount: 0,
          areaName: '陆家嘴',
        },
      },
      '可以，我先帮你确认下长白这边的面试要求。',
    );

    expect(mockSessionService.getSessionState).toHaveBeenCalledWith('corp-1', 'user-1', 'sess-1');
    expect(mockConsolidationScheduler.schedule).toHaveBeenCalledWith(
      expect.objectContaining({
        corpId: 'corp-1',
        userId: 'user-1',
        sessionId: 'sess-1',
        botUserId: 'wecom-user-1',
        botImId: 'bot-wxid-1',
        activityAt: expect.any(Number),
      }),
    );
    expect(mockSessionService.saveLastCandidatePool).toHaveBeenCalledWith(
      'corp-1',
      'user-1',
      'sess-1',
      [
        {
          jobId: 519709,
          brandName: '奥乐齐',
          jobName: '分拣打包',
          storeName: '长白',
          cityName: '上海',
          regionName: '杨浦',
          laborForm: '全职',
          salaryDesc: '6200-9800 元/月',
          jobCategoryName: '分拣员',
        },
      ],
    );
    expect(mockSessionService.saveLastJobListQuery).toHaveBeenCalledWith(
      'corp-1',
      'user-1',
      'sess-1',
      expect.objectContaining({
        signature: '{"city":["上海"]}',
        resultCount: 0,
        areaName: '陆家嘴',
        turnId: null,
        updatedAtMs: expect.any(Number),
      }),
    );
    expect(mockSessionService.projectAssistantTurn).toHaveBeenCalledWith({
      corpId: 'corp-1',
      userId: 'user-1',
      sessionId: 'sess-1',
      userText: '[图片 messageId=img-1] 我想报名长白',
      assistantText: '可以，我先帮你确认下长白这边的面试要求。',
    });
    expect(mockSessionService.extractAndSave).toHaveBeenCalledWith(
      'corp-1',
      'user-1',
      'sess-1',
      [
        { role: 'assistant', content: '杨浦这边有长白这家店。' },
        { role: 'user', content: '[图片 messageId=img-1] 我想报名长白' },
      ],
      null,
      { kind: 'ignore' },
      undefined,
    );
  });

  it('should persist running and final post-processing status when messageId is present', async () => {
    await service.onTurnEnd(
      {
        corpId: 'corp-1',
        userId: 'user-1',
        sessionId: 'sess-1',
        messageId: 'msg-1',
        turnHints: null,
        laborFormIntent: { kind: 'ignore' },
        normalizedMessages: [{ role: 'user', content: '我想找长白附近的兼职' }],
        candidatePool: [
          {
            jobId: 519709,
            brandName: '奥乐齐',
            jobName: '分拣打包',
            storeName: '长白',
            cityName: '上海',
            regionName: '杨浦',
            laborForm: '全职',
            salaryDesc: '6200-9800 元/月',
            jobCategoryName: '分拣员',
          },
        ],
      },
      '可以，我先帮你确认下长白这边的面试要求。',
    );

    expect(mockMessageProcessing.updatePostProcessingStatus).toHaveBeenNthCalledWith(
      1,
      'msg-1',
      expect.objectContaining({
        status: 'running',
        steps: [],
      }),
    );
    expect(mockMessageProcessing.updatePostProcessingStatus).toHaveBeenLastCalledWith(
      'msg-1',
      expect.objectContaining({
        status: 'completed',
        counts: expect.objectContaining({
          total: expect.any(Number),
          failed: 0,
        }),
        steps: expect.arrayContaining([
          expect.objectContaining({ name: 'load_previous_state', status: 'success' }),
          expect.objectContaining({ name: 'schedule_consolidation', status: 'success' }),
          expect.objectContaining({ name: 'save_candidate_pool', status: 'success' }),
          expect.objectContaining({ name: 'project_assistant_turn', status: 'success' }),
          expect.objectContaining({ name: 'extract_facts', status: 'success' }),
        ]),
      }),
    );
  });

  it('should aggregate failed turn-end steps into completed_with_errors status', async () => {
    mockSessionService.extractAndSave.mockRejectedValueOnce(new Error('extract failed'));

    await service.onTurnEnd(
      {
        corpId: 'corp-1',
        userId: 'user-1',
        sessionId: 'sess-1',
        messageId: 'msg-2',
        turnHints: null,
        laborFormIntent: { kind: 'ignore' },
        normalizedMessages: [{ role: 'user', content: '继续看看' }],
      },
      '好的',
    );

    expect(mockMessageProcessing.updatePostProcessingStatus).toHaveBeenLastCalledWith(
      'msg-2',
      expect.objectContaining({
        status: 'completed_with_errors',
        counts: expect.objectContaining({
          failed: 1,
        }),
        steps: expect.arrayContaining([
          expect.objectContaining({
            name: 'extract_facts',
            status: 'failure',
            success: false,
            error: 'extract failed',
          }),
        ]),
      }),
    );
  });

  it('should skip lifecycle work when there is no user message', async () => {
    await service.onTurnEnd({
      corpId: 'corp-1',
      userId: 'user-1',
      sessionId: 'sess-1',
      turnHints: null,
      laborFormIntent: { kind: 'ignore' },
      normalizedMessages: [{ role: 'assistant', content: '你好' }],
    });

    expect(mockSessionService.getSessionState).not.toHaveBeenCalled();
    expect(mockSessionService.projectAssistantTurn).not.toHaveBeenCalled();
    expect(mockSessionService.extractAndSave).not.toHaveBeenCalled();
    expect(mockBrandState.applyTurnResolutions).not.toHaveBeenCalled();
  });

  describe('save_attested_city 步骤（候选人资料证据化 A1）', () => {
    const attestation = {
      city: '沈阳市',
      district: '浑南区',
      evidence: 'geocode 唯一解析：辽宁省沈阳市浑南区奥体中心(公交站)',
      source: 'geocode_unique' as const,
    };

    it('携带 cityAttestation → 在 extract_facts 之前写入工具确权城市', async () => {
      await service.onTurnEnd(
        {
          corpId: 'corp-1',
          userId: 'user-1',
          sessionId: 'sess-1',
          turnHints: null,
          laborFormIntent: { kind: 'ignore' },
          normalizedMessages: [{ role: 'user', content: '好的' }],
          cityAttestation: attestation,
        },
        '帮你查下沈阳的群',
      );

      expect(mockSessionService.saveToolAttestedCity).toHaveBeenCalledWith(
        'corp-1',
        'user-1',
        'sess-1',
        attestation,
      );
      const attestOrder = mockSessionService.saveToolAttestedCity.mock.invocationCallOrder[0];
      const extractOrder = mockSessionService.extractAndSave.mock.invocationCallOrder[0];
      expect(attestOrder).toBeLessThan(extractOrder);
    });

    it('无 cityAttestation → 不触发写入', async () => {
      await service.onTurnEnd(
        {
          corpId: 'corp-1',
          userId: 'user-1',
          sessionId: 'sess-1',
          turnHints: null,
          laborFormIntent: { kind: 'ignore' },
          normalizedMessages: [{ role: 'user', content: '好的' }],
        },
        '收到',
      );

      expect(mockSessionService.saveToolAttestedCity).not.toHaveBeenCalled();
    });
  });

  describe('apply_brand_state 步骤（§6.3.1 时序）', () => {
    it('正常提取时仅汇总图片轨 + LLM 权威极性结果进 reducer', async () => {
      const llmIntent = {
        canonicalName: '麦当劳',
        brandId: null,
        matchedText: '麦当劳',
        sourceText: '不要麦当劳',
        source: 'user_text' as const,
        matchType: 'canonical_exact' as const,
        intentPolarity: 'negative' as const,
        confidence: 0.95,
        ambiguous: false,
      };
      mockSessionService.extractAndSave.mockResolvedValue({
        llmDegraded: false,
        brandIntents: [llmIntent],
      });
      const imageResolution = {
        canonicalName: '肯德基',
        brandId: null,
        matchedText: '肯德基',
        sourceText: '肯德基门店招聘',
        source: 'image_description' as const,
        matchType: 'canonical_exact' as const,
        intentPolarity: 'positive' as const,
        confidence: 0.95,
        ambiguous: false,
      };

      await service.onTurnEnd(
        {
          corpId: 'corp-1',
          userId: 'user-1',
          sessionId: 'sess-1',
          messageId: 'msg-3',
          contactName: '小王 肯德基',
          turnHints: null,
          laborFormIntent: { kind: 'ignore' },
          normalizedMessages: [{ role: 'user', content: '我想去KFC' }],
          imageBrandResolutions: [imageResolution],
        },
        '好的',
      );

      expect(mockBrandState.applyTurnResolutions).toHaveBeenCalledTimes(1);
      const call = mockBrandState.applyTurnResolutions.mock.calls[0][0];
      expect(call.contactName).toBe('小王 肯德基');
      expect(mockSessionService.extractAndSave.mock.calls.at(-1)?.at(-1)).toBe('小王 肯德基');
      expect(call.resolutions).toEqual([imageResolution, llmIntent]);
      // 步骤顺序：apply_brand_state 在 extract_facts 之后
      const finalStatus = mockMessageProcessing.updatePostProcessingStatus.mock.calls.at(-1)![1];
      const stepNames = finalStatus.steps.map((step: { name: string }) => step.name);
      expect(stepNames.indexOf('apply_brand_state')).toBeGreaterThan(
        stepNames.indexOf('extract_facts'),
      );
    });

    it('本轮 precheck 确权的焦点岗位在回复投影之后写入 currentFocusJob', async () => {
      const attestedFocusJob = {
        jobId: 523254,
        brandName: '奥乐齐',
        jobName: '奥乐齐-1035 银都-晚班补货-小时工',
        storeName: '1035 银都',
        cityName: '上海',
        regionName: '闵行区',
        laborForm: '兼职',
        salaryDesc: null,
        jobCategoryName: '补货',
      };

      await service.onTurnEnd(
        {
          corpId: 'corp-1',
          userId: 'user-1',
          sessionId: 'sess-1',
          messageId: 'msg-5',
          turnHints: null,
          laborFormIntent: { kind: 'ignore' },
          normalizedMessages: [{ role: 'user', content: '好吧' }],
          attestedFocusJob,
        },
        '这家店的面试时间是固定的下午2点',
      );

      expect(mockSessionService.saveAttestedFocusJob).toHaveBeenCalledWith(
        'corp-1',
        'user-1',
        'sess-1',
        attestedFocusJob,
      );
      const finalStatus = mockMessageProcessing.updatePostProcessingStatus.mock.calls.at(-1)![1];
      const stepNames = finalStatus.steps.map((step: { name: string }) => step.name);
      // 工具确权焦点覆盖文本投影，必须排在 project_assistant_turn 之后。
      expect(stepNames.indexOf('save_attested_focus_job')).toBeGreaterThan(
        stepNames.indexOf('project_assistant_turn'),
      );
      expect(finalStatus.steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'save_attested_focus_job', status: 'success' }),
        ]),
      );
    });

    it('本轮没有 precheck 确权焦点时跳过写入', async () => {
      await service.onTurnEnd(
        {
          corpId: 'corp-1',
          userId: 'user-1',
          sessionId: 'sess-1',
          messageId: 'msg-6',
          turnHints: null,
          laborFormIntent: { kind: 'ignore' },
          normalizedMessages: [{ role: 'user', content: '好吧' }],
        },
        '好的',
      );

      expect(mockSessionService.saveAttestedFocusJob).not.toHaveBeenCalled();
    });

    it('extract_facts 抛错/降级时 reducer 仍以规则轨结果照常运行并落状态', async () => {
      mockSessionService.extractAndSave.mockRejectedValueOnce(new Error('extract failed'));

      await service.onTurnEnd(
        {
          corpId: 'corp-1',
          userId: 'user-1',
          sessionId: 'sess-1',
          messageId: 'msg-4',
          turnHints: null,
          laborFormIntent: { kind: 'ignore' },
          normalizedMessages: [{ role: 'user', content: '不要肯德基' }],
        },
        '好的',
      );

      expect(mockBrandState.applyTurnResolutions).toHaveBeenCalledTimes(1);
      const call = mockBrandState.applyTurnResolutions.mock.calls[0][0];
      expect(call.resolutions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ canonicalName: '肯德基', intentPolarity: 'negative' }),
        ]),
      );
      const finalStatus = mockMessageProcessing.updatePostProcessingStatus.mock.calls.at(-1)![1];
      expect(finalStatus.steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'extract_facts', status: 'failure' }),
          expect.objectContaining({ name: 'apply_brand_state', status: 'success' }),
        ]),
      );
    });

    it.each([
      ['附近的', null],
      ['我想报来伊份', '来伊份'],
    ])('提取降级时只把混合消息中的手打「%s」作为本轮文本品牌来源', async (typed, expected) => {
      mockSessionService.extractAndSave.mockResolvedValueOnce({
        llmDegraded: true,
        brandIntents: [],
      });
      await service.onTurnEnd(
        {
          corpId: 'corp-1',
          userId: 'user-1',
          sessionId: 'sess-1',
          turnHints: null,
          laborFormIntent: { kind: 'ignore' },
          normalizedMessages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: '[图片 messageId=poster]' },
                { type: 'text', text: '[图片消息] 发布方肯德基' },
                { type: 'text', text: typed! },
              ],
            },
          ],
        },
        '好的',
      );
      const signals = mockBrandState.applyTurnResolutions.mock.calls[0][0].resolutions;
      expect(signals.map((signal: { canonicalName: string }) => signal.canonicalName)).toEqual(
        expected ? [expected] : [],
      );
    });

    it('extract_facts 返回降级标记时使用规则极性兜底', async () => {
      mockSessionService.extractAndSave.mockResolvedValueOnce({
        llmDegraded: true,
        brandIntents: [],
      });

      await service.onTurnEnd(
        {
          corpId: 'corp-1',
          userId: 'user-1',
          sessionId: 'sess-1',
          turnHints: null,
          laborFormIntent: { kind: 'ignore' },
          normalizedMessages: [{ role: 'user', content: '不要肯德基' }],
        },
        '好的',
      );

      expect(mockBrandState.applyTurnResolutions).toHaveBeenCalledWith(
        expect.objectContaining({
          resolutions: [
            expect.objectContaining({ canonicalName: '肯德基', intentPolarity: 'negative' }),
          ],
        }),
      );
    });
  });
});
