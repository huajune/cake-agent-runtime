import { buildRequestHandoffTool } from '@tools/request-handoff.tool';
import { ToolBuildContext } from '@shared-types/tool.types';
import { TOOL_ERROR_TYPES } from '@tools/shared/tool-error-types';
import { createToolContext, mergeToolContext } from '../helpers/tool-context.fixture';

describe('buildRequestHandoffTool', () => {
  const interventionService = { dispatch: jest.fn() };
  const chatSessionService = { getChatHistory: jest.fn() };
  const sessionService = { getSessionState: jest.fn() };
  const longTermService = { getActiveBookings: jest.fn() };
  const handoffRecorder = { record: jest.fn() };

  const mockContext: ToolBuildContext = createToolContext({
    session: {
      userId: 'user-1',
      corpId: 'corp-1',
      sessionId: 'sess-1',
      chatId: 'chat-1',
      botUserId: 'mgr-bob',
      botImId: 'bot-im-1',
      contactName: 'Alice',
    },
  });

  const buildTool = (ctx: ToolBuildContext = mockContext) =>
    buildRequestHandoffTool(
      interventionService as never,
      chatSessionService as never,
      sessionService as never,
      longTermService as never,
      handoffRecorder as never,
    )(ctx);

  beforeEach(() => {
    jest.clearAllMocks();
    chatSessionService.getChatHistory.mockResolvedValue([
      { role: 'user', content: '找不到门店啊', timestamp: 1_700_000_000_000 },
    ]);
    sessionService.getSessionState.mockResolvedValue(null);
    longTermService.getActiveBookings.mockResolvedValue([]);
    handoffRecorder.record.mockResolvedValue(undefined);
    interventionService.dispatch.mockResolvedValue({
      dispatched: true,
      paused: true,
      alerted: true,
    });
  });

  it.each(['interview_result_inquiry', 'human_handoff_request', 'disability_disclosure'] as const)(
    'silently hands off %s without a booking when selected by the loop',
    async (reasonCode) => {
      const tool = buildTool(
        createToolContext({ archive: { bookingWorkOrders: [], recentPostInterviewEntries: [] } }),
      );
      const result = await tool.execute!({ reasonCode, reason: '候选人本轮明确表达' }, {} as never);
      expect(result).toMatchObject({
        dispatched: true,
        shortCircuited: true,
        sideEffect: {
          kind: 'general_handoff',
          source: 'agent_tool',
          reasonCode,
          workOrderId: null,
        },
      });
      expect(interventionService.dispatch).not.toHaveBeenCalled();
    },
  );

  it.each([
    { reasonCode: 'onboarding_paperwork', order: 701, job: 71 },
    { reasonCode: 'modify_appointment', order: null, job: null },
    { reasonCode: 'interview_result_inquiry', order: null, job: null },
    { reasonCode: 'other', order: null, job: null },
  ])('只有入职对接可回填面后工单：$reasonCode', async ({ reasonCode, order, job }) => {
    const ctx = createToolContext({
      archive: { recentPostInterviewEntries: [{ workOrderId: 701, jobId: 71 }] },
    });
    ctx.ledger.recordResolvedWorkOrder({ workOrderId: 701, jobId: 71 });
    // 已进入面后但尚未清理的旧指针仍不得作为在途工单回填。
    longTermService.getActiveBookings.mockResolvedValue([{ work_order_id: 701, job_id: 999 }]);
    const result = await buildTool(ctx).execute!(
      { reasonCode, reason: '请核实' } as never,
      {} as never,
    );
    expect(result).toMatchObject({ sideEffect: { workOrderId: order, jobId: job } });
  });

  it('旧 Redis 工单缺岗位号时只回填真实工单号，不拼接无关焦点岗位', async () => {
    const ctx = createToolContext({
      archive: {
        recentPostInterviewEntries: [{ workOrderId: 701 }],
      },
      ledger: { jobs: { currentFocusJob: { jobId: 999 } as never } },
    });
    const result = await buildTool(ctx).execute!(
      { reasonCode: 'onboarding_paperwork' } as never,
      {} as never,
    );
    expect(result).toMatchObject({ sideEffect: { workOrderId: 701, jobId: null } });
  });

  it('存量调用方无开轮快照时仍可引用本人的在途指针', async () => {
    longTermService.getActiveBookings.mockResolvedValue([{ work_order_id: 712, job_id: 71 }]);
    const result = await buildTool().execute!(
      { reasonCode: 'onboarding_paperwork', reason: '报到' },
      {} as never,
    );
    expect(result).toMatchObject({ sideEffect: { workOrderId: 712, jobId: 71 } });
  });

  it('已装配为空的本人预约视图不会被普通业务转人工重新读取的旧指针覆盖', async () => {
    const ctx = createToolContext({ archive: { bookingWorkOrders: [] } });
    longTermService.getActiveBookings.mockResolvedValue([{ work_order_id: 701, job_id: 71 }]);
    const result = await buildTool(ctx).execute!(
      { reasonCode: 'salary_admin_inquiry', reason: '工资规则' },
      {} as never,
    );
    expect(result).toMatchObject({ sideEffect: { workOrderId: null, jobId: null } });
  });

  it('已核实没有本人单据时，入职卡片也不借用无关的会话焦点岗位', async () => {
    const context = createToolContext({
      archive: { bookingWorkOrders: [] },
      ledger: { jobs: { currentFocusJob: { jobId: 999 } as never } },
    });
    const result = await buildTool(context).execute!(
      { reasonCode: 'onboarding_paperwork', reason: '入职手续' },
      {} as never,
    );
    expect(result).toMatchObject({ sideEffect: { workOrderId: null, jobId: null } });
  });

  it.each([
    { secondJob: 72, focus: undefined, expected: null },
    { secondJob: 72, focus: 71, expected: 701 },
    { secondJob: 71, focus: 71, expected: null },
    { secondJob: 72, focus: 99, expected: null },
  ])(
    '多张面后工单按本轮已核验岗位消歧：$secondJob/$focus',
    async ({ secondJob, focus, expected }) => {
      const ctx = createToolContext({
        archive: {
          recentPostInterviewEntries: [
            { workOrderId: 701, jobId: 71 },
            { workOrderId: 702, jobId: secondJob },
          ],
        },
      });
      if (focus) ctx.ledger.recordAttestedFocusJob({ jobId: focus } as never);
      const result = await buildTool(ctx).execute!(
        { reasonCode: 'onboarding_paperwork' } as never,
        {} as never,
      );
      expect(result).toMatchObject({
        sideEffect: { workOrderId: expected, jobId: expected ? 71 : null },
      });
    },
  );

  it('同岗在途工单优先于面后工单', async () => {
    const ctx = createToolContext({
      archive: {
        recentPostInterviewEntries: [{ workOrderId: 701, jobId: 71 }],
        bookingWorkOrders: [{ workOrderId: 712, jobId: 71, source: 'active_booking' }],
      },
      ledger: { jobs: { currentFocusJob: { jobId: 999 } as never } },
    });
    const result = await buildTool(ctx).execute!(
      { reasonCode: 'onboarding_paperwork' } as never,
      {} as never,
    );
    expect(result).toMatchObject({ sideEffect: { workOrderId: 712, jobId: 71 } });
  });

  it.each([
    { reasonCode: 'salary_admin_inquiry', workOrderId: null },
    { reasonCode: 'onboarding_paperwork', workOrderId: null },
    { reasonCode: 'out_of_band_booking_inquiry', workOrderId: 801 },
    { reasonCode: 'modify_appointment', workOrderId: 801 },
  ] as const)(
    '只有核实预约归属的人工场景才可附共享手机号的单据：$reasonCode',
    async ({ reasonCode, workOrderId }) => {
      const ctx = createToolContext({
        archive: {
          bookingWorkOrders: [
            { workOrderId: 801, jobId: 79, source: 'out_of_band', ownedByCandidate: false },
          ],
        },
      });
      longTermService.getActiveBookings.mockResolvedValue([{ work_order_id: 801, job_id: 79 }]);
      const result = await buildTool(ctx).execute!({ reasonCode, reason: '请核实' }, {} as never);
      expect(result).toMatchObject({
        sideEffect: { workOrderId, jobId: workOrderId == null ? null : 79 },
      });
    },
  );

  it('returns missing_chat_id when chatId and sessionId are both absent', async () => {
    const tool = buildTool(
      mergeToolContext(mockContext, { session: { chatId: undefined, sessionId: '' } }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (tool as any).execute({
      reasonCode: 'cannot_find_store',
      reason: '找不到门店',
    });

    expect(result).toMatchObject({
      dispatched: false,
      errorType: TOOL_ERROR_TYPES.MISSING_CHAT_ID,
    });
    expect(interventionService.dispatch).not.toHaveBeenCalled();
  });

  it('未查到工单的取消/改期请求转人工核实，不推断首次约面或执行取消', async () => {
    longTermService.getActiveBookings.mockResolvedValue([]);

    const tool = buildTool();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (tool as any).execute({
      reasonCode: 'modify_appointment',
      reason: '候选人要求取消真人刚才安排的面试，系统查不到工单',
    });

    expect(result).toMatchObject({
      dispatched: true,
      shortCircuited: true,
      sideEffect: expect.objectContaining({
        workOrderId: null,
        reasonCode: 'modify_appointment',
        reason: expect.stringContaining('需人工先核实预约再处理'),
      }),
    });
    // 工具只返回意图，是否派发仍由统一出口决定。
    expect(handoffRecorder.record).not.toHaveBeenCalled();
    expect(interventionService.dispatch).not.toHaveBeenCalled();
  });

  it('falls back to an out-of-band work order and dispatches handoff instead of restarting first booking', async () => {
    // 生产 chat 6aa215c8ce406a6aeed2ce3d：面试由真人手工登记在另一联系人名下，[当前预约信息]
    // 按手机号带外查到工单 464227；候选人要改期时不能退回首次约面流程自助报时段、重发收资单
    longTermService.getActiveBookings.mockResolvedValue([]);
    const tool = buildTool(
      mergeToolContext(mockContext, {
        archive: {
          bookingWorkOrders: [{ workOrderId: 464227, jobId: 529005, source: 'out_of_band' }],
        },
      }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (tool as any).execute({
      reasonCode: 'modify_appointment',
      reason: '候选人父亲手术需改期到周四或周五',
    });
    expect(result).toMatchObject({
      dispatched: true,
      shortCircuited: true,
      sideEffect: expect.objectContaining({ workOrderId: 464227 }),
    });
    expect(result).not.toMatchObject({ errorType: TOOL_ERROR_TYPES.HANDOFF_NO_BOOKING });
  });

  it('工单查询失败也只能表示待核实，不能否认预约', async () => {
    longTermService.getActiveBookings.mockRejectedValue(new Error('temporary outage'));
    const tool = buildTool(mergeToolContext(mockContext, { archive: { bookingWorkOrders: [] } }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (tool as any).execute({
      reasonCode: 'modify_appointment',
      reason: '想改到明天',
    });
    expect(result).toMatchObject({
      dispatched: true,
      shortCircuited: true,
      sideEffect: expect.objectContaining({ workOrderId: null }),
    });
    expect(result.sideEffect.reason).toContain('需人工先核实预约再处理');
    expect(interventionService.dispatch).not.toHaveBeenCalled();
  });

  it('uses a work order resolved earlier in the same turn when the current contact has no active_booking', async () => {
    longTermService.getActiveBookings.mockResolvedValue([]);
    const tool = buildTool(
      mergeToolContext(mockContext, { ledger: { jobs: { resolvedWorkOrderId: 450643 } } }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (tool as any).execute({
      reasonCode: 'modify_appointment',
      reason: '自助改约提交失败，需要人工处理',
    });

    expect(result).toMatchObject({
      dispatched: true,
      shortCircuited: true,
      sideEffect: expect.objectContaining({ workOrderId: 450643 }),
    });
  });

  it('改约优先用本轮工具核验到的工单与岗位，而不是快照首张', async () => {
    const tool = buildTool(
      mergeToolContext(mockContext, {
        archive: {
          bookingWorkOrders: [
            { workOrderId: 467500, jobId: 200, source: 'active_booking', ownedByCandidate: true },
            { workOrderId: 467501, jobId: 100, source: 'active_booking', ownedByCandidate: true },
          ],
        },
        ledger: {
          jobs: {
            currentFocusJob: { jobId: 300 } as never,
            resolvedWorkOrderId: 467501,
            resolvedJobId: 100,
          },
        },
      }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (tool as any).execute({
      reasonCode: 'modify_appointment',
      reason: '候选人想改到下午',
    });

    expect(result.sideEffect).toEqual(expect.objectContaining({ workOrderId: 467501, jobId: 100 }));
  });

  it('同轮报名后转人工取本人新工单与对应岗位', async () => {
    const ctx = mergeToolContext(mockContext, {
      ledger: { jobs: { currentFocusJob: { jobId: 300 } as never } },
    });
    ctx.ledger.recordConfirmedBooking({ jobId: 200, workOrderId: 8181, ownedByCandidate: true });
    ctx.ledger.recordConfirmedBooking({ jobId: 400, workOrderId: 9191, ownedByCandidate: false });
    const result = await buildTool(ctx).execute!(
      { reasonCode: 'booking_conflict', reason: '门店查不到预约' } as never,
      {} as never,
    );
    expect(result).toMatchObject({ sideEffect: { workOrderId: 8181, jobId: 200 } });
  });

  it('非改约原因码仍以快照工单与焦点岗位为准', async () => {
    const tool = buildTool(
      mergeToolContext(mockContext, {
        archive: {
          bookingWorkOrders: [
            { workOrderId: 467500, jobId: 200, source: 'active_booking', ownedByCandidate: true },
          ],
        },
        ledger: {
          jobs: {
            currentFocusJob: { jobId: 300 } as never,
            resolvedWorkOrderId: 467501,
            resolvedJobId: 100,
          },
        },
      }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (tool as any).execute({
      reasonCode: 'booking_conflict',
      reason: '门店查不到预约',
    });

    expect(result.sideEffect).toEqual(expect.objectContaining({ workOrderId: 467500, jobId: 300 }));
  });

  // jobId 让运营的「岗位数据缺口榜 / 满岗信号榜」能直接定位到该改哪个岗位。
  // 背景：2026-07-30 周报里纯咨询会话 18/27 无法定位岗位，因为底账只有 work_order_id。
  describe('jobId 落底账', () => {
    const focusJob = {
      jobId: 528572,
      brandName: 'M Stand',
      jobName: '店员',
      storeName: '中大天地店',
    };

    it('优先用本轮焦点岗位', async () => {
      const tool = buildTool(
        mergeToolContext(mockContext, {
          archive: { activeBookingJobIds: [999888] },
          ledger: { jobs: { currentFocusJob: focusJob as never } },
        }),
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (tool as any).execute({
        reasonCode: 'salary_admin_inquiry',
        reason: '候选人追问发薪主体，岗位字段没有答案',
        missingJobInfo: ['发薪主体'],
      });

      expect(result.sideEffect).toEqual(expect.objectContaining({ jobId: 528572 }));
    });

    it('无焦点岗位时退回在约岗位', async () => {
      const tool = buildTool(
        mergeToolContext(mockContext, { archive: { activeBookingJobIds: [999888, 777666] } }),
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (tool as any).execute({
        reasonCode: 'booking_conflict',
        reason: '门店查不到预约',
      });

      expect(result.sideEffect).toEqual(expect.objectContaining({ jobId: 999888 }));
    });

    it('两者都没有时落 null，不做兜底猜测', async () => {
      const tool = buildTool();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (tool as any).execute({
        reasonCode: 'other',
        reason: '候选人咨询 B 端合作，超出服务范围',
      });

      expect(result.sideEffect).toEqual(expect.objectContaining({ jobId: null }));
    });
  });

  describe('原因码值域来自权威目录（PRD R5.2 新码）', () => {
    it.each([
      ['store_no_show', '门店/面试官未履约'],
      ['out_of_band_booking_inquiry', '带外预约核实'],
      ['store_hiring_status_check', '门店招聘状态核实'],
      ['duplicate_signup', '重复报名核实'],
      ['employment_affairs', '在职事务'],
      ['personal_pay_attendance', '个人薪资考勤个案'],
      ['platform_operation', '平台操作问题'],
    ])('accepts %s and labels the alert from the catalog', async (reasonCode, label) => {
      const tool = buildTool();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (tool as any).execute({ reasonCode, reason: '候选人原话' });

      expect(result).toMatchObject({ dispatched: true, shortCircuited: true });
      expect(result.sideEffect).toEqual(
        expect.objectContaining({ reasonCode, alertLabel: label, origin: 'agent_tool' }),
      );
    });

    it('description no longer hard-codes the old "15 类" wording and routes the two leak clusters', () => {
      const tool = buildTool() as unknown as { description: string };
      expect(tool.description).not.toContain('15 类');
      expect(tool.description).not.toContain('十五个枚举');
      expect(tool.description).toContain('salary_admin_inquiry 并在 missingJobInfo');
      expect(tool.description).toContain('走 interview_slot_coordination');
      // 场景 12 改为岗位级口径；个案式问法归 personal_pay_attendance
      expect(tool.description).not.toContain('几号发几月工资');
      expect(tool.description).toContain('包括工资到账、工时核对、补卡');
      expect(tool.description).toContain('本人残障披露或相关应聘资格询问走 disability_disclosure');
    });

    it('场景 13 按预检转交只标日期、已过场次或近期没有场次的报名', () => {
      const tool = buildTool() as unknown as { description: string };
      expect(tool.description).toContain('只标日期、场次已过或近期没有可约场次');
      expect(tool.description).toContain('nextAction=interview_time_manual_handoff');
      expect(tool.description).toContain('严禁自行承诺「我会在截止前帮你提交 / 留意来电」');
    });
  });

  it('returns a handoff sideEffect intent for outcome-layer dispatch', async () => {
    longTermService.getActiveBookings.mockResolvedValue([
      { work_order_id: 5001, linked_at: '2026-04-15T00:00:00Z' },
    ]);

    const tool = buildTool();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (tool as any).execute({
      reasonCode: 'cannot_find_store',
      reason: '门店导航错了',
    });

    expect(result.sideEffect).toEqual(
      expect.objectContaining({
        kind: 'general_handoff',
        source: 'agent_tool',
        alertLabel: '找不到门店',
        reasonCode: 'cannot_find_store',
        reason: '门店导航错了',
        workOrderId: 5001,
        botImId: 'bot-im-1',
        recordHandoff: true,
      }),
    );
    expect(handoffRecorder.record).not.toHaveBeenCalled();
    expect(interventionService.dispatch).not.toHaveBeenCalled();
  });

  it('short-circuits and returns general_handoff intent (no onboard/general split anymore)', async () => {
    const tool = buildTool();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (tool as any).execute({
      reasonCode: 'cannot_find_store',
      reason: '候选人反馈导航错',
      actionAdvice: '已发过位置仍无法到店',
    });

    // 工具立即返回短路标记，不等待 dispatch 结果
    expect(result).toMatchObject({ dispatched: true, shortCircuited: true });
    expect(typeof result.instruction).toBe('string');
    expect(result).not.toHaveProperty('paused');
    expect(result).not.toHaveProperty('alerted');

    expect(result.sideEffect).toEqual(
      expect.objectContaining({
        kind: 'general_handoff',
        source: 'agent_tool',
        alertLabel: '找不到门店',
        reason: '候选人反馈导航错',
        actionAdvice: '已发过位置仍无法到店',
        botImId: 'bot-im-1',
        currentMessageContent: '找不到门店啊',
      }),
    );
    expect(interventionService.dispatch).not.toHaveBeenCalled();
    expect(handoffRecorder.record).not.toHaveBeenCalled();
  });

  it('does not call intervention even if the injected dispatcher would reject', async () => {
    interventionService.dispatch.mockRejectedValue(new Error('supabase down'));

    const tool = buildTool();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (tool as any).execute({
      reasonCode: 'cannot_find_store',
      reason: '候选人反馈导航错',
    });

    expect(result).toMatchObject({ dispatched: true, shortCircuited: true });
    expect(result.sideEffect).toEqual(expect.objectContaining({ kind: 'general_handoff' }));
    expect(interventionService.dispatch).not.toHaveBeenCalled();
  });
});
