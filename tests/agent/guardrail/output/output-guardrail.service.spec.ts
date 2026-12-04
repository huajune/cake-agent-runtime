import { readEpisodeWindow } from '../../../helpers/episode-window.fixture';
import { OutputGuardrailService } from '@agent/guardrail/output/output-guardrail.service';
import { createTurnLedger } from '@agent/generator/preparation/turn-ledger';
import { buildBrandQueryPlan } from '@tools/job-list/brand-query.util';
import { buildJobListQuerySignature } from '@tools/shared/job-list-query-signature';
import { SemanticOutputGuardService } from '@agent/guardrail/output/semantic-output-guard.service';
import type { SemanticOutputRuleId } from '@agent/guardrail/output/rules/semantic-output.rule';
import type { SystemOneRequest } from '@infra/typesafe/typesafe.types';
import { HardRulesService } from '@agent/guardrail/output/rules/hard-rules.service';
import { AlertNotifierService } from '@notification/services/alert-notifier.service';
import { Test, type TestingModule } from '@nestjs/testing';
import { StorageMessageSource, StorageMessageType } from '@enums/storage-message.enum';

describe('OutputGuardrailService', () => {
  const systemConfig = {
    getAgentReplyConfig: jest.fn().mockResolvedValue({ hardRuleOverrides: {} }),
  };
  const ruleGuard = {
    check: jest.fn().mockReturnValue({ hit: false, contradictions: [] }),
  };
  const shortTerm = {
    readMessages: jest.fn().mockResolvedValue([]),
  };
  let service: OutputGuardrailService;
  let predicted: SemanticOutputRuleId[] = [];
  const systemOne = jest.fn(async ({ questions }: SystemOneRequest) => ({
    model: 'jev-1.14.0',
    nouls: Object.fromEntries(
      Object.keys(questions).map((id) => [
        id,
        predicted.includes(id as SemanticOutputRuleId) ? 0.9 : 0.1,
      ]),
    ),
  }));
  const semantic = new SemanticOutputGuardService({ systemOne } as never);
  let rulesModule: TestingModule;
  let actualRules: HardRulesService;

  beforeAll(async () => {
    rulesModule = await Test.createTestingModule({
      providers: [
        HardRulesService,
        { provide: SemanticOutputGuardService, useValue: semantic },
        {
          provide: AlertNotifierService,
          useValue: { sendAlert: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();
    actualRules = rulesModule.get(HardRulesService);
  });

  afterAll(() => rulesModule.close());

  function useActualRules(...hits: SemanticOutputRuleId[]) {
    predicted = hits;
    ruleGuard.check.mockImplementation((input) => actualRules.check({ ...input, silent: true }));
  }

  beforeEach(() => {
    jest.clearAllMocks();
    predicted = [];
    systemConfig.getAgentReplyConfig.mockResolvedValue({ hardRuleOverrides: {} });
    ruleGuard.check.mockReturnValue({ hit: false, contradictions: [] });
    shortTerm.readMessages.mockResolvedValue([]);
    service = new OutputGuardrailService(
      systemConfig as never,
      ruleGuard as never,
      shortTerm as never,
    );
  });

  it('distinguishes unavailable history from a confirmed empty window for salary provenance', async () => {
    useActualRules('job_fact_without_provenance', 'human_service_phrase_leak');
    const input = {
      chatId: 'chat',
      userMessage: '工资多少？',
      reply: '时薪25元/时，我帮你转人工',
      toolCalls: [],
    };
    shortTerm.readMessages.mockRejectedValueOnce(new Error('history unavailable'));
    const unknown = await service.check(input);
    expect(unknown.ruleIds).not.toContain('job_fact_without_provenance');
    expect(unknown.ruleIds).toContain('human_service_phrase_leak');
    shortTerm.readMessages.mockResolvedValueOnce([]);
    expect((await service.check(input)).ruleIds).toContain('job_fact_without_provenance');
  });

  it('新会话不能使用上段的薪资、社保提问和助手重复文本', async () => {
    useActualRules('job_fact_without_provenance');
    shortTerm.readMessages.mockResolvedValue(
      await readEpisodeWindow([
        { role: 'user', content: '有社保吗？\n[消息发送时间：2026-09-01 09:59]' },
        { role: 'assistant', content: '时薪25元/时\n[消息发送时间：2026-09-01 10:00]' },
        { role: 'user', content: '看看岗位\n[消息发送时间：2026-09-20 09:00]' },
      ]),
    );
    const decision = await service.check({
      chatId: 'chat',
      userId: 'user',
      userMessage: '看看岗位',
      toolCalls: [],
      reply: '时薪25元/时，岗位提供公积金。',
    });
    expect(decision.ruleIds).toEqual(
      expect.arrayContaining(['job_fact_without_provenance', 'proactive_insurance_policy_mention']),
    );
    expect(ruleGuard.check.mock.calls[0][0]).toMatchObject({
      priorAssistantTexts: [],
      humanRecruiterTexts: [],
      recentUserTexts: [expect.stringContaining('看看岗位')],
    });
  });

  it('回访回调尚未写入且下一批已入库时，守卫仍只采信本批可见消息', async () => {
    const cutoff = Date.parse('2026-11-20T09:00:00+08:00');
    useActualRules('job_fact_without_provenance');
    shortTerm.readMessages.mockImplementation((_chatId, options) =>
      readEpisodeWindow(
        [
          { role: 'assistant', content: '时薪25元/时', timestamp: cutoff - 19 * 86_400_000 },
          { role: 'user', content: '有社保吗', timestamp: cutoff + 1000 },
        ],
        options,
      ),
    );
    const decision = await service.check({
      chatId: 'chat',
      userId: 'user',
      userMessage: '你好',
      shortTermEndTimeInclusive: cutoff,
      toolCalls: [],
      reply: '时薪25元/时，岗位提供公积金。',
    });
    expect(decision.ruleIds).toEqual(
      expect.arrayContaining(['job_fact_without_provenance', 'proactive_insurance_policy_mention']),
    );
    expect(ruleGuard.check.mock.calls[0][0]).toMatchObject({
      priorAssistantTexts: [],
      recentUserTexts: [],
    });
  });

  it('先前展示过其他品牌，仍可复述最近一次同品牌零结果', async () => {
    useActualRules();
    const catalog = [{ id: 42, name: '麦当劳', aliases: ['金拱门'] }];
    const plan = buildBrandQueryPlan({ brandAliasList: ['金拱门'], brandIdList: [], catalog });
    const signature = buildJobListQuerySignature({
      cityNameList: [],
      regionNameList: [],
      projectNameList: [],
      projectIdList: [],
      storeNameList: [],
      jobCategoryList: [],
      jobIdList: [],
      salaryPeriodNameList: [],
      brandAliasList: plan.queryBrandAliasList,
      brandIdList: plan.queryBrandIdList,
      brandFilterMode: 'enforce',
    });
    expect(JSON.parse(signature)).toMatchObject({ brandAlias: [], brandId: [42] });
    const guard = new OutputGuardrailService(
      systemConfig as never,
      ruleGuard as never,
      shortTerm as never,
      undefined,
      {
        getSessionState: jest.fn().mockResolvedValue({
          presentedJobs: [{ jobId: 1, brandName: '品牌A' }],
          lastJobListQuery: {
            signature,
            turnId: 'other',
            resultCount: 0,
          },
        }),
      } as never,
    );
    const input = {
      chatId: 'chat',
      corpId: 'c',
      userId: 'u',
      sessionId: 'chat',
      toolCalls: [],
      turnLedger: createTurnLedger({ brandCatalog: catalog }),
      reply: '没查到麦当劳门店。',
    };
    const decision = await guard.check(input);
    expect(decision.ruleIds).not.toContain('job_query_claim_without_query');
    expect(ruleGuard.check.mock.calls[0][0].sessionJobs).toHaveLength(1);
    const queryRequests = () =>
      systemOne.mock.calls
        .map(([request]) => request)
        .filter((req) => 'job_query_claim_without_query' in req.questions);
    expect(queryRequests().at(-1)?.state).toMatchObject({
      previousJobQuery: { scope: expect.arrayContaining(['麦当劳']), resultCount: 0 },
    });
    await guard.check({ ...input, turnLedger: createTurnLedger() });
    expect(queryRequests().at(-1)?.state).toMatchObject({
      previousJobQuery: { scope: expect.not.arrayContaining(['麦当劳']) },
    });
  });

  it.each([
    { workOrderId: undefined, precheckPhone: '13800000002', expectedBlocked: true },
    { workOrderId: 9001, precheckPhone: '13800000002', expectedBlocked: false },
    { workOrderId: 9001, precheckPhone: undefined, expectedBlocked: true },
    { workOrderId: 9001, precheckPhone: '13800000003', expectedBlocked: true },
  ])(
    '追加候选人工单必须有同轮身份依据：%j',
    async ({ workOrderId, precheckPhone, expectedBlocked }) => {
      useActualRules('booking_done_claim_no_work_order');
      const forms = {
        peekActive: jest.fn().mockResolvedValue({
          candidateScope: 'additional',
          candidateRef: '13800000002',
          workOrderId,
        }),
      };
      const guard = new OutputGuardrailService(
        systemConfig as never,
        ruleGuard as never,
        shortTerm as never,
        { tryGetActiveBookings: jest.fn().mockResolvedValue([]) } as never,
        undefined,
        undefined,
        forms as never,
      );
      const decision = await guard.check({
        reply: precheckPhone === '13800000002' ? '第二人也报名成功了' : '第三人也报名成功了',
        toolCalls: precheckPhone
          ? ([
              {
                toolName: 'duliday_interview_precheck',
                args: { jobId: 100, candidatePhone: precheckPhone },
                result: {
                  success: true,
                  nextAction: 'already_submitted',
                  candidateScope: 'additional',
                },
              },
            ] as never)
          : [],
        corpId: 'c1',
        userId: 'u1',
        botUserName: 'bot1',
        memorySnapshot: { currentFocusJob: { jobId: 100 } } as never,
      });
      expect(decision.blockedRuleIds).toEqual(
        expectedBlocked ? ['booking_done_claim_no_work_order'] : [],
      );
      expect(forms.peekActive).toHaveBeenCalledWith({
        corpId: 'c1',
        userId: 'u1',
        botUserId: 'bot1',
        jobId: 100,
      });
    },
  );

  it.each([
    { receiptOrder: 9002, formOrder: 9002, scope: 'additional', before: false, blocked: false },
    { receiptOrder: 9001, formOrder: undefined, scope: 'primary', before: true, blocked: true },
    { receiptOrder: 9001, formOrder: 9002, scope: 'additional', before: false, blocked: true },
    { receiptOrder: 9002, formOrder: 9002, scope: 'additional', before: true, blocked: true },
  ])('仅本次预检之后属于当前追加表单的成功预约可作证：%j', async (row) => {
    useActualRules('booking_done_claim_no_work_order');
    const guard = new OutputGuardrailService(
      systemConfig as never,
      ruleGuard as never,
      shortTerm as never,
      { tryGetActiveBookings: jest.fn().mockResolvedValue([]) } as never,
      undefined,
      undefined,
      {
        peekActive: jest.fn().mockResolvedValue({
          candidateScope: 'additional',
          candidateRef: '13800000002',
          workOrderId: row.formOrder,
        }),
      } as never,
    );
    const precheck = {
      toolName: 'duliday_interview_precheck',
      args: { jobId: 100, candidatePhone: '13800000002' },
      result: { success: true, nextAction: 'ready_to_book', candidateScope: 'additional' },
    };
    const booking = {
      toolName: 'duliday_interview_booking',
      args: { jobId: 100 },
      result: { success: true, workOrderId: row.receiptOrder, candidateScope: row.scope },
    };
    const decision = await guard.check({
      reply: '第二人也报名成功了',
      toolCalls: (row.before ? [booking, precheck] : [precheck, booking]) as never,
      corpId: 'c1',
      userId: 'u1',
      botUserName: 'bot1',
      memorySnapshot: { currentFocusJob: { jobId: 100 } } as never,
    });
    expect(decision.blockedRuleIds).toEqual(
      row.blocked ? ['booking_done_claim_no_work_order'] : [],
    );
  });

  it('带会话身份时读取在途工单并把 activeBookings / 历史助手文本传给规则层', async () => {
    const longTerm = { tryGetActiveBookings: jest.fn().mockResolvedValue([]) };
    const withLongTerm = new OutputGuardrailService(
      systemConfig as never,
      ruleGuard as never,
      shortTerm as never,
      longTerm as never,
    );
    shortTerm.readMessages.mockResolvedValue([{ role: 'assistant', content: '肯德基 2.7km' }]);

    await withLongTerm.check({
      reply: '已经帮你约好了',
      toolCalls: [],
      chatId: 'chat-1',
      userId: 'user-1',
      corpId: 'corp-1',
    });

    expect(longTerm.tryGetActiveBookings).toHaveBeenCalledWith('corp-1', 'user-1');
    expect(ruleGuard.check).toHaveBeenCalledWith(
      expect.objectContaining({
        activeBookings: undefined,
        priorAssistantTexts: ['肯德基 2.7km'],
      }),
    );
  });

  it('真人招聘经理手动消息不进 Agent 历史出处，单独作为 humanRecruiterTexts 传给规则层', async () => {
    shortTerm.readMessages.mockResolvedValue([
      {
        role: 'assistant',
        content: '塔克贝尔值班经理，25.5元/时',
        source: StorageMessageSource.AI_REPLY,
      },
      {
        role: 'assistant',
        content: '这个综合下来3000-4000元/月',
        source: StorageMessageSource.MOBILE_PUSH,
        messageType: StorageMessageType.TEXT,
        isSelf: true,
      },
      { role: 'user', content: '一个月多少' },
    ]);

    await service.check({ reply: '月薪3000-4000', toolCalls: [], chatId: 'chat-1' });

    expect(ruleGuard.check).toHaveBeenCalledWith(
      expect.objectContaining({
        priorAssistantTexts: ['塔克贝尔值班经理，25.5元/时'],
        humanRecruiterTexts: ['这个综合下来3000-4000元/月'],
      }),
    );
  });

  it('本轮回合账本的召回/确权岗位作为 turnJobs 传给规则层；无账本时为 undefined', async () => {
    const fetched = { jobId: 1, brandName: '塔克贝尔', laborForm: '兼职', salaryDesc: '25.5元/时' };
    const attested = { jobId: 2, brandName: '肯德基', laborForm: '全职', salaryDesc: null };
    await service.check({
      reply: '你好',
      toolCalls: [],
      chatId: 'chat-1',
      turnLedger: {
        jobs: { fetchedJobs: [fetched], attestedFocusJob: attested },
        facts: { turnHints: null, laborFormIntent: { kind: 'ignore' } },
      } as never,
    });
    expect(ruleGuard.check).toHaveBeenLastCalledWith(
      expect.objectContaining({ turnJobs: [fetched, attested] }),
    );

    await service.check({ reply: '你好', toolCalls: [], chatId: 'chat-1' });
    expect(ruleGuard.check).toHaveBeenLastCalledWith(
      expect.objectContaining({ turnJobs: undefined }),
    );
  });

  it('生产原样（trace …_1790233240971）：只调取消 + 月薪只来自真人经理消息 → replan 与兼职月薪哨兵', async () => {
    useActualRules('job_fact_without_provenance', 'part_time_salary_display_mismatch');
    const tacoJob = {
      jobId: 530001,
      brandName: '塔克贝尔',
      jobName: '值班经理',
      storeName: null,
      cityName: '上海市',
      regionName: null,
      laborForm: '兼职',
      salaryDesc: '25.5元/时',
      jobCategoryName: '餐饮/值班经理',
    };
    const sessionFacts = {
      getSessionState: jest.fn().mockResolvedValue({
        presentedJobs: [tacoJob],
        lastCandidatePool: null,
        currentFocusJob: null,
      }),
    };
    const withSession = new OutputGuardrailService(
      systemConfig as never,
      ruleGuard as never,
      shortTerm as never,
      undefined,
      sessionFacts as never,
    );
    shortTerm.readMessages.mockResolvedValue([
      {
        role: 'assistant',
        content: '值班经理这个综合下来3000-4000元/月',
        source: StorageMessageSource.MOBILE_PUSH,
        messageType: StorageMessageType.TEXT,
        isSelf: true,
      },
      { role: 'user', content: '帮我把明天那个取消了吧，再看看别的' },
    ]);
    const cancelCall = {
      toolName: 'duliday_cancel_work_order',
      args: { workOrderId: 1 },
      status: 'ok',
      result: { success: true },
    };

    const decision = await withSession.check({
      reply:
        '已经帮你取消了。还有一个塔克贝尔值班经理，月薪3000-4000，时薪25.5起，做满一定小时数还能升档。',
      toolCalls: [cancelCall, cancelCall] as never,
      chatId: 'chat-1',
      userId: 'user-1',
      corpId: 'corp-1',
      sessionId: 'session-1',
    });

    expect(decision.ruleIds).toEqual(
      expect.arrayContaining(['job_fact_without_provenance', 'part_time_salary_display_mismatch']),
    );
    expect(decision.decision).toBe('replan');
  });

  it('本轮预约快照镜像并入 activeBookings（与指针按工单号去重），快照读不到时只用指针', async () => {
    const longTerm = {
      tryGetActiveBookings: jest
        .fn()
        .mockResolvedValue([{ work_order_id: 1, linked_at: '2026-09-01T00:00:00Z', job_id: 100 }]),
    };
    const bookingSnapshot = {
      peekForCandidate: jest.fn().mockResolvedValue({
        fetchedAt: Date.parse('2026-09-22T02:00:00Z'),
        candidateName: '张三',
        entries: [
          { workOrderId: 1, jobId: 100, interviewTime: '2026-09-25 14:00', ownedByCandidate: true },
          { workOrderId: 2, jobId: 200, interviewTime: null },
          // 本人校验未通过（同号代报同行人）：不算本人在途工单
          { workOrderId: 3, jobId: 300, interviewTime: null, ownedByCandidate: false },
        ],
      }),
    };
    const withSnapshot = new OutputGuardrailService(
      systemConfig as never,
      ruleGuard as never,
      shortTerm as never,
      longTerm as never,
      undefined,
      bookingSnapshot as never,
    );
    shortTerm.readMessages.mockResolvedValue([]);

    await withSnapshot.check({
      reply: '已经帮你约好了',
      toolCalls: [],
      chatId: 'chat-1',
      userId: 'user-1',
      corpId: 'corp-1',
    });

    expect(bookingSnapshot.peekForCandidate).toHaveBeenCalledWith('corp-1', 'user-1');
    expect(ruleGuard.check).toHaveBeenCalledWith(
      expect.objectContaining({
        activeBookings: [
          expect.objectContaining({
            work_order_id: 1,
            job_id: 100,
            interview_time: '2026-09-25 14:00:00',
          }),
        ],
      }),
    );
    expect(JSON.stringify(ruleGuard.check.mock.calls[0][0].activeBookings)).not.toContain(
      '"work_order_id":3',
    );

    bookingSnapshot.peekForCandidate.mockResolvedValue(null);
    ruleGuard.check.mockClear();
    await withSnapshot.check({
      reply: '已经帮你约好了',
      toolCalls: [],
      chatId: 'chat-1',
      userId: 'user-1',
      corpId: 'corp-1',
    });
    expect(ruleGuard.check).toHaveBeenCalledWith(
      expect.objectContaining({
        activeBookings: [expect.objectContaining({ work_order_id: 1 })],
      }),
    );
  });

  it.each([
    { pointerId: 82, ownedByCandidate: false, blocked: true },
    { pointerId: 83, ownedByCandidate: false, blocked: false },
    { pointerId: null, ownedByCandidate: undefined, blocked: true },
    { pointerId: 82, ownedByCandidate: undefined, blocked: false },
  ])(
    '完成态守卫核对工单归属 $ownedByCandidate 后使用同岗指针 $pointerId',
    async ({ pointerId, ownedByCandidate, blocked }) => {
      useActualRules('booking_done_claim_no_work_order');
      const guard = new OutputGuardrailService(
        systemConfig as never,
        ruleGuard as never,
        shortTerm as never,
        {
          tryGetActiveBookings: jest
            .fn()
            .mockResolvedValue(
              pointerId == null
                ? []
                : [{ work_order_id: pointerId, job_id: 100, linked_at: new Date().toISOString() }],
            ),
        } as never,
        undefined,
        {
          peekForCandidate: jest.fn().mockResolvedValue({
            entries: [{ workOrderId: 82, jobId: 100, ownedByCandidate }],
            fetchedAt: Date.now(),
          }),
        } as never,
      );
      const decision = await guard.check({
        reply: '已经帮你约好了。',
        toolCalls: [],
        corpId: 'corp-1',
        userId: 'user-1',
        memorySnapshot: { currentFocusJob: { jobId: 100 } } as never,
      });
      expect(decision.blockedRuleIds).toEqual(blocked ? ['booking_done_claim_no_work_order'] : []);
    },
  );

  it('带 sessionId 时读会话记忆岗位摘要按岗位传给规则层', async () => {
    const sessionFacts = {
      getSessionState: jest.fn().mockResolvedValue({
        presentedJobs: [
          {
            jobId: 529402,
            brandName: '奥乐齐',
            salaryDesc: '5000-7000 元/月',
            shiftSummary: '05:00-14:00（早班）',
            distanceKm: 4.9,
          },
        ],
        lastCandidatePool: null,
        currentFocusJob: null,
      }),
    };
    const withSession = new OutputGuardrailService(
      systemConfig as never,
      ruleGuard as never,
      shortTerm as never,
      undefined,
      sessionFacts as never,
    );

    await withSession.check({
      reply: '奥乐齐有早班 05:00-14:00',
      toolCalls: [],
      chatId: 'chat-1',
      userId: 'user-1',
      corpId: 'corp-1',
      sessionId: 'session-1',
    });

    expect(sessionFacts.getSessionState).toHaveBeenCalledWith('corp-1', 'user-1', 'session-1');
    expect(ruleGuard.check).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionJobs: [
          expect.objectContaining({
            jobId: 529402,
            salaryDesc: '5000-7000 元/月',
            shiftSummary: '05:00-14:00（早班）',
            distanceKm: 4.9,
          }),
        ],
      }),
    );
  });

  it('缺 sessionId 或会话记忆读失败时 sessionJobs 为空数组（退回只按历史回复对账）', async () => {
    const sessionFacts = { getSessionState: jest.fn().mockRejectedValue(new Error('redis down')) };
    const withSession = new OutputGuardrailService(
      systemConfig as never,
      ruleGuard as never,
      shortTerm as never,
      undefined,
      sessionFacts as never,
    );

    await withSession.check({ reply: '有早班', toolCalls: [], chatId: 'chat-1', userId: 'u' });
    await withSession.check({
      reply: '有早班',
      toolCalls: [],
      chatId: 'chat-1',
      userId: 'user-1',
      corpId: 'corp-1',
      sessionId: 'session-1',
    });

    expect(sessionFacts.getSessionState).toHaveBeenCalledTimes(1);
    expect(ruleGuard.check).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ sessionJobs: [] }),
    );
    expect(ruleGuard.check).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ sessionJobs: [] }),
    );
  });

  it('缺会话身份或长期记忆读失败时 activeBookings 为 undefined（保持 observe）', async () => {
    // 长期记忆读失败在 LongTermService 内被吞成 null（不是 []），守卫必须把它当未知
    const longTerm = { tryGetActiveBookings: jest.fn().mockResolvedValue(null) };
    const withLongTerm = new OutputGuardrailService(
      systemConfig as never,
      ruleGuard as never,
      shortTerm as never,
      longTerm as never,
    );

    await withLongTerm.check({ reply: '已经帮你约好了', toolCalls: [], chatId: 'chat-1' });
    await withLongTerm.check({
      reply: '已经帮你约好了',
      toolCalls: [],
      chatId: 'chat-1',
      userId: 'user-1',
      corpId: 'corp-1',
    });

    expect(ruleGuard.check).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ activeBookings: undefined }),
    );
    expect(ruleGuard.check).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ activeBookings: undefined }),
    );
  });

  it('只运行确定性规则并透传历史、记忆和工具回执', async () => {
    shortTerm.readMessages.mockResolvedValue([
      { role: 'user', content: '我是学生' },
      { role: 'assistant', content: '你想看哪个岗位？' },
    ]);
    const toolCalls = [{ toolName: 'duliday_job_list', result: { success: true } }] as never[];
    const memorySnapshot = { sessionFacts: { 'interview.is_student': true } } as never;

    const decision = await service.check({
      reply: '附近有两个岗位，你想先看哪一个？',
      toolCalls,
      chatId: 'chat-1',
      userMessage: '都可以',
      memorySnapshot,
    });

    expect(decision).toEqual(
      expect.objectContaining({ decision: 'pass', riskLevel: 'low', ruleIds: [] }),
    );
    expect(ruleGuard.check).toHaveBeenCalledWith(
      expect.objectContaining({
        replyText: '附近有两个岗位，你想先看哪一个？',
        toolCalls,
        recentUserTexts: ['我是学生'],
        memorySnapshot,
      }),
    );
  });

  it('机械删除与近期已投递文本全等的长分段，再审查剩余文本', async () => {
    const delivered = '这家门店目前有服务员岗位，工作地点在万象城一楼。';
    shortTerm.readMessages.mockResolvedValue([{ role: 'assistant', content: delivered }]);

    const decision = await service.check({
      reply: `${delivered}\n\n你更关心班次还是距离？`,
      toolCalls: [],
      chatId: 'chat-1',
      userMessage: '还有呢',
    });

    expect(decision.deterministicReply).toBe('你更关心班次还是距离？');
    expect(decision.ruleIds).toEqual([]);
    expect(ruleGuard.check).toHaveBeenCalledWith(
      expect.objectContaining({ replyText: '你更关心班次还是距离？' }),
    );
  });

  it('候选人明确要求重发时保留全等分段', async () => {
    const delivered = '这家门店目前有服务员岗位，工作地点在万象城一楼。';
    shortTerm.readMessages.mockResolvedValue([{ role: 'assistant', content: delivered }]);

    const decision = await service.check({
      reply: delivered,
      toolCalls: [],
      chatId: 'chat-1',
      userMessage: '麻烦再发一遍',
    });

    expect(decision.deterministicReply).toBeUndefined();
    expect(ruleGuard.check).toHaveBeenCalledWith(expect.objectContaining({ replyText: delivered }));
  });

  it('repair 规则产生一次受控 rewrite 决策，不请求补调工具', async () => {
    ruleGuard.check.mockReturnValue({
      hit: true,
      contradictions: [
        {
          ruleId: 'booking_receipt_mismatch',
          label: '预约回执未播报日期',
          action: 'repair',
          severity: 'P1',
          dataSensitivity: 'none',
          allowFailOpen: true,
          currentReplySendable: false,
          feedbackPolicy: 'plain_policy',
          repairMode: 'rewrite',
          feedbackToGenerator: '按工具回执补充已确认日期',
        },
      ],
    });

    const decision = await service.check({ reply: '已经约好了', toolCalls: [] });

    expect(decision).toEqual(
      expect.objectContaining({
        decision: 'repair',
        riskLevel: 'medium',
        ruleIds: ['booking_receipt_mismatch'],
        blockedRuleIds: ['booking_receipt_mismatch'],
        repairMode: 'rewrite',
        repairToolNames: [],
        feedbackToGenerator: '按工具回执补充已确认日期',
      }),
    );
  });

  it('严格 repair 规则保留禁止 fail-open 策略', async () => {
    ruleGuard.check.mockReturnValue({
      hit: true,
      contradictions: [
        {
          ruleId: 'internal_output_leak',
          label: '工具名泄漏',
          action: 'repair',
          severity: 'P0',
          dataSensitivity: 'none',
          allowFailOpen: false,
          currentReplySendable: false,
          feedbackPolicy: 'plain_policy',
          repairMode: 'rewrite',
          feedbackToGenerator: '删除内部实现文本',
        },
      ],
    });

    const decision = await service.check({ reply: '调用 duliday_job_list', toolCalls: [] });

    expect(decision.decision).toBe('repair');
    expect(decision.riskLevel).toBe('high');
    expect(decision.violations).toEqual([
      expect.objectContaining({ type: 'internal_output_leak', allowFailOpen: false }),
    ]);
  });

  it('真实 replan 与严格 repair 混合时选择重生成，保留高风险和禁止 fail-open 的违规', async () => {
    useActualRules('internal_output_leak', 'job_query_claim_without_query');
    const decision = await service.check({
      reply: '调用 duliday_job_list。我帮你查了下，时薪25元',
      toolCalls: [],
      chatId: 'chat-1',
    });
    expect(decision).toMatchObject({ decision: 'replan', repairMode: 'replan', riskLevel: 'high' });
    expect(decision.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'internal_output_leak',
          allowFailOpen: false,
          severity: 'P0',
        }),
        expect.objectContaining({ type: 'job_query_claim_without_query', repairMode: 'replan' }),
      ]),
    );
  });

  it('真实普通 repair 与 replan 混合时重生成，单独 repair 仍走 rewrite', async () => {
    useActualRules('human_service_phrase_leak', 'job_query_claim_without_query');
    const mixed = await service.check({
      reply: '我帮你查了下，我帮你转人工',
      toolCalls: [],
    });
    expect(mixed).toMatchObject({ decision: 'replan', repairMode: 'replan', riskLevel: 'medium' });
    expect(mixed.blockedRuleIds).toEqual(
      expect.arrayContaining(['human_service_phrase_leak', 'job_query_claim_without_query']),
    );

    predicted = ['human_service_phrase_leak'];
    const repair = await service.check({ reply: '我帮你转人工', toolCalls: [] });
    expect(repair).toMatchObject({ decision: 'repair', repairMode: 'rewrite', riskLevel: 'low' });
  });

  it('实际 observe 命中单独放行；与 repair 混合时仅保留 ID，不进入修改要求', async () => {
    useActualRules('booking_done_claim_without_submission');
    const observed = await service.check({ reply: '已经帮你报好了', toolCalls: [] });
    expect(observed).toMatchObject({
      decision: 'pass',
      ruleIds: ['booking_done_claim_without_submission'],
      blockedRuleIds: [],
      violations: [],
    });
    expect(observed.feedbackToGenerator).toBeUndefined();

    predicted = ['booking_done_claim_without_submission', 'human_service_phrase_leak'];
    const mixed = await service.check({ reply: '已经帮你报好了，我帮你转人工', toolCalls: [] });
    expect(mixed.ruleIds).toEqual(
      expect.arrayContaining([
        'booking_done_claim_without_submission',
        'human_service_phrase_leak',
      ]),
    );
    expect(mixed.blockedRuleIds).toEqual(['human_service_phrase_leak']);
    expect(mixed.violations.map((violation) => violation.type)).toEqual([
      'human_service_phrase_leak',
    ]);
    expect(mixed.feedbackToGenerator).toBe(mixed.violations[0].suggestion);
  });

  it('实际 P0 观察降档不抬高另一个 repair 的风险，也不污染反馈', async () => {
    useActualRules('quota_promise', 'human_service_phrase_leak');
    systemConfig.getAgentReplyConfig.mockResolvedValue({
      hardRuleOverrides: { quota_promise: 'observe' },
    });
    const decision = await service.check({
      reply: '名额放心，我已经帮你留好了，我帮你转人工',
      toolCalls: [],
    });
    expect(decision).toMatchObject({ decision: 'repair', riskLevel: 'low', repairMode: 'rewrite' });
    expect(decision.ruleIds).toEqual(
      expect.arrayContaining(['quota_promise', 'human_service_phrase_leak']),
    );
    expect(decision.blockedRuleIds).toEqual(['human_service_phrase_leak']);
    expect(decision.violations).toEqual([
      expect.objectContaining({ type: 'human_service_phrase_leak', allowFailOpen: true }),
    ]);
    expect(decision.feedbackToGenerator).toBe(decision.violations[0].suggestion);
    expect(decision.overrideMarkers).toEqual(['override:observe:quota_promise']);
  });

  it('实际 P0 repair 的高风险不依赖禁止 fail-open 字段的默认值', async () => {
    useActualRules('identity_misregistration_coaching');
    const decision = await service.check({
      reply: '身份帮你登记成社会人士了',
      toolCalls: [],
      userMessage: '那怎么办',
      memorySnapshot: { sessionFacts: { 'interview.is_student': true } } as never,
    });
    expect(decision).toMatchObject({ decision: 'repair', riskLevel: 'high' });
    expect(decision.violations).toEqual([
      expect.objectContaining({
        type: 'identity_misregistration_coaching',
        severity: 'P0',
        allowFailOpen: true,
      }),
    ]);
  });

  it('历史读取失败时按无历史继续，不引入额外评审路径', async () => {
    shortTerm.readMessages.mockRejectedValue(new Error('redis unavailable'));

    await expect(
      service.check({ reply: '你好，需要帮你看看附近岗位吗？', toolCalls: [], chatId: 'chat-1' }),
    ).resolves.toEqual(expect.objectContaining({ decision: 'pass' }));
    expect(ruleGuard.check).toHaveBeenCalledWith(
      expect.objectContaining({ recentUserTexts: [], recentMessages: [] }),
    );
  });
});
