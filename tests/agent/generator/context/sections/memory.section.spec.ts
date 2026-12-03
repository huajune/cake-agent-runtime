import { createToolContext } from '../../../../helpers/tool-context.fixture';
import { resolveEffectiveActiveBookingJobIds } from '@tools/shared/turn-job-context';
import { MemorySection } from '@agent/generator/context/sections/semantic/memory.section';
import { resolveContactCityHint } from '@agent/generator/preparation/contact-city-hint';
import type { MemoryPromptView } from '@agent/generator/context/sections/semantic/memory.section';
import {
  hasCurrentBookingInformation,
  NO_BOOKING_STATUS_BLOCK,
  renderBookingPrompt,
  visibleBookingEntries,
  projectVisibleBookingOrders,
  type BookingPromptSnapshot,
} from '@agent/generator/context/sections/semantic/memory.section';
import type { RecommendedJobSummary } from '@resolution/job/types';
import { promptModelOf, renderSection } from '../../../../helpers/prompt-model.fixture';

function visibleBookingJobIds(snapshot: BookingPromptSnapshot) {
  return resolveEffectiveActiveBookingJobIds(createToolContext({ archive: projectVisibleBookingOrders(snapshot) }));
}

describe('MemorySection', () => {
  it('无在途时同时显示预约状态和面后对接规则，面后单只供识别岗位', () => {
    const post = {
      workOrderId: 72990,
      jobId: 81234,
      brandName: '肯德基',
      projectName: '城南店',
      jobName: '服务员',
    };
    const snapshot = { state: 'none' as const, recentPostInterviewEntries: [post] };
    const rendered = renderBookingPrompt(snapshot);
    expect(rendered).toContain('[近期已通过/待入职工单]');
    expect(rendered).toContain('肯德基 · 城南店 · 服务员');
    expect(rendered).toContain('request_handoff(reasonCode="onboarding_paperwork")');
    expect(rendered).toContain(NO_BOOKING_STATUS_BLOCK);
    expect(rendered).not.toMatch(/当前预约信息|72990|81234/);
    expect(projectVisibleBookingOrders(snapshot).bookingWorkOrders).toEqual([]);
    expect(visibleBookingJobIds(snapshot)).toEqual([]);
    expect(hasCurrentBookingInformation(snapshot)).toBe(false);
    expect(renderBookingPrompt({ state: 'none' })).toContain('没有任何进行中');
  });
  const renderer = new MemorySection();
  const baseCtx: { memory?: MemoryPromptView } = {};
  const section = {
    build: (input: { memory?: MemoryPromptView }) =>
      renderSection(renderer, promptModelOf({ memory: input.memory })),
    buildBlocks: (input: { memory?: MemoryPromptView }) =>
      renderer.build(promptModelOf({ memory: input.memory })),
  };

  it('renders the adjudicated typed memory view', () => {
    const memory = {
      adjudication: {
        profile: {
          name: {
            value: '张三',
            confidence: 'high',
            source: 'user',
            evidence: '用户提供',
            updatedAt: '2026-09-01T00:00:00.000Z',
          },
        },
        jobIntent: null,
        sessionState: null,
        conflicts: [],
        displayTurnHints: null,
        pendingTurnHintFields: [],
      },
      booking: { state: 'none' },
      realtimeGroups: [{ groupName: '上海餐饮群', city: '上海' }],
      contactBrandAliases: [],
      currentLaborFormIntent: { kind: 'ignore' },
      activeLaborForm: null,
    } as unknown as MemoryPromptView;

    expect(section.build({ ...baseCtx, memory })).toContain('[用户档案]');
    expect(section.build({ ...baseCtx, memory })).toContain('姓名: 张三');
    expect(section.buildBlocks({ ...baseCtx, memory }).map((block) => block.id)).toEqual([
      'candidate-memory',
      'realtime-group-status',
      'booking-context',
    ]);
  });

  it('首轮渲染当前对话提示，后续轮将历史意向和摘要标明为待本次确认', () => {
    const memory = {
      booking: { state: 'none' },
      realtimeGroups: [],
      contactBrandAliases: [],
      currentLaborFormIntent: { kind: 'ignore' },
      activeLaborForm: null,
      adjudication: {
        profile: null,
        jobIntent: null,
        sessionState: null,
        conflicts: [],
        displayTurnHints: null,
        pendingTurnHintFields: [],
      },
    } as unknown as MemoryPromptView;
    const first = section.build({ memory: { ...memory, isOpening: true } });
    expect(first).toContain('[本次对话开场]');
    expect(first).not.toContain('[历史求职意向]');
    expect(first).not.toContain('[最近一次咨询摘要]');
    const followup = section.build({
      memory: {
        ...memory,
        isOpening: false,
        adjudication: {
          ...memory.adjudication,
          jobIntent: {
            city: {
              value: '天津',
              confidence: 'high',
              source: 'archive',
              evidence: '旧会话',
              updatedAt: '2026-09-01',
            },
          },
        },
      },
    });
    expect(followup).not.toContain('[本次对话开场]');
    expect(followup).toContain('[历史求职意向]');
    expect(followup).toContain('天津');
    expect(followup).toContain('未经候选人在本次对话确认');
    expect(followup).not.toContain('[最近一次咨询摘要]');
  });

  it('联系人名称城市线索：有值时只渲染事实，不带行为教学；无值不渲染', () => {
    const memory = {
      adjudication: {
        profile: null,
        jobIntent: null,
        sessionState: null,
        conflicts: [],
        displayTurnHints: null,
        pendingTurnHintFields: [],
      },
      booking: { state: 'none' },
      realtimeGroups: [],
      contactBrandAliases: [],
      contactCityHint: resolveContactCityHint('招聘 佛山', null),
      currentLaborFormIntent: { kind: 'ignore' },
      activeLaborForm: null,
    } as unknown as MemoryPromptView;

    const rendered = section.build({ ...baseCtx, memory });
    expect(rendered).toContain('[企微名称里的城市线索]');
    expect(rendered).toContain(
      '企微显示名称/备注含城市：佛山（来自昵称或运营备注，不是候选人陈述）',
    );
    expect(
      section.build({
        ...baseCtx,
        memory: { ...memory, contactCityHint: resolveContactCityHint('江西KFC', null) },
      }),
    ).not.toContain('城市线索');
  });

  it('should return empty string when memory block is missing', () => {
    expect(section.build(baseCtx)).toBe('');
  });

  it('numbers only the bookings it actually renders（缺展示字段的工单不留空号）', () => {
    const snapshot = {
      state: 'active' as const,
      source: 'active_booking' as const,
      syncing: false,
      entries: [
        // 首个工单字段全缺 → 渲染为空、被跳过；编号必须从「预约 1」开始，
        // 否则模型会看到「预约 2」而追问一个不存在的「预约 1」。
        { workOrder: {} as never },
        {
          workOrder: {
            jobId: 42,
            brandName: '品牌 A',
            storeName: '门店 A',
            jobName: '服务员',
          } as never,
        },
      ],
    };

    const rendered = renderBookingPrompt(snapshot);

    expect(rendered).toContain('预约 1');
    expect(rendered).not.toContain('预约 2');
    expect(visibleBookingEntries(snapshot)).toHaveLength(1);
    expect(visibleBookingJobIds(snapshot)).toEqual([42]);
  });

  it('exposes visible work orders with their source so tools see the same out-of-band orders as the prompt', () => {
    const snapshot = {
      state: 'active' as const,
      source: 'out_of_band' as const,
      syncing: false,
      entries: [
        {
          workOrder: {
            workOrderId: 464227,
            jobId: 529005,
            brandName: '品牌 A',
            storeName: '七宝乐购店',
            jobName: '服务员',
          } as never,
        },
        {
          workOrder: {
            jobId: 43,
            brandName: '品牌 B',
            storeName: '门店 B',
            jobName: '店员',
          } as never,
        },
      ],
    };

    expect(projectVisibleBookingOrders(snapshot).bookingWorkOrders).toEqual([
      expect.objectContaining({ workOrderId: 464227, jobId: 529005, source: 'out_of_band' }),
    ]);
    expect(projectVisibleBookingOrders({ state: 'none' }).bookingWorkOrders).toEqual([]);
  });

  it('同号他人的工单即使也存在于指针快照，工具仍保留归属并排除本人岗位', () => {
    const snapshot = {
      state: 'active' as const, source: 'active_booking' as const, syncing: false,
      entries: [{ ownedByCandidate: false, workOrder: { workOrderId: 77, jobId: 42, jobName: '店员' } as never }],
    };
    expect(projectVisibleBookingOrders(snapshot).bookingWorkOrders).toMatchObject([{workOrderId: 77, ownedByCandidate: false}]);
    expect(visibleBookingJobIds(snapshot)).toEqual([]);
  });

  it('treats a syncing-only snapshot as visible booking information', () => {
    const snapshot = {
      state: 'active' as const,
      source: 'active_booking' as const,
      syncing: true,
      entries: [],
    };

    expect(visibleBookingEntries(snapshot)).toHaveLength(0);
    expect(hasCurrentBookingInformation(snapshot)).toBe(true);
    expect(visibleBookingJobIds(snapshot)).toEqual([]);
  });

  // 以下渲染断言原在 preparation.service.spec 的整链路上，随拆分被删；
  // 文案与 jobId provenance 的口径此前无处守着。
  const bookingSnapshotOf = (
    workOrder: Record<string, unknown>,
    location?: Record<string, unknown>,
  ) =>
    ({
      state: 'active',
      source: 'active_booking',
      syncing: false,
      entries: [{ workOrder, location }],
    }) as never;

  it('renders the interview time plus the expiry and cross-advisor disclosure rules', () => {
    const rendered = renderBookingPrompt(
      bookingSnapshotOf({
        workOrderId: 449822,
        jobId: 520361,
        brandName: '奥乐齐',
        projectName: '1035 银都',
        jobName: '社会兼职',
        currentStatus: '约面待确认',
        signUpTime: '2026-07-14 13:53:49',
        interviewTime: '2026-07-19 13:00:00',
      }),
    );

    expect(rendered).toContain('面试时间: 2026-07-19 13:00:00');
    expect(rendered).toContain('不得声称还在等门店确认时间');
    expect(rendered).toContain('必须先向候选人核实当天是否到场面试');
    expect(rendered).toContain('不得主动插入该预约的状态');
  });

  it('窗口内晚到/早到不算改约；只认明确起止时段，开始时刻不推断结束时刻（2026-10-14 裁定）', () => {
    const rendered = renderBookingPrompt(
      bookingSnapshotOf({
        workOrderId: 467501,
        jobId: 529389,
        brandName: '奥乐齐',
        interviewTime: '2026-09-24 13:30',
      }),
    );

    expect(rendered).toContain('到达时刻仍落在已约面试的时间窗口内时，不算改约');
    expect(rendered).toContain('不调用任何工具、不改约、不转人工');
    expect(rendered).toContain('上方「面试时间」只是开始时刻，不得据此推断结束时刻');
    expect(rendered).toContain('候选人要改到窗口外的时刻或换日期');
    // 规则只渲染一次（多条预约共享）
    expect(rendered.split('不算改约').length - 1).toBe(1);
  });

  it('omits the interview time line when the work order has none（老版本海绵响应容缺）', () => {
    const rendered = renderBookingPrompt(
      bookingSnapshotOf({ workOrderId: 88003, brandName: '瑞幸', currentStatus: '约面待确认' }),
    );

    expect(rendered).toContain('工单号: 88003');
    expect(rendered).not.toContain('面试时间: ');
  });

  it('renders both the store address and the offline interview address', () => {
    const rendered = renderBookingPrompt(
      bookingSnapshotOf(
        {
          workOrderId: 449822,
          jobId: 520361,
          brandName: '成都你六姐',
          currentStatus: '约面待确认',
        },
        {
          storeAddress: '上海东方渔人码头成都你六姐F1楼',
          interviewMethod: '线下面试',
          interviewAddress: '新店开业前在成都你六姐（上海控江旭辉店）面试',
        },
      ),
    );

    expect(rendered).toContain('工作门店地址: 上海东方渔人码头成都你六姐F1楼');
    expect(rendered).toContain('面试地址: 新店开业前在成都你六姐（上海控江旭辉店）面试');
    expect(rendered).toContain('面试形式: 线下面试');
    expect(rendered).toContain('只有明确为线下/到店/现场面试才允许');
  });

  it('keeps a residual offline address out of an online interview', () => {
    const rendered = renderBookingPrompt(
      bookingSnapshotOf(
        { workOrderId: 1, brandName: '瑞幸', currentStatus: '约面待确认' },
        { storeAddress: '上海市某工作门店', interviewMethod: '视频面试' },
      ),
    );

    expect(rendered).toContain('面试形式: 视频面试');
    expect(rendered).not.toContain('面试地址: ');
  });

  it('AI 预约只向主聊提供岗位公开流程，不把工单调度钟点或工作门店地址当候选人通知', () => {
    const snapshot = bookingSnapshotOf(
      { workOrderId: 1, brandName: '瑞幸', interviewTime: '2026-12-02 14:00' },
      {
        interviewMethod: 'AI面试',
        storeAddress: '上海市某工作门店',
        processRemark: '请于12月3日15:30前完成AI面试。',
      },
    );
    const rendered = renderBookingPrompt(snapshot);
    expect(rendered).toContain('登记时段仅用于调度');
    expect(rendered).toContain('12月3日15:30前完成');
    expect(rendered).not.toContain('2026-12-02 14:00');
    expect(rendered).not.toContain('上海市某工作门店');
    expect(projectVisibleBookingOrders(snapshot).bookingWorkOrders[0].interviewTime).toBe('2026-12-02 14:00');
  });

  it('admits a numeric-string jobId into provenance, matching the rendered prompt', () => {
    const snapshot = bookingSnapshotOf({
      workOrderId: 449822,
      jobId: '520361',
      brandName: '奥乐齐',
      currentStatus: '约面待确认',
    });

    expect(renderBookingPrompt(snapshot)).toContain('奥乐齐');
    expect(visibleBookingJobIds(snapshot)).toEqual([520361]);
  });

  describe('岗位记忆的学生身份字段', () => {
    const jobOf = (overrides: Partial<RecommendedJobSummary>): RecommendedJobSummary => ({
      jobId: 529083,
      brandName: '肯德基',
      jobName: '服务员',
      storeName: '上海虹桥店',
      cityName: '上海',
      regionName: '闵行区',
      laborForm: '兼职',
      salaryDesc: null,
      jobCategoryName: null,
      ...overrides,
    });
    const memoryWithPresentedJobs = (jobs: RecommendedJobSummary[]) =>
      ({
        adjudication: {
          profile: null,
          jobIntent: null,
          sessionState: {
            facts: null,
            lastCandidatePool: null,
            presentedJobs: jobs,
            currentFocusJob: null,
            invitedGroups: null,
          },
          conflicts: [],
          displayTurnHints: null,
          pendingTurnHintFields: [],
        },
        booking: { state: 'none' },
        realtimeGroups: [],
        contactBrandAliases: [],
        currentLaborFormIntent: { kind: 'ignore' },
        activeLaborForm: null,
      }) as unknown as MemoryPromptView;

    // 2026-10-09 batch_6ac85778…：「学生不接受学生」被模型读反，零工具答出"这家接受学生"。
    it('字段名与取值分开渲染，不再拼出「学生不接受学生」', () => {
      const rendered = section.build({
        memory: memoryWithPresentedJobs([
          jobOf({ studentRequirement: '不接受学生（仅限社会人士）', studentTier: 'social_only' }),
        ]),
      });

      expect(rendered).toContain('学生身份:不接受学生（仅限社会人士）');
      expect(rendered).not.toContain('学生不接受学生');
    });

    it('缺 studentTier 的历史记录照常渲染旧文案', () => {
      const rendered = section.build({
        memory: memoryWithPresentedJobs([jobOf({ studentRequirement: '不接受学生' })]),
      });

      expect(rendered).toContain('[jobId:529083]');
      expect(rendered).toContain('学生身份:不接受学生');
      expect(rendered).not.toContain('学生不接受学生');
    });
  });

  it('withholds provenance for a work order whose block renders empty', () => {
    // 渲染为空 ⇒ 模型看不到这个岗位 ⇒ 它的 jobId 不能当作出处放行 booking/precheck。
    const snapshot = bookingSnapshotOf({ workOrderId: 1, jobId: 777 });

    expect(renderBookingPrompt(snapshot)).toBe('');
    expect(visibleBookingJobIds(snapshot)).toEqual([]);
  });
});
