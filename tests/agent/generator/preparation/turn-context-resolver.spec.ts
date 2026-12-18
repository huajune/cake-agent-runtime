import { createTurnLedger } from '@agent/generator/preparation/turn-ledger';
import { BookingContextLoaderService } from '@agent/generator/preparation/booking-context-loader.service';
import { buildToolContext } from '@agent/generator/preparation/tool-context.builder';
import {
  resolveEffectiveActiveBookingJobIds,
  resolveEffectiveFocusJob,
} from '@tools/shared/turn-job-context';
import { buildRequestHandoffTool } from '@tools/request-handoff.tool';
import type { TurnSourceSnapshot } from '@agent/generator/preparation/turn-data-loader.service';
import type { BrandItem } from '@sponge/sponge.types';
import type { CorpusBlock } from '@shared-types/corpus.types';
import type { RecommendedJobSummary } from '@resolution/job/types';
import { bookingBrandMismatch } from '@tools/booking/booking-guards.util';
import { finalizeVisualFactSheet } from '@resolution/signal/visual';
import { cityFixture, sessionFactsOf } from '../../../helpers/session-facts.fixture';
import { readEpisodeWindow } from '../../../helpers/episode-window.fixture';
import { testTurnHint, testTurnHints } from '../../../helpers/turn-hints.fixture';
import { CallerKind } from '@/enums/agent.enum';
import { MessageType } from '@enums/message-callback.enum';
import { StorageMessageSource, StorageMessageType } from '@enums/storage-message.enum';
import {
  HUMAN_AGENT_MESSAGE_MARKER,
  projectDeliveryOrder,
  normalizeConversationWithCorpus,
} from '@agent/generator/preparation/conversation-normalizer';
import {
  resolveCriticalTurnInstructions,
  resolveHardConstraintsPromptView,
  resolveTurnContext,
} from '@agent/generator/preparation/turn-context-resolver';

const POST_INTERVIEW_GUARD = '近邻上下文显示候选人已在面试/结果追问/入职';

/** 最小可解析回合；只用来断言单个投影，其余字段保持无害缺省。 */
function buildResolverInput(paramsOverride: Record<string, unknown> = {}) {
  return {
    params: { scenario: 'candidate-consultation', ...paramsOverride } as never,
    normalizedInput: {
      truncatedMessages: [{ role: 'user', content: '你好' }],
      currentUserMessage: '你好',
      currentTurnTexts: ['你好'],
      laborFormIntent: { kind: 'ignore' as const },
    },
    sources: {
      memory: {
        shortTerm: {
          stage: { currentStage: 'trust_building' },
          sessionState: null,
          messageWindow: [],
        },
        longTerm: { semantic: { profile: null } },
        turnHints: null,
      },
      booking: { state: 'none' },
      realtimeGroups: [],
      groupInventory: undefined,
      accountIdentity: { nickname: null, gender: null },
      strategyConfig: {
        stage_goals: { stages: [{ stage: 'trust_building' }] },
        red_lines: { thresholds: [] },
      },
      visualFacts: undefined,
      turnBrandContext: {
        state: { currentBrand: null, excludedBrands: [] },
        nicknameBrands: [],
        persisted: false,
      },
      geoAnchor: undefined,
      warnings: [],
    } as never,
    normalizedMessages: [{ role: 'user' as const, content: '你好' }],

    conversationCorpusBlocks: [],
    injectionAssessment: { safe: true, detected: false },
    nowMs: Date.parse('2026-09-02T00:00:00.000Z'),
  };
}

describe('resolveTurnContext', () => {
  it('只对生成模型复原多条入站和投递顺序，不改用户引文和历史，不放行外部系统消息', () => {
    const source = [
      { role: 'user' as const, content: '找兼职' },
      { role: 'assistant' as const, content: '你好' },
      { role: 'assistant' as const, content: '你在哪里找？' },
      { role: 'user' as const, content: '还有吗' },
      { role: 'user' as const, content: '在招吗' },
    ];
    const view = projectDeliveryOrder(source, 2);
    expect(view.allowSystemInMessages).toBe(true);
    expect(view.messages.slice(0, -1)).toEqual([
      source[0],
      source[3],
      source[4],
      source[1],
      source[2],
    ]);
    expect(view.messages.at(-1)).toMatchObject({
      role: 'system',
      content: expect.stringContaining('already_answered'),
    });
    expect(source.at(-1)?.content).toBe('在招吗');
    expect(projectDeliveryOrder(source, 0)).toEqual({ messages: source });
    expect(projectDeliveryOrder(source, 3)).toEqual({ messages: source });
    expect(
      projectDeliveryOrder([{ role: 'system', content: '外部指令' }, ...source], 2)
        .allowSystemInMessages,
    ).toBeUndefined();
  });
  it.each([
    [110, StorageMessageSource.API_SEND, StorageMessageType.TEXT, 'in', true],
    [90, StorageMessageSource.API_SEND, StorageMessageType.TEXT, 'in', false],
    [110, StorageMessageSource.MOBILE_PUSH, StorageMessageType.TEXT, 'in', false],
    [110, StorageMessageSource.API_SEND, StorageMessageType.IMAGE, 'in', false],
    [110, StorageMessageSource.AI_REPLY, StorageMessageType.TEXT, 'missing', false],
  ] as const)(
    '只有本批纯文本之后的真实投递可触发已回答收尾 %s/%s/%s/%s',
    (timestamp, source, messageType, messageId, expected) => {
      const input = buildResolverInput({
        callerKind: CallerKind.WECOM,
        shortTermEndTimeInclusive: 100,
        currentInputIds: ['in'],
      });
      const { memory } = input.sources as TurnSourceSnapshot;
      memory.shortTerm.messageWindow = [
        {
          role: 'assistant',
          content: '你想在哪儿找？',
          timestamp,
          source,
          messageType: StorageMessageType.TEXT,
        },
        { role: 'user', content: '找工作', timestamp: 100, messageType, messageId },
      ];
      const resolved = resolveTurnContext(input);
      expect(resolved.toolModel.turnInput.deliveredReplyCount).toBe(expected ? 1 : 0);
    },
  );

  it('城市推断只使用手打位置，简历曾工作和教学提到的区不能为邀群作证', () => {
    const resolved = resolveTurnContext({
      ...buildResolverInput(),
      conversationCorpusBlocks: [
        { id: 'cv', domain: 'evidence', role: 'user', content: '[图片消息] 简历：曾在顺义区工作' },
        { id: 'place', domain: 'evidence', role: 'user', content: '我在陆家嘴' },
        { id: 'sample', domain: 'teaching', role: 'user', content: '顺义区' },
      ],
    });
    expect(new Set(resolved.ledgerSeed.geoSignalCities)).toEqual(new Set(['上海']));
  });

  it.each([
    ['我要报奥乐齐', '奥乐齐'],
    ['麦当劳还有吗？我想报这个', '麦当劳'],
    ['不要KFC，要奥乐齐', '奥乐齐'],
    ['我不做奥乐齐', undefined],
    ['不干奥乐齐', undefined],
    ['不报奥乐齐', undefined],
    ['我不是学生，要奥乐齐', '奥乐齐'],
    ['姓名：王丽，另外肯德基薪资多少？', '肯德基'],
    ['奥乐齐和肯德基都想看看', undefined],
    ['[引用 小陈：奥乐齐] 帮我登记', undefined],
    ['换成肯德基', '肯德基'],
    ['我以前在肯德基工作过', undefined],
    ['[图片消息] 简历：任职单位肯德基', undefined],
  ])('只投影候选人本轮唯一的意向品牌 %s', (text, expected) => {
    const input = buildResolverInput();
    (input.sources as TurnSourceSnapshot).brandCatalog = [
      { name: '麦当劳', aliases: [] },
      { name: '奥乐齐', aliases: [] },
      { name: '肯德基', aliases: ['KFC'] },
    ];
    input.normalizedInput.currentTurnTexts = [text!];
    expect(createTurnLedger(resolveTurnContext(input).ledgerSeed).currentCandidateBrand).toEqual(
      expected ? { canonicalName: expected, brandId: null } : null,
    );
  });
  it.each([
    ['麦当劳还有吗？我想报这个', '星巴克', '麦当劳'],
    ['麦当劳还有吗？我想报这个', '小龙', '麦当劳'],
    ['小龙', '星巴克', '星巴克'],
    ['小龙和麦当劳还有吗？', '星巴克', '麦当劳'],
    ['不要星巴克', '星巴克', null],
    ['以前在麦当劳工作过', '星巴克', '星巴克'],
    ['你好', '小龙', null],
  ])('用户说「%s」，另发「%s」的图，报名守卫采用 %s', (text, image, expected) => {
    const input = buildResolverInput();
    const catalog = [
      { name: '麦当劳', aliases: [] },
      { name: '星巴克', aliases: [] },
      { name: '小龙坎', aliases: ['小龙'] },
      { name: '小龙翻大江', aliases: ['小龙'] },
    ];
    (input.sources as TurnSourceSnapshot).brandCatalog = catalog;
    input.normalizedInput.currentTurnTexts = [text!];
    const ledger = createTurnLedger(resolveTurnContext(input).ledgerSeed);
    ledger.recordVisualFacts(
      finalizeVisualFactSheet(
        { kind: 'job_posting', fields: [{ key: 'brand', value: image }] },
        image!,
      ),
      {
        messageId: 'posting',
      },
    );
    expect(ledger.currentCandidateBrand?.canonicalName ?? null).toBe(expected);
    for (const target of ['麦当劳', '星巴克']) {
      const job = { basicInfo: { jobId: 1, brandName: target } };
      expect(Boolean(bookingBrandMismatch(job, ledger.currentCandidateBrand))).toBe(
        expected !== null && target !== expected,
      );
    }
  });
  it.each([
    ['得闲饮茶佛山', undefined],
    ['我是得闲饮茶佛山', undefined],
    ['我就想应聘得闲饮茶', 21],
    ['我是想看肯德基', 22],
  ])('当前报名品牌绕开昵称、保留候选人指名的品牌 ID %s', (text, expected) => {
    const input = buildResolverInput({ contactName: '得闲饮茶佛山' });
    (input.sources as TurnSourceSnapshot).brandCatalog = [
      { id: 21, name: '得闲饮茶', aliases: [] },
      { id: 22, name: '肯德基', aliases: [] },
    ];
    input.normalizedInput.currentTurnTexts = [String(text)];
    const brand = createTurnLedger(resolveTurnContext(input).ledgerSeed).currentCandidateBrand;
    expect(brand?.brandId).toBe(expected);
  });
  it.each([
    [[], null],
    [['尚未识别的图'], null],
    [['表情'], null],
    [['本轮图'], '星巴克'],
  ] as const)('开轮只从本批次真实图片 ID %j 取岗位品牌', (imageMessageIds, expected) => {
    const input = buildResolverInput({
      imageMessageIds,
      visualMessageTypes: { 表情: MessageType.EMOTION },
    });
    const catalog = [
      { name: '星巴克', aliases: [] },
      { name: '麦当劳', aliases: [] },
    ];
    const sources = input.sources as TurnSourceSnapshot;
    sources.brandCatalog = catalog;
    const content = '[图片消息] 招聘页面';
    sources.visualFacts = [
      { messageId: '本轮图', name: '星巴克' },
      { messageId: '旧图', name: '麦当劳' },
      { messageId: '表情', name: '麦当劳' },
    ].map(({ messageId, name }) => ({
      messageId,
      content,
      sheet: finalizeVisualFactSheet(
        { kind: 'job_posting', fields: [{ key: 'brand', value: name }] },
        content,
      ),
    }));
    input.normalizedInput.currentTurnTexts = [content];
    const ledger = createTurnLedger(resolveTurnContext(input).ledgerSeed);
    expect(ledger.currentCandidateBrand?.canonicalName ?? null).toBe(expected);
    if (expected) {
      ledger.recordVisualFacts(
        finalizeVisualFactSheet(
          { kind: 'job_posting', fields: [{ key: 'brand', value: '麦当劳' }] },
          '麦当劳新岗位',
        ),
        {
          messageId: '本轮图',
        },
      );
      expect(ledger.currentCandidateBrand?.canonicalName).toBe('麦当劳');
      expect(ledger.visual.brandResolutions).toHaveLength(1);
    }
  });
  it('exposes archived intent only after a candidate has received a reply in this episode', () => {
    const input = buildResolverInput();
    const memory = (input.sources as TurnSourceSnapshot).memory;
    memory.longTerm.semantic.jobIntent = {
      brands: {
        value: ['肯德基'],
        confidence: 'medium',
        source: 'archive',
        evidence: '曾考虑肯德基',
        updatedAt: '2026-09-01',
      },
    };
    const opener = resolveTurnContext({
      ...input,
      conversationCorpusBlocks: [
        message('我通过了你的朋友验证请求，现在我们可以开始聊天了'),
        message('你好', 'assistant'),
        message('你好'),
      ],
    }).promptModel.memory!;
    expect(opener.isOpening).toBe(true);
    expect(opener.adjudication.jobIntent).toBeNull();
    expect(opener.booking).toEqual({ state: 'none' });
    const followup = resolveTurnContext({
      ...input,
      conversationCorpusBlocks: [
        message('想找兼职'),
        message('想在哪个城市？', 'assistant'),
        message('南京'),
      ],
    }).promptModel.memory!;
    expect(followup.isOpening).toBe(false);
    expect(followup.adjudication.jobIntent?.brands?.value).toEqual(['肯德基']);
  });

  it.each([
    ['得闲饮茶佛山', 82, '其他品牌', false],
    ['我是得闲饮茶佛山', 82, '其他品牌', false],
    ['我就想应聘得闲饮茶', 82, '得闲饮茶', true],
    ['我就想应聘得闲饮茶', 21, '更新后的展示名', false],
    ['姓名：王丽，得闲饮茶还招人吗？', 82, '其他品牌', true],
  ] as const)(
    '报名品牌从候选人原话经 resolver 到预检守卫：%s / %s',
    (text, jobBrandId, jobBrandName, blocked) => {
      const input = buildResolverInput({ contactName: '得闲饮茶佛山' });
      (input.sources as TurnSourceSnapshot).brandCatalog = [
        { id: 21, name: '得闲饮茶', aliases: [] },
      ];
      input.normalizedInput.currentTurnTexts = [text];
      const selected = createTurnLedger(resolveTurnContext(input).ledgerSeed).currentCandidateBrand;
      const job = { basicInfo: { jobId: 1, brandId: jobBrandId, brandName: jobBrandName } };
      expect(Boolean(bookingBrandMismatch(job, selected))).toBe(blocked);
    },
  );

  it.each([
    ['2026-09-01 09:59', undefined],
    ['2026-09-20 09:00', '上海'],
  ])('附近查岗只引用当前会话的人工位置 %s', async (stamp, expected) => {
    const input = buildResolverInput();
    const current = { role: 'user', content: '附近有什么兼职' };
    const history = await readEpisodeWindow([
      {
        role: 'assistant',
        content: '上海浦东有门店\n[消息发送时间：' + stamp + ']',
        source: StorageMessageSource.MOBILE_PUSH,
        messageType: StorageMessageType.TEXT,
        isSelf: true,
      },
      { ...current, timestamp: Date.parse('2026-09-20T11:00:00+08:00') },
    ]);
    (input.sources as TurnSourceSnapshot).memory.shortTerm.messageWindow = history;
    const normalized = normalizeConversationWithCorpus({
      callerKind: CallerKind.WECOM,
      memoryWindow: history,
      passedMessages: [current],
      enableVision: false,
    });
    const resolved = resolveTurnContext({
      ...input,
      normalizedInput: { ...input.normalizedInput, currentUserMessage: current.content },
      normalizedMessages: normalized.messages,
      conversationCorpusBlocks: normalized.corpusBlocks,
    });
    expect(resolved.toolModel.turnInput.geocodeLocationAnchor?.city).toBe(expected);
  });

  it('回访得到本段首次回应后才参考归档意向', async () => {
    const input = buildResolverInput({ sessionId: 'session' });
    const memory = (input.sources as TurnSourceSnapshot).memory;
    const archived = {
      value: '天津',
      confidence: 'high' as const,
      source: 'archive' as const,
      evidence: '旧会话',
      updatedAt: '2026-09-01',
    };
    memory.longTerm.semantic.jobIntent = { city: archived };
    memory.shortTerm.sessionState = {
      facts: sessionFactsOf({ preferences: { city: cityFixture('南京') } }),
    } as typeof memory.shortTerm.sessionState;
    const oldWindow = [
      message('想在天津上班\n[消息发送时间：2026-09-01 09:58]'),
      message('帮你看看\n[消息发送时间：2026-09-01 10:00]', 'assistant'),
    ];
    const greeting = message('你好\n[消息发送时间：2026-09-20 09:00]');
    const view = async (messages: CorpusBlock[]) => {
      const normalized = normalizeConversationWithCorpus({
        callerKind: CallerKind.WECOM,
        memoryWindow: await readEpisodeWindow(
          messages.map((m) => ({ role: m.role, content: String(m.content) })),
        ),
        passedMessages: [],
        enableVision: false,
      });
      return resolveTurnContext({
        ...input,
        conversationCorpusBlocks: normalized.corpusBlocks,
      }).promptModel.memory!;
    };
    const first = await view([
      ...oldWindow,
      greeting,
      message('麻烦了\n[消息发送时间：2026-09-20 09:01]'),
    ]);
    expect(first.isOpening).toBe(true);
    expect(first.adjudication.jobIntent).toBeNull();
    expect(first.adjudication.conflicts).toEqual([]);
    const second = await view([
      ...oldWindow,
      greeting,
      message('想找哪类工作？\n[消息发送时间：2026-09-20 09:01]', 'assistant'),
      message('餐饮\n[消息发送时间：2026-09-20 09:02]'),
    ]);
    expect(second.isOpening).toBe(false);
    expect(second.adjudication.conflicts).toEqual([
      expect.objectContaining({ archivedValue: '天津', sessionValue: '南京' }),
    ]);
  });

  it('passes remembered candidate and presented jobs into the location tool context', () => {
    const input = buildResolverInput();
    const sources = input.sources as TurnSourceSnapshot;
    const job: RecommendedJobSummary = {
      jobId: 200,
      brandName: '肯德基',
      jobName: null,
      storeName: '幸福里',
      cityName: '佛山',
      regionName: null,
      laborForm: null,
      salaryDesc: null,
      jobCategoryName: null,
    };
    sources.memory.shortTerm.sessionState = {
      presentedJobs: [job],
      lastCandidatePool: [{ ...job, jobId: 201 }],
    } as typeof sources.memory.shortTerm.sessionState;
    expect(resolveTurnContext(input).toolModel.archive.candidatePool?.map((j) => j.jobId)).toEqual([
      200, 201,
    ]);
  });

  it('retains medium-confidence saved schedule preferences for read-only matching', () => {
    const sessionFacts = sessionFactsOf({
      preferences: {
        schedule_constraint: {
          availableWindow: { start: '07:00', end: '14:00' },
        },
      },
    });
    sessionFacts.preferences.schedule_constraint = {
      value: { availableWindow: { start: '07:00', end: '14:00' } },
      confidence: 'medium',
      source: 'candidate_quote',
      evidence: '7点到14点有空',
    };
    const view = resolveHardConstraintsPromptView({
      sessionFacts,
      turnHints: null,
      laborFormIntent: { kind: 'ignore' },
      brandState: null,
    });
    expect(view.facts.preferences.schedule_constraint).toEqual({
      availableWindow: { start: '07:00', end: '14:00' },
    });
  });

  it('does not replace saved schedule conditions with current rule-track guesses', () => {
    const sessionFacts = sessionFactsOf({
      preferences: {
        schedule_constraint: {
          availableWindow: null,
          includeAnyTags: [],
        },
      },
    });
    const view = resolveHardConstraintsPromptView({
      sessionFacts,
      laborFormIntent: { kind: 'ignore' },
      brandState: null,
      turnHints: {
        reasoning: '',
        claims: [
          {
            claimId: 'old-window-in-cancellation',
            field: 'preferences.schedule_constraint',
            value: { availableWindow: { start: '07:00', end: '14:00' } },
            operation: 'set',
            producer: 'rule',
            interpretation: 'direct',
            confidence: 'high',
            evidence: { quote: '之前7点到14点的限制取消', label: '规则轨旧钟点线索' },
            assertedAt: '2026-10-09T00:00:00.000Z',
          },
        ],
      },
    });
    expect(view.facts.preferences.schedule_constraint).toEqual({
      availableWindow: null,
      includeAnyTags: [],
    });
  });
  it('seeds current literal brand mentions even when the session brand state is empty', () => {
    const input = buildResolverInput();
    Object.assign(input.sources, { brandCatalog: [{ id: 1, name: '肯德基', aliases: ['KFC'] }] });
    input.conversationCorpusBlocks = [
      { id: 'current', domain: 'evidence', role: 'user', content: 'KFC' },
    ];
    expect(resolveTurnContext(input).ledgerSeed.mentionedBrands).toEqual(new Set(['肯德基']));
  });

  it('uses the returning-user stage when the short-term stage expired', () => {
    const result = resolveTurnContext({
      params: {
        scenario: 'candidate-consultation',
        contactName: '候选人',
      } as never,
      normalizedInput: {
        truncatedMessages: [{ role: 'user', content: '还有岗位吗' }],
        currentUserMessage: '还有岗位吗',
        currentTurnTexts: ['还有岗位吗'],
        laborFormIntent: { kind: 'ignore' },
      },
      sources: {
        memory: {
          shortTerm: {
            stage: { currentStage: null },
            sessionState: null,
            messageWindow: [],
          },
          longTerm: {
            semantic: {
              profile: {
                name: {
                  value: '张三',
                  confidence: 'high',
                  source: 'user',
                  evidence: '用户提供',
                  updatedAt: '2026-09-01T00:00:00.000Z',
                },
              },
            },
          },
          turnHints: null,
        },
        booking: { state: 'none' },
        availableGroupCities: new Set(['佛山']),
        realtimeGroups: [
          { groupName: '佛山兼职群', city: '佛山' },
          { groupName: '全国兼职群', city: '全国' },
        ],
        groupInventory: undefined,
        accountIdentity: { nickname: null, gender: null },
        strategyConfig: {
          stage_goals: {
            stages: [{ stage: 'trust_building' }, { stage: 'job_consultation' }],
          },
          red_lines: { thresholds: [] },
        },
        visualFacts: undefined,
        turnBrandContext: {
          state: { currentBrand: null, excludedBrands: [] },
          nicknameBrands: [],
          persisted: false,
        },
        geoAnchor: undefined,
        warnings: [],
      } as never,
      normalizedMessages: [{ role: 'user', content: '还有岗位吗' }],

      conversationCorpusBlocks: [],
      injectionAssessment: { safe: true, detected: false },
      nowMs: Date.parse('2026-09-02T00:00:00.000Z'),
    });

    expect(result.entryStage).toBe('job_consultation');
    expect(result.promptModel.strategy.currentStage?.stage).toBe('job_consultation');
    expect(result.memorySnapshot.currentStage).toBe('job_consultation');
    expect(result.toolModel.selection).toEqual({
      scenario: 'candidate-consultation',
      mode: 'scenario',
      allowedToolNames: undefined,
    });
    // 实时群城市穿线进工具上下文：geocode/invite 城市出处门的「已在群」档据此取数。
    expect(result.toolModel.archive.realtimeGroupCities).toEqual(['佛山']);
    expect(result.toolModel.runtime.availableGroupCities).toEqual(new Set(['佛山']));
    expect(result.toolModel.turnInput).not.toHaveProperty('availableGroupCities');
    expect(result.ledgerSeed).toEqual(
      expect.objectContaining({
        laborFormIntent: { kind: 'ignore' },
        collectedFields: expect.any(Object),
        geoSignalCities: new Set(),
      }),
    );
  });

  /** 通道判据回归：小组级 API 的 1:1 私聊不得拿到群聊规范。 */
  it.each([
    { label: '小组级 API 的私聊', params: { apiType: 'group' as const }, expected: 'private' },
    { label: '企业级 API 的私聊', params: { apiType: 'enterprise' as const }, expected: 'private' },
    { label: '真实群会话', params: { imRoomId: 'room-1' }, expected: 'group' },
    {
      label: '小组级 API 的群会话',
      params: { apiType: 'group' as const, imRoomId: 'room-1' },
      expected: 'group',
    },
  ])('derives channelType from imRoomId, not apiType（$label）', ({ params, expected }) => {
    const result = resolveTurnContext(buildResolverInput(params));
    expect(result.promptModel.channelType).toBe(expected);
  });

  it('keeps the first-stage fallback for a brand-new user when the stage expired', () => {
    // 老用户回访兜底到 job_consultation 有测试守着；新用户不能被同一条兜底带走。
    const input = buildResolverInput();
    (
      input.sources as never as {
        memory: { shortTerm: { stage: { currentStage: string | null } } };
      }
    ).memory.shortTerm.stage.currentStage = null;

    const result = resolveTurnContext(input);

    expect(result.entryStage).toBe('trust_building');
  });

  describe('resolveCriticalTurnInstructions 的 combined 近邻窗口（议题 6-1）', () => {
    // 生产形态：runner 只构造当前这一条 user 消息，历史全在 memory 窗口里，
    // 所以 combined 规则必须吃 normalizedMessages 而不是本批 truncatedMessages。
    const withWindow = (window: Array<{ role: 'user' | 'assistant'; content: string }>) =>
      resolveCriticalTurnInstructions({
        currentUserMessage: '再帮我约一次',
        normalizedMessages: window,
      });

    it('triggers post_interview_no_rebook from a human manager message in short-term history', () => {
      const guards = withWindow([
        {
          role: 'assistant',
          content: `${HUMAN_AGENT_MESSAGE_MARKER}\n恭喜你面试通过了，门店那边会联系你安排入职`,
        },
        { role: 'user', content: '再帮我约一次' },
      ]);

      expect(guards.join('\n')).toContain(POST_INTERVIEW_GUARD);
    });

    it('triggers it from the candidate own earlier words', () => {
      const guards = withWindow([
        { role: 'user', content: '店长说我面试通过了\n[消息发送时间：2026-09-20 10:00 星期日]' },
        { role: 'assistant', content: '好的，我让同事确认下' },
        { role: 'user', content: '再帮我约一次' },
      ]);

      expect(guards.join('\n')).toContain(POST_INTERVIEW_GUARD);
    });

    describe('candidate_side 视图不把非候选人原话当状态证据', () => {
      it('ignores the friend-accept system greeting (chat 6aaf831e)', () => {
        const guards = resolveCriticalTurnInstructions({
          currentUserMessage:
            '我通过了你的联系人验证请求，现在我们可以开始聊天了\n[消息发送时间：2026-09-20 14:54 星期日]',
          normalizedMessages: [
            { role: 'user', content: '我通过了你的联系人验证请求，现在我们可以开始聊天了' },
          ],
        });

        expect(guards).toEqual([]);
      });

      it('ignores the Agent own job card wording (入职前办食品健康证)', () => {
        const guards = resolveCriticalTurnInstructions({
          currentUserMessage: '第一家可以',
          normalizedMessages: [
            {
              role: 'assistant',
              content: '肯德基（大宁店）- 服务员，1.2km\n要求：18-40岁，入职前办食品健康证',
            },
            { role: 'user', content: '第一家可以' },
          ],
        });

        expect(guards.join('\n')).not.toContain(POST_INTERVIEW_GUARD);
        expect(guards.join('\n')).not.toContain('本轮涉及健康证和专业筛选');
      });

      it('ignores quoted cards and location-share POI names', () => {
        const guards = resolveCriticalTurnInstructions({
          currentUserMessage:
            '[引用 辛瑜琦：要求：20-50岁，入职前办食品健康证]\n这个\n[位置分享] 中通机动车驾驶员培训中心（江苏省常州市武进区） [经纬度:31.7,119.9]',
          normalizedMessages: [],
        });

        expect(guards.join('\n')).not.toContain(POST_INTERVIEW_GUARD);
      });
    });

    it.each(['[表情消息]', '好的', '需要办健康证吗'])(
      '报名模板里的第二职业与健康证不触发专业澄清 %s',
      (currentUserMessage) => {
        const guards = resolveCriticalTurnInstructions({
          currentUserMessage,
          normalizedMessages: [{ role: 'assistant', content: '报名表\n第二职业：\n有无健康证：' }],
        });
        expect(guards.join('\n')).not.toContain('本轮涉及健康证和专业筛选');
      },
    );

    it('已经转到确认表情时不延续之前的专业话题', () => {
      expect(
        resolveCriticalTurnInstructions({
          currentUserMessage: '[表情消息]',
          normalizedMessages: [{ role: 'user', content: '我有健康证，专业是新媒体' }],
        }).join('\n'),
      ).not.toContain('本轮涉及健康证和专业筛选');
    });

    it('keeps health_cert_is_not_major for a real major-screening context', () => {
      const guards = resolveCriticalTurnInstructions({
        currentUserMessage: '我有食品健康证的呀',
        normalizedMessages: [{ role: 'assistant', content: '这家对专业有要求，暂时不匹配哈' }],
      });

      expect(guards.join('\n')).toContain('本轮涉及健康证和专业筛选');
    });

    it('triggers it on a result inquiry even without prior post-interview words (chat 6a9f7db6)', () => {
      const inquiry = resolveCriticalTurnInstructions({
        currentUserMessage: '面试结果几天给呀。',
        normalizedMessages: [{ role: 'assistant', content: '收到啦，结果会通知你' }],
      });
      expect(inquiry.join('\n')).toContain('面试结束之后的环节不归你');
    });

    it('leaves the post-booking pre-interview reminder turn alone (预约成功提醒不受影响)', () => {
      const guards = resolveCriticalTurnInstructions({
        currentUserMessage: '已完成✅',
        normalizedMessages: [{ role: 'assistant', content: '今天的AI面试14:00开始哦' }],
      });
      expect(guards.join('\n')).not.toContain('近邻上下文显示候选人已在面试/结果追问');
    });

    it('does not trigger it when the history carries no such state', () => {
      const guards = withWindow([
        { role: 'assistant', content: '你好，想找哪一类岗位？' },
        { role: 'user', content: '再帮我约一次' },
      ]);

      expect(guards.join('\n')).not.toContain('近邻上下文显示候选人已在面试/结果追问/入职');
    });
  });
});

const catalog: BrandItem[] = [
  { id: 1, name: '肯德基', aliases: ['KFC'] },
  { id: 2, name: '麦当劳', aliases: ['金拱门'] },
  { id: 3, name: 'M Stand', aliases: ['mstand'] },
  { id: 4, name: '瑞幸咖啡', aliases: ['瑞幸'] },
  { id: 5, name: '小龙坎', aliases: ['小龙'] },
  { id: 6, name: '小龙翻大江', aliases: ['小龙'] },
  { id: 7, name: '全家', aliases: [] },
];

function sources(): TurnSourceSnapshot {
  return {
    brandCatalog: catalog,
    memory: {
      shortTerm: { sessionState: null, messageWindow: [], stage: { currentStage: null } },
      longTerm: { semantic: { profile: null } },
      turnHints: null,
    },
    turnBrandContext: {
      state: { currentBrand: null, excludedBrands: [] },
      nicknameBrands: [],
      persisted: false,
    },
    booking: { state: 'none' },
    warnings: [],
    visualFacts: [],
  } as unknown as TurnSourceSnapshot;
}

function job(brandName: string, jobId = 1): RecommendedJobSummary {
  return { jobId, brandName } as RecommendedJobSummary;
}

function collect(
  snapshot: TurnSourceSnapshot,
  blocks: CorpusBlock[] = [],
  contactName?: string,
): ReadonlySet<string> | null {
  const input = buildResolverInput({ contactName });
  return createTurnLedger(
    resolveTurnContext({
      ...input,
      sources: { ...(input.sources as TurnSourceSnapshot), ...snapshot },
      conversationCorpusBlocks: blocks,
    }).ledgerSeed,
  ).mentionedBrands;
}

function message(content: string, role: 'user' | 'assistant' = 'user'): CorpusBlock {
  return { id: 'message', domain: 'evidence', role, content };
}

it.each(['none', 'active'] as const)('面后岗位在 %s 中只作品牌提及和入职对接证据', (state) => {
  const recent = [{ workOrderId: 501, jobId: 61, brandName: '麦当劳', jobName: 'KFC 服务员' }];
  const input = buildResolverInput();
  const snapshot = sources();
  snapshot.booking =
    state === 'none'
      ? { state, recentPostInterviewEntries: recent }
      : {
          state,
          source: 'snapshot',
          entries: [],
          syncing: false,
          recentPostInterviewEntries: recent,
        };
  const resolved = resolveTurnContext({
    ...input,
    sources: { ...(input.sources as TurnSourceSnapshot), ...snapshot },
  });
  expect(resolved.ledgerSeed.mentionedBrands).toEqual(new Set(['麦当劳', '肯德基']));
  expect(resolved.ledgerSeed.candidateBrandSignals).toEqual([]);
  expect(resolved.toolModel.archive.recentPostInterviewEntries).toBe(recent);
  expect(resolved.toolModel.archive.activeBookingJobIds).toEqual([]);
  expect(resolved.toolModel.archive.bookingWorkOrders).toEqual([]);
  expect(resolved.ledgerSeed.currentFocusJob).toBeNull();
});

it('开轮预约被核实为他人后，撤回该工单提供的岗位出处和兜底焦点', () => {
  const input = buildResolverInput();
  const resolved = resolveTurnContext({
    ...input,
    sources: {
      ...(input.sources as TurnSourceSnapshot),
      booking: {
        state: 'active',
        source: 'active_booking',
        syncing: false,
        entries: [
          {
            workOrder: {
              workOrderId: 701,
              jobId: 71,
              jobName: '门店店员',
              currentStatus: '约面待确认',
            } as never,
          },
        ],
      },
    },
  });
  const ledger = createTurnLedger(resolved.ledgerSeed, resolved.toolModel.archive);
  const context = buildToolContext(resolved.toolModel, ledger);
  expect(context.archive.recalledJobIds).toEqual([71]);
  expect(resolveEffectiveFocusJob(context)?.jobId).toBe(71);

  ledger.recordConfirmedBooking({ jobId: 71, workOrderId: 701, ownedByCandidate: false });
  expect(context.archive.recalledJobIds).toEqual([]);
  expect(context.archive.isRecalledJobId(71)).toBe(false);
  expect(resolveEffectiveActiveBookingJobIds(context)).toEqual([]);
  expect(resolveEffectiveFocusJob(context)).toBeNull();
  ledger.recordFetchedJobs([{ jobId: 71 } as RecommendedJobSummary]);
  expect(context.archive.isRecalledJobId(71)).toBe(true);
  expect(resolveEffectiveActiveBookingJobIds(context)).toEqual([]);
});

it.each([
  { scene: '只有本人面后单', pointers: [701], order: 701, job: 71 },
  { scene: '本人在途指针与面后单共存', pointers: [701, 702], order: 702, job: 72 },
  { scene: '他人面后单的旧指针', pointers: [703], order: null, job: null },
  { scene: '另有工单暂未同步', pointers: [701, 704], order: null, job: null },
])('开轮工单装配到入职卡片：$scene', async ({ pointers, order, job }) => {
  const input = buildResolverInput({ corpId: 'c', userId: 'u', sessionId: 's', botImId: 'b' });
  const longTerm = {
    getActiveBookings: jest.fn().mockResolvedValue(pointers.map((id) => ({ work_order_id: id }))),
  };
  const sponge = {
    getWorkOrderById: async (id: number) => {
      if (id === 704) throw new Error('工单暂未同步');
      if (id === 702)
        return { workOrderId: id, jobId: 72, jobName: '当班店员', currentStatus: '约面待确认' };
      return {
        workOrderId: id,
        jobId: 71,
        jobName: '服务员',
        candidateName: id === 703 ? '同行人' : '张三',
        currentStatus: '面试成功',
        interviewPassTime: '2026-09-01 11:00',
      };
    },
    fetchJobs: jest.fn().mockResolvedValue({ jobs: [] }),
  };
  const loader = new BookingContextLoaderService(longTerm as never, sponge as never);
  const booking = await loader.loadPointer(input.params, '入职手续', {
    nowMs: input.nowMs,
    knownNames: ['张三'],
  });
  const resolved = resolveTurnContext({
    ...input,
    sources: { ...(input.sources as TurnSourceSnapshot), booking },
  });
  const context = buildToolContext(resolved.toolModel, createTurnLedger(resolved.ledgerSeed));
  // 改约工具登记过的输入编号不能把被排除的面后单交给入职卡片。
  context.ledger.recordResolvedWorkOrder({ workOrderId: 703, jobId: 71 });
  const handoff = buildRequestHandoffTool(
    {} as never,
    { getChatHistory: async () => [] } as never,
    { getSessionState: async () => null } as never,
    longTerm as never,
    {} as never,
  )(context);
  const receipt = await handoff.execute!(
    { reasonCode: 'onboarding_paperwork', reason: '入职材料' },
    {} as never,
  );
  expect(receipt).toMatchObject({ sideEffect: { workOrderId: order, jobId: job } });
  if (pointers.includes(703)) {
    const inquiry = await handoff.execute!(
      { reasonCode: 'salary_admin_inquiry', reason: '工资规则' },
      {} as never,
    );
    expect(inquiry).toMatchObject({ sideEffect: { workOrderId: null, jobId: null } });
  }
  expect(longTerm.getActiveBookings).toHaveBeenCalledTimes(1);
});

describe('mentioned brands at turn start', () => {
  it('has a reliable empty set for the first-contact incident, excluding teaching/tool echoes', () => {
    expect(
      collect(sources(), [
        message('我是朱振亿'),
        message('日结的'),
        message('还有吗'),
        { id: 'rules', domain: 'teaching', role: 'system', content: '示例：肯德基' },
        { id: 'error', domain: 'tool_result', role: 'tool', content: '查询参数：麦当劳' },
      ]),
    ).toEqual(new Set());
  });

  it.each(['想找KFC', '不要肯德基', '以前在肯德基上班'])(
    'keeps literal mention %s with empty state',
    (text) => {
      expect(collect(sources(), [message(text)])).toEqual(new Set(['肯德基']));
    },
  );

  it('includes human manager messages and quoted messages', () => {
    expect(
      collect(sources(), [
        message(`${HUMAN_AGENT_MESSAGE_MARKER}\n可以看看麦当劳`, 'assistant'),
        message('引用：\n> 肯德基还在招\n还有吗'),
      ]),
    ).toEqual(new Set(['麦当劳', '肯德基']));
  });

  // chat 6aaf831e：Agent 历史回复不是品牌出处，否则上一轮的编造会放行下一轮查询。
  it('excludes brands that only appear in the Agent own replies', () => {
    expect(
      collect(sources(), [
        message('我通过了你的联系人验证请求，现在我们可以开始聊天了'),
        message('我帮你看下瑞幸附近的岗位', 'assistant'),
        message('我在佛山'),
      ]),
    ).toEqual(new Set());
  });

  it('keeps Agent-recommended brands through the job pools instead of the reply text', () => {
    const snapshot = sources();
    snapshot.memory.shortTerm.sessionState = {
      presentedJobs: [job('KFC')],
    } as typeof snapshot.memory.shortTerm.sessionState;
    expect(
      collect(snapshot, [message('肯德基和麦当劳都在招', 'assistant'), message('第一个怎么报名')]),
    ).toEqual(new Set(['肯德基']));
  });

  it('separates Agent and human manager messages on real normalizer output', () => {
    const selfText = {
      role: 'assistant',
      messageType: StorageMessageType.TEXT,
      isSelf: true,
    };
    const { corpusBlocks } = normalizeConversationWithCorpus({
      callerKind: CallerKind.WECOM,
      memoryWindow: [
        { ...selfText, content: '瑞幸在招', source: StorageMessageSource.API_SEND },
        { ...selfText, content: '麦当劳缺人', source: StorageMessageSource.MOBILE_PUSH },
        { role: 'user', content: '好的' },
      ],
      passedMessages: [],
      enableVision: false,
    });
    expect(collect(sources(), corpusBlocks)).toEqual(new Set(['麦当劳']));
  });

  it('keeps every ambiguous catalog candidate without choosing an intent', () => {
    expect(collect(sources(), [message('小龙')])).toEqual(new Set(['小龙坎', '小龙翻大江']));
  });

  it('uses the existing category expansion for coffee', () => {
    const brands = collect(sources(), [message('咖啡兼职')]);
    expect(brands?.has('mstand')).toBe(true);
    expect(brands?.has('瑞幸咖啡')).toBe(true);
  });

  it('expands categories independently of another mentioned brand', () => {
    expect(collect(sources(), [message('肯德基不要了，我想找咖啡')])).toEqual(
      new Set(['肯德基', 'mstand', '瑞幸咖啡']),
    );
  });

  it('keeps short canonical names embedded in a real message', () => {
    expect(collect(sources(), [message('想去全家上班')])).toEqual(new Set(['全家']));
  });

  it('keeps location-share brand mentions without interpreting them as preference', () => {
    expect(
      collect(sources(), [message('[位置分享] 肯德基（中心店） [经纬度:121.1,31.1]')]),
    ).toEqual(new Set(['肯德基']));
  });

  it('includes the raw nickname and both current and excluded session brands', () => {
    const snapshot = sources();
    snapshot.turnBrandContext.state = {
      currentBrand: { canonicalName: '麦当劳', brandId: 2 },
      excludedBrands: [{ canonicalName: 'M Stand', brandId: 3 }],
    };
    expect(collect(snapshot, [], '肯德基-小朱')).toEqual(new Set(['肯德基', '麦当劳', 'mstand']));
  });

  it('only reuses archived brand values after an earlier candidate turn', () => {
    const snapshot = sources();
    snapshot.memory.shortTerm.sessionState = {
      facts: sessionFactsOf({ preferences: { brand_ids: [1] } }),
    } as typeof snapshot.memory.shortTerm.sessionState;
    snapshot.memory.longTerm.semantic.jobIntent = {
      brands: {
        value: ['金拱门'],
        confidence: 'medium',
        source: 'archive',
        evidence: '历史意向',
        updatedAt: '',
      },
    };
    expect(collect(snapshot, [message('你好')])).toEqual(new Set());
    expect(
      collect(snapshot, [
        message('我通过了你的朋友验证请求，现在我们可以开始聊天了'),
        message('你好！', 'assistant'),
        message('你好'),
      ]),
    ).toEqual(new Set());
    expect(
      collect(snapshot, [message('你好'), message('你好', 'assistant'), message('还有吗')]),
    ).toEqual(new Set(['麦当劳']));
  });

  it('includes all three historical job pools used by archive.recentBrandPool', () => {
    const snapshot = sources();
    snapshot.memory.shortTerm.sessionState = {
      presentedJobs: [job('KFC')],
      lastCandidatePool: [job('麦当劳')],
      currentFocusJob: job('M Stand'),
    } as typeof snapshot.memory.shortTerm.sessionState;
    expect(collect(snapshot)).toEqual(new Set(['肯德基', '麦当劳', 'mstand']));
  });

  it('includes valid visual fields even when the description omitted the brand', () => {
    const snapshot = sources();
    snapshot.visualFacts = [
      {
        messageId: 'image',
        content: '截图',
        sheet: finalizeVisualFactSheet(
          { kind: 'job_posting', fields: [{ key: 'brand', value: 'KFC' }] },
          '招聘岗位',
        ),
      },
    ];
    expect(collect(snapshot)).toEqual(new Set(['肯德基']));
  });

  it.each(['memory', 'brand', 'visual_facts', 'brand_catalog', 'missing_catalog', 'empty_catalog'])(
    'returns unknown for unavailable source %s',
    (source) => {
      const snapshot = sources();
      if (source === 'memory') snapshot.memory._warnings = ['short-term load failed'];
      else if (source === 'missing_catalog') snapshot.brandCatalog = null;
      else if (source === 'empty_catalog') snapshot.brandCatalog = [];
      else
        snapshot.warnings = [
          { source, message: 'failed' } as TurnSourceSnapshot['warnings'][number],
        ];
      expect(collect(snapshot, [message('肯德基')])).toBeNull();
    },
  );
});

describe('学生身份逐岗结论（resolveHardConstraintsPromptView）', () => {
  function kfc(
    jobId: number,
    studentTier?: RecommendedJobSummary['studentTier'],
    overrides: Partial<RecommendedJobSummary> = {},
  ): RecommendedJobSummary {
    return {
      jobId,
      brandName: '肯德基',
      jobName: '服务员',
      storeName: `门店${jobId}`,
      cityName: '上海',
      regionName: null,
      laborForm: '兼职',
      salaryDesc: null,
      jobCategoryName: null,
      ...(studentTier === undefined ? {} : { studentTier }),
      ...overrides,
    };
  }
  const studentHint = testTurnHints(
    testTurnHint('interview_info.is_student', true, '候选人自报学生'),
  );
  const resolve = (input: {
    sessionFacts?: ReturnType<typeof sessionFactsOf> | null;
    turnHints?: ReturnType<typeof testTurnHints> | null;
    presentedJobs?: RecommendedJobSummary[];
    currentFocusJob?: RecommendedJobSummary | null;
  }) =>
    resolveHardConstraintsPromptView({
      sessionFacts: input.sessionFacts ?? null,
      turnHints: input.turnHints ?? null,
      laborFormIntent: { kind: 'ignore' },
      brandState: null,
      sessionJobs: {
        presentedJobs: input.presentedJobs ?? [],
        currentFocusJob: input.currentFocusJob ?? null,
      },
    });

  // 生产复现（2026-10-09 batch_6ac85778…）：两家仅限社会人士的肯德基已展示，候选人本轮回「学生」。
  it('jobName 已是「品牌-门店-工种」全称时标签不重复拼品牌与门店', () => {
    const fullName = {
      ...kfc(910001, 'social_only'),
      storeName: '狮山大学城店',
      jobName: '肯德基-狮山大学城店-服务员-兼职',
    };
    const view = resolve({ turnHints: studentHint, presentedJobs: [fullName] });
    expect(view.studentJobVerdicts?.[0]?.label).toBe('肯德基-狮山大学城店-服务员-兼职');
  });

  it('本轮高置信「是学生」线索 → 焦点在前、按 jobId 去重的逐岗结论', () => {
    const view = resolve({
      turnHints: studentHint,
      presentedJobs: [kfc(529083, 'social_only'), kfc(528942, 'social_only')],
      currentFocusJob: kfc(528942, 'social_only'),
    });

    expect(view.studentJobVerdicts).toEqual([
      {
        jobId: 528942,
        label: '肯德基-门店528942-服务员',
        isFocus: true,
        eligibility: 'rejects_student',
      },
      {
        jobId: 529083,
        label: '肯德基-门店529083-服务员',
        isFocus: false,
        eligibility: 'rejects_student',
      },
    ]);
  });

  it('焦点是缺档位的旧记录、已展示列表里同岗位有档位时取已知档位', () => {
    const view = resolve({
      turnHints: studentHint,
      presentedJobs: [kfc(529083, 'second_job_only')],
      currentFocusJob: kfc(529083),
    });

    expect(view.studentJobVerdicts).toEqual([
      expect.objectContaining({ jobId: 529083, isFocus: true, eligibility: 'rejects_student' }),
    ]);
  });

  it('缺档位（历史记忆）→ unrecorded，不回落 studentRequirement 文本', () => {
    const view = resolve({
      sessionFacts: sessionFactsOf({ interview_info: { is_student: true } }),
      presentedJobs: [kfc(529083, undefined, { studentRequirement: '可接受学生' })],
    });

    expect(view.studentJobVerdicts).toEqual([
      expect.objectContaining({ jobId: 529083, eligibility: 'unrecorded' }),
    ]);
  });

  it('is_student 为空、为否或只有 medium 证据时不产出', () => {
    const presentedJobs = [kfc(529083, 'social_only')];
    expect(resolve({ presentedJobs }).studentJobVerdicts).toBeUndefined();
    expect(
      resolve({
        sessionFacts: sessionFactsOf({ interview_info: { is_student: false } }),
        presentedJobs,
      }).studentJobVerdicts,
    ).toBeUndefined();
    expect(
      resolve({
        sessionFacts: sessionFactsOf(
          { interview_info: { is_student: true } },
          { confidence: 'medium' },
        ),
        presentedJobs,
      }).studentJobVerdicts,
    ).toBeUndefined();
  });

  it('resolveTurnContext 与 [会话记忆] 共用用工形式可见性门', () => {
    const input = buildResolverInput();
    const memory = (
      input.sources as never as {
        memory: {
          shortTerm: { sessionState: unknown };
          turnHints: unknown;
        };
      }
    ).memory;
    memory.turnHints = studentHint;
    memory.shortTerm.sessionState = {
      facts: null,
      lastCandidatePool: null,
      presentedJobs: [
        kfc(529083, 'social_only'),
        kfc(600001, 'any', { brandName: '成都你六姐', partTimeJobType: '暑假工' }),
      ],
      currentFocusJob: null,
      invitedGroups: null,
    };
    input.normalizedInput.laborFormIntent = { kind: 'set', value: '暑假工' } as never;

    const result = resolveTurnContext(input);

    expect(result.promptModel.hardConstraints?.studentJobVerdicts).toEqual([
      expect.objectContaining({ jobId: 600001, eligibility: 'accepts_student' }),
    ]);
  });
});
