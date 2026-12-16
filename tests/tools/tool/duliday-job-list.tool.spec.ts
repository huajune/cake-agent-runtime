import { normalizeHealthCertificateState } from '@resolution/candidate/health-certificate-state';
import { scheduledJob, flexibleJob } from '../../helpers/job-schedule.fixture';
import { buildJobListTool, shortenSearchJobName } from '@tools/duliday-job-list.tool';
import { ToolBuildContext } from '@shared-types/tool.types';
import { verifyScheduleCitation } from '@tools/job-list/schedule-evidence';
import { TOOL_ERROR_TYPES } from '@tools/shared/tool-error-types';
import type { TurnLedger } from '@shared-types/turn.types';
import { createToolContext, mergeToolContext } from '../../helpers/tool-context.fixture';
import { testTurnHint, testTurnHints } from '../../helpers/turn-hints.fixture';
import { CollectionFormService } from '@tools/collection/collection-form.service';
import { createForm, type ContractFieldDef } from '@resolution/collection';
import { sessionFactsOf } from '../../helpers/session-facts.fixture';
import { resolveHardConstraintsPromptView } from '@agent/generator/preparation/turn-context-resolver';
import type { CandidateScheduleConstraint } from '@resolution/schedule/types';
import { SpongeResponseContractError } from '@sponge/response-contract.error';

type JobListTestContext = ToolBuildContext & {
  turnId?: string;
  contactName?: string;
  sessionFacts?: ToolBuildContext['archive']['sessionFacts'];
  sessionBrandState?: ToolBuildContext['archive']['sessionBrandState'];
  recalledJobIds?: number[];
  isRecalledJobId?: (jobId: number) => boolean;
  lastJobListQuery?: ToolBuildContext['archive']['lastJobListQuery'];
  recentBrandPool?: string[];
  invitedGroups?: ToolBuildContext['archive']['invitedGroups'];
  activeBookingJobIds?: number[];
  messages?: unknown[];
  corpusBlocks?: ToolBuildContext['turnInput']['corpusBlocks'];
  currentUserMessage?: string;
  currentLaborFormIntent?: ToolBuildContext['turnInput']['currentLaborFormIntent'];
  contactBrandAliases?: string[];
  thresholds?: ToolBuildContext['runtime']['thresholds'];
  turnHints?: TurnLedger['facts']['turnHints'];
  geocodeAnchors?: TurnLedger['geo']['anchors'];
  recordFetchedJobs?: TurnLedger['recordFetchedJobs'];
  recordJobListQuery?: TurnLedger['recordJobListQuery'];
};

describe('buildJobListTool', () => {
  const mockSpongeService = {
    fetchJobs: jest.fn(),
    fetchBrandList: jest.fn(),
  };

  // 入口标准化（§8.2）用的品牌目录：名称与各测试岗位 brandName 对齐（等值过滤），
  // 刻意不带 id（保持"无 ID 时保留标准名走 brandAliasList"的断言口径）。
  const brandCatalog = [
    { name: 'KFC', aliases: [] },
    { name: '肯德基', aliases: [] },
    { name: '大米先生', aliases: [] },
    { name: '成都你六姐', aliases: [] },
    { name: '奥乐齐', aliases: [] },
    { name: '史伟莎', aliases: [] },
  ];

  const mockContext: JobListTestContext = createToolContext({
    session: { userId: 'user-1', corpId: 'corp-1', sessionId: 'sess-1' },
  });

  const normalizeContext = (context: JobListTestContext): ToolBuildContext =>
    mergeToolContext(context, {
      session: {
        ...(context.turnId === undefined ? {} : { turnId: context.turnId }),
        ...(context.contactName === undefined ? {} : { contactName: context.contactName }),
      },
      archive: {
        ...(context.sessionFacts === undefined ? {} : { sessionFacts: context.sessionFacts }),
        ...(context.sessionBrandState === undefined
          ? {}
          : { sessionBrandState: context.sessionBrandState }),
        ...(context.recalledJobIds === undefined ? {} : { recalledJobIds: context.recalledJobIds }),
        ...(context.isRecalledJobId === undefined
          ? {}
          : { isRecalledJobId: context.isRecalledJobId }),
        ...(context.lastJobListQuery === undefined
          ? {}
          : { lastJobListQuery: context.lastJobListQuery }),
        ...(context.recentBrandPool === undefined
          ? {}
          : { recentBrandPool: context.recentBrandPool }),
        ...(context.invitedGroups === undefined ? {} : { invitedGroups: context.invitedGroups }),
        ...(context.activeBookingJobIds === undefined
          ? {}
          : { activeBookingJobIds: context.activeBookingJobIds }),
      },
      turnInput: {
        ...(context.messages === undefined ? {} : { messages: context.messages }),
        ...(context.corpusBlocks === undefined ? {} : { corpusBlocks: context.corpusBlocks }),
        ...(context.currentUserMessage === undefined
          ? {}
          : { currentUserMessage: context.currentUserMessage }),
        ...(context.currentLaborFormIntent === undefined
          ? {}
          : { currentLaborFormIntent: context.currentLaborFormIntent }),
        ...(context.contactBrandAliases === undefined
          ? {}
          : { contactBrandAliases: context.contactBrandAliases }),
      },
      ledger: {
        facts: {
          ...(context.turnHints === undefined ? {} : { turnHints: context.turnHints }),
        },
        geo: {
          ...(context.geocodeAnchors === undefined ? {} : { anchors: context.geocodeAnchors }),
        },
        ...(context.recordFetchedJobs === undefined
          ? {}
          : { recordFetchedJobs: context.recordFetchedJobs }),
        ...(context.recordJobListQuery === undefined
          ? {}
          : { recordJobListQuery: context.recordJobListQuery }),
      },
      runtime: context.thresholds === undefined ? {} : { thresholds: context.thresholds },
    });

  /* eslint-disable @typescript-eslint/no-explicit-any */
  const makeJobData = (overrides: any = {}) => ({
    basicInfo: {
      jobId: 1,
      brandName: 'KFC',
      jobName: '服务员',
      jobNickName: null,
      jobCategoryName: '餐饮',
      laborForm: '全职',
      jobContent: '负责前台服务',
      storeInfo: {
        storeName: '朝阳店',
        storeAddress: '北京市朝阳区xx路',
        storeCityName: '北京',
        storeRegionName: '朝阳区',
      },
      ...overrides.basicInfo,
    },
    jobSalary: overrides.jobSalary ?? null,
    welfare: overrides.welfare ?? null,
    hiringRequirement: overrides.hiringRequirement ?? null,
    workTime: overrides.workTime ?? null,
    interviewProcess: overrides.interviewProcess ?? null,
  });
  /* eslint-enable @typescript-eslint/no-explicit-any */

  const defaultInput = {
    cityNameList: [],
    regionNameList: [],
    brandAliasList: [],
    storeNameList: [],
    jobCategoryList: [],
    brandIdList: [],
    projectNameList: [],
    projectIdList: [],
    jobIdList: [],
    location: undefined as
      | {
          longitude?: number;
          latitude?: number;
          range?: number;
        }
      | undefined,
    responseFormat: ['markdown'] as ('markdown' | 'rawData')[],
    includeBasicInfo: true,
    includeJobSalary: false,
    includeWelfare: false,
    includeHiringRequirement: false,
    includeWorkTime: false,
    includeInterviewProcess: false,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    // mockResolvedValueOnce 队列不会被 clearAllMocks 清掉：早退分支未消费的 once 值会
    // 泄漏进下一个用例，这里统一 reset 后重建默认实现。
    mockSpongeService.fetchJobs.mockReset();
    mockSpongeService.fetchBrandList.mockReset();
    mockSpongeService.fetchBrandList.mockResolvedValue(brandCatalog);
  });
  afterEach(() => jest.useRealTimers());

  /* eslint-disable @typescript-eslint/no-explicit-any */
  const executeTool = async (ctx: JobListTestContext = mockContext, input = defaultInput) => {
    const builder = buildJobListTool(
      mockSpongeService as never,
      { recordEvent: jest.fn() } as never,
      { geocode: jest.fn().mockResolvedValue(null) } as never,
    );
    const builtTool = builder(normalizeContext(ctx));
    return builtTool.execute(input as any, {
      toolCallId: 'test',
      context: {},
      messages: [],
      abortSignal: undefined as any,
    }) as any;
  };
  /* eslint-enable @typescript-eslint/no-explicit-any */

  it('should describe schedule mismatch and multi-job formatting guardrails', () => {
    const builder = buildJobListTool(
      mockSpongeService as never,
      { recordEvent: jest.fn() } as never,
      { geocode: jest.fn().mockResolvedValue(null) } as never,
    );
    const builtTool = builder(mockContext);

    expect(builtTool.description).toContain('purpose=inspect');
    expect(builtTool.description).toContain('仅当本轮需要查岗才收集位置');
    expect(builtTool.description).not.toContain('早开晚结全天时段/05:00-23:00');
    // 2026-08-21 P3-2 首批：展示要求围绕四行卡片铁律收敛，"推荐 2 个及以上岗位时"
    // 旧措辞并入"卡片正文是展示的唯一底盘"条目，多岗分隔约束保留
    expect(builtTool.description).toContain('卡片正文是展示的唯一底盘');
    expect(builtTool.description).toContain('禁止把多个岗位压缩在同一句');
    expect(builtTool.description).toContain('年龄判断必须沿用 precheck 弹性口径');
    expect(builtTool.description).toContain('处于年龄上下限弹性边界时');
    expect(builtTool.description).toContain('用 duliday_interview_precheck 复核，不得直接判无岗');
    // 2026-08-21 P3-2 首批：福利追问条目并入"岗位详情缺字段必须按 jobId 补查（通用规则，含福利追问）"
    expect(builtTool.description).toContain(
      '岗位详情缺字段必须按 jobId 补查（通用规则，含福利追问）',
    );
    expect(builtTool.description).toContain('记忆只用于定位 jobId');
    expect(builtTool.description).toContain('综合薪资的"元/月"');
  });

  it('学生安排口径只住在本工具说明，身份经收资表「社会身份」栏提交（无 candidateIsStudent 入参）', () => {
    const builtTool = buildJobListTool(
      mockSpongeService as never,
      { recordEvent: jest.fn() } as never,
      { geocode: jest.fn().mockResolvedValue(null) } as never,
    )(mockContext);

    expect(builtTool.description).toContain('学生安排只服从岗位数据');
    expect(builtTool.description).toContain('不得按"不限身份"放行');
    expect(builtTool.description).toContain('identity_age_exception');
    expect(builtTool.description).toContain('收资表「社会身份」栏按候选人原话提交');
    expect(builtTool.description).not.toContain('candidateIsStudent');
  });

  it('writes formal and supplemental settlement facts into compact job memory', async () => {
    const recordFetchedJobs = jest.fn().mockResolvedValue(undefined);
    const context: JobListTestContext = { ...mockContext, recordFetchedJobs };
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [
        makeJobData({
          jobSalary: {
            salaryScenarioList: [
              {
                salaryType: '正式',
                salaryPeriod: '日结算',
                payday: '当日结',
                comprehensiveSalary: {
                  minComprehensiveSalary: 2000,
                  maxComprehensiveSalary: 4000,
                  comprehensiveSalaryUnit: '元/月',
                },
              },
              { salaryType: '培训期', salaryPeriod: '月结算', payday: '10号' },
            ],
          },
          welfare: {
            // 海绵福利备注真实字段是 memo（J4，2026-09-20 复核）
            memo: '每天按照20*实际出勤日结，阶梯部分&培训期间费用月结，每月10号发上月差价',
          },
        }),
      ],
      total: 1,
    });

    await executeTool(context, { ...defaultInput, includeJobSalary: true });

    expect(recordFetchedJobs).toHaveBeenCalledWith([
      expect.objectContaining({
        salaryDesc: '2000-4000元/月',
        settlementSummary:
          '正式:日结算（当日结）；培训期:月结算（10号发薪）；基础工资按日结；阶梯差价按月结；培训费用按月结；每月10号发上月差价',
      }),
    ]);
  });

  it('should annotate candidate age boundary results instead of leaving the model to strict-filter ages', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [
        makeJobData({
          basicInfo: {
            jobId: 1,
            brandName: '史伟莎',
            jobName: '消杀员',
            storeInfo: {
              storeName: '长宁店',
              storeAddress: '上海市长宁区xx路',
              storeCityName: '上海',
              storeRegionName: '长宁区',
            },
          },
          hiringRequirement: {
            basicPersonalRequirements: { minAge: 20, maxAge: 50 },
          },
        }),
        makeJobData({
          basicInfo: {
            jobId: 2,
            brandName: '奥乐齐',
            jobName: '理货员',
            storeInfo: {
              storeName: '缤谷广场',
              storeAddress: '上海市长宁区xx路',
              storeCityName: '上海',
              storeRegionName: '长宁区',
            },
          },
          hiringRequirement: {
            basicPersonalRequirements: { minAge: 18, maxAge: 45 },
          },
        }),
      ],
      total: 2,
    });

    const result = await executeTool(
      {
        ...mockContext,
        sessionFacts: {
          interview_info: { age: '52' },
        } as ToolBuildContext['archive']['sessionFacts'],
      },
      {
        ...defaultInput,
        includeHiringRequirement: true,
      },
    );

    expect(result.markdown).toContain('## 候选人年龄筛选提示');
    expect(result.markdown).toContain('boundary 1 个');
    expect(result.markdown).toContain('hard_reject 1 个');
    expect(result.markdown).toContain('hard_reject 岗位默认不得推荐');
    expect(result.markdown).toContain('禁止回复"没有一个接受 52 岁"');
    expect(result.queryMeta.ageScreening).toEqual(
      expect.objectContaining({
        candidateAge: 52,
        counts: expect.objectContaining({
          boundary: 1,
          hard_reject: 1,
        }),
      }),
    );
  });

  it('无 hard_reject 岗位时不注入"默认不得推荐"约束', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [
        makeJobData({
          basicInfo: {
            jobId: 777,
            brandName: '奥乐齐',
            jobName: '理货员',
            storeInfo: {
              storeName: '缤谷广场',
              storeAddress: '上海市长宁区xx路',
              storeCityName: '上海',
              storeRegionName: '长宁区',
            },
          },
          hiringRequirement: {
            basicPersonalRequirements: { minAge: 18, maxAge: 45 },
          },
        }),
      ],
      total: 1,
    });

    const result = await executeTool(
      {
        ...mockContext,
        sessionFacts: {
          interview_info: { age: '20' },
        } as ToolBuildContext['archive']['sessionFacts'],
      },
      {
        ...defaultInput,
        includeHiringRequirement: true,
      },
    );

    expect(result.markdown).toContain('hard_reject 0 个');
    expect(result.markdown).not.toContain('hard_reject 岗位默认不得推荐');
  });

  describe('跨轮重复查询检测（badcase 6a5dc7c4ce406a6aee57bf6d）', () => {
    it('与上一轮签名一致且 turnId 不同时，结果头部注入重复查询提醒', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
      const recorded: Array<{ signature: string }> = [];

      // 第一轮：记录签名
      const firstCtx: JobListTestContext = {
        ...mockContext,
        turnId: 'turn-1',
        recordJobListQuery: (q) => recorded.push(q),
      };
      const first = await executeTool(firstCtx, { ...defaultInput, cityNameList: ['北京'] });
      expect(first.markdown).not.toContain('重复查询提醒');
      expect(first.queryMeta.repeatQuery).toEqual({ repeated: false });
      expect(recorded).toEqual([
        {
          resultCount: 1,
          signature: expect.any(String),
        },
      ]);
      expect(JSON.parse(recorded[0].signature).city).toEqual(['北京']);

      // 第二轮：同参 + 上一轮签名注入 → 提醒
      const secondCtx: JobListTestContext = {
        ...mockContext,
        turnId: 'turn-2',
        lastJobListQuery: { signature: recorded[0].signature, turnId: 'turn-1' },
      };
      const second = await executeTool(secondCtx, { ...defaultInput, cityNameList: ['北京'] });
      expect(second.markdown).toContain('重复查询提醒');
      expect(second.markdown).toContain('真实无岗');
      expect(second.markdown).toContain('不调用 invite_to_group');
      expect(second.queryMeta.repeatQuery).toEqual({ repeated: true, previousTurnId: 'turn-1' });
    });

    it('查询条件有实质差异时不触发提醒', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
      const recorded: Array<{ signature: string }> = [];
      await executeTool(
        { ...mockContext, turnId: 'turn-1', recordJobListQuery: (q) => recorded.push(q) },
        { ...defaultInput, cityNameList: ['北京'], regionNameList: ['朝阳区'] },
      );

      const result = await executeTool(
        {
          ...mockContext,
          turnId: 'turn-2',
          lastJobListQuery: { signature: recorded[0].signature, turnId: 'turn-1' },
        },
        // 去掉区域限制 = 实质扩围
        { ...defaultInput, cityNameList: ['北京'] },
      );
      expect(result.markdown).not.toContain('重复查询提醒');
      expect(result.queryMeta.repeatQuery).toEqual({ repeated: false });
    });

    it('查岗失败写入未知结果，下一轮同参重试不会被当成重复查询', async () => {
      const failed = jest.fn();
      const input = { ...defaultInput, cityNameList: ['北京'] };
      mockSpongeService.fetchJobs.mockRejectedValueOnce(new Error('请求超时'));
      await executeTool({ ...mockContext, recordJobListQuery: failed }, input);
      expect(failed).toHaveBeenCalledWith({ signature: expect.any(String), resultCount: null });

      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
      const retry = await executeTool(
        {
          ...mockContext,
          turnId: 'turn-2',
          lastJobListQuery: { ...failed.mock.calls[0][0], turnId: 'turn-1' },
        },
        input,
      );
      expect(retry.queryMeta.repeatQuery).toEqual({ repeated: false });
    });

    it('同 turnId（Bull 同轮重试）不触发提醒', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
      const recorded: Array<{ signature: string }> = [];
      await executeTool(
        { ...mockContext, turnId: 'turn-1', recordJobListQuery: (q) => recorded.push(q) },
        { ...defaultInput, cityNameList: ['北京'] },
      );

      const result = await executeTool(
        {
          ...mockContext,
          turnId: 'turn-1',
          lastJobListQuery: { signature: recorded[0].signature, turnId: 'turn-1' },
        },
        { ...defaultInput, cityNameList: ['北京'] },
      );
      expect(result.markdown).not.toContain('重复查询提醒');
    });
  });

  it('should return markdown format by default', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [makeJobData()],
      total: 1,
    });

    const result = await executeTool();

    expect(result.markdown).toBeDefined();
    expect(result.markdown).toContain('KFC');
  });

  it.each([
    ['柳州市', false],
    ['上海市', true],
  ] as const)('无岗回执按实际查询城市 %s 提供群库存', async (city, available) => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });
    const groupCities = new Set(['上海']);
    const readGroupCity = jest.spyOn(groupCities, 'has');
    const result = await executeTool(
      {
        ...mockContext,
        runtime: { ...mockContext.runtime, availableGroupCities: groupCities },
      },
      { ...defaultInput, cityNameList: [city] as never },
    );
    expect(result.queryMeta.cityGroupAvailable).toBe(available);
    expect(result.noMatchScript.cityGroupAvailable).toBe(available);
    expect(readGroupCity.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockSpongeService.fetchJobs.mock.invocationCallOrder[0],
    );
    expect(result.noMatchScript.forbiddenActions.join(' ').includes('该城市暂无可用兼职群')).toBe(
      !available,
    );
  });

  it.each([
    [{ longitude: 121.5, latitude: 31.2 }, true],
    [{ longitude: 116.4, latitude: 39.9 }, undefined],
    [undefined, undefined],
  ] as const)('无显式查询城市时只采信与最终查询坐标一致的地理记录', async (location, expected) => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });
    const result = await executeTool(
      {
        ...mockContext,
        geocodeAnchors: [
          {
            longitude: 121.5,
            latitude: 31.2,
            city: '上海市',
            areaName: null,
            areaLevelQuery: false,
          },
        ],
        runtime: { ...mockContext.runtime, availableGroupCities: new Set(['上海']) },
        turnInput: {
          ...mockContext.turnInput,
          geocodeLocationAnchor: {
            city: '上海市',
            districts: [],
            source: 'session_memory',
            evidence: '旧会话城市',
          },
        },
      },
      { ...defaultInput, location, brandAliasList: ['肯德基'] as never },
    );
    expect(result.queryMeta.cityGroupAvailable).toBe(expected);
    expect(result.noMatchScript.cityGroupAvailable).toBe(expected);
  });

  it('查询实际查空时只额外记录匹配坐标的地名', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });
    const recordJobListQuery = jest.fn();
    const coords = { longitude: 121.5, latitude: 31.2 };
    await executeTool(
      {
        ...mockContext,
        recordJobListQuery,
        geocodeAnchors: [
          {
            longitude: 116.4,
            latitude: 39.9,
            areaName: '朝阳区',
            areaLevelQuery: true,
            city: '北京',
          },
          {
            longitude: coords.longitude + 0.001,
            latitude: coords.latitude,
            areaName: '邻近地标',
            areaLevelQuery: false,
            city: '上海',
          },
          {
            ...coords,
            areaName: null,
            referenceText: '陆家嘴',
            areaLevelQuery: false,
            city: '上海',
          },
        ],
      },
      { ...defaultInput, location: coords },
    );
    expect(recordJobListQuery).toHaveBeenCalledWith({
      resultCount: 0,
      signature: expect.any(String),
      areaName: '陆家嘴',
    });
  });

  it('多个相邻地名都在坐标误差内且无精确匹配时，零结果不能作具体地名的证据', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });
    const recordJobListQuery = jest.fn();
    await executeTool(
      {
        ...mockContext,
        recordJobListQuery,
        geocodeAnchors: [
          {
            longitude: 121.501,
            latitude: 31.2,
            areaName: '地点甲',
            areaLevelQuery: false,
            city: '上海',
          },
          {
            longitude: 121.499,
            latitude: 31.2,
            areaName: '地点乙',
            areaLevelQuery: false,
            city: '上海',
          },
        ],
      },
      { ...defaultInput, location: { longitude: 121.5, latitude: 31.2 } },
    );
    expect(recordJobListQuery).toHaveBeenCalledWith({
      signature: expect.any(String),
      resultCount: 0,
    });
  });

  it('should not auto-apply session brand_ids when brandIdList is omitted (model decides)', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [
        makeJobData({
          basicInfo: {
            brandId: 10239,
            brandName: 'Levis',
          },
        }),
      ],
      total: 1,
    });

    const result = await executeTool(
      {
        ...mockContext,
        sessionFacts: {
          interview_info: {},
          preferences: { brand_ids: [10239] },
          reasoning: '',
        } as ToolBuildContext['archive']['sessionFacts'],
      },
      {
        ...defaultInput,
        cityNameList: ['昆明'],
      },
    );

    expect(mockSpongeService.fetchJobs).toHaveBeenCalledWith(
      expect.objectContaining({ brandIdList: [] }),
      undefined,
      expect.any(AbortSignal),
    );
    expect(result.queryMeta.brand.appliedBrandIds).toEqual([]);
  });

  it('does NOT inject contact-remark brand（旧 contact_remark 兜底档已废除，§13 Phase 3.5）', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [makeJobData({ basicInfo: { brandName: 'KFC' } })],
      total: 1,
    });

    const result = await executeTool(
      { ...mockContext, contactBrandAliases: ['KFC'] },
      { ...defaultInput, cityNameList: ['上海'] },
    );

    // 昵称品牌统一在首轮准备阶段经验证后 seed 进 brand_state，工具侧不再存在昵称档
    expect(mockSpongeService.fetchJobs).toHaveBeenCalledWith(
      expect.objectContaining({ brandAliasList: [] }),
      undefined,
      expect.any(AbortSignal),
    );
    expect(result.queryMeta.brand.brandSource).toBe('none');
  });

  it('falls back to SessionBrandState.currentBrand when model passes no brand (badcase recvjFFKcZPsiC)', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [makeJobData({ basicInfo: { brandName: '大米先生' } })],
      total: 1,
    });

    const result = await executeTool(
      {
        ...mockContext,
        sessionBrandState: {
          currentBrand: { canonicalName: '大米先生', brandId: null },
          excludedBrands: [],
        },
      },
      { ...defaultInput, cityNameList: ['南京'] },
    );

    expect(mockSpongeService.fetchJobs).toHaveBeenCalledWith(
      expect.objectContaining({ brandAliasList: ['大米先生'] }),
      undefined,
      expect.any(AbortSignal),
    );
    expect(result.queryMeta.brand.brandSource).toBe('session_state');
    expect(result.queryMeta.brand.filterMode).toBe('enforce');
  });

  it('discloses the session-fallback brand and the clear escape hatch in the result（§8.1 知情披露）', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [makeJobData({ basicInfo: { brandName: '大米先生' } })],
      total: 1,
    });

    const result = await executeTool(
      {
        ...mockContext,
        sessionBrandState: {
          currentBrand: { canonicalName: '大米先生', brandId: null },
          excludedBrands: [],
        },
      },
      { ...defaultInput, cityNameList: ['南京'] },
    );

    expect(result.brandFilterNotice).toContain('大米先生');
    expect(result.brandFilterNotice).toContain("brandFilterMode='clear'");
    expect(result.markdown).toContain('大米先生');
  });

  it('excludedBrands 不经兜底回流；filterMode=clear 时不触发任何兜底', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [makeJobData({ basicInfo: { brandName: 'KFC' } })],
      total: 1,
    });

    const result = await executeTool(
      {
        ...mockContext,
        sessionBrandState: {
          currentBrand: { canonicalName: '大米先生', brandId: null },
          excludedBrands: [{ canonicalName: '肯德基', brandId: null }],
        },
      },
      { ...defaultInput, cityNameList: ['上海'], brandFilterMode: 'clear' } as never,
    );

    expect(mockSpongeService.fetchJobs).toHaveBeenCalledWith(
      expect.objectContaining({ brandAliasList: [], brandIdList: [] }),
      undefined,
      expect.any(AbortSignal),
    );
    expect(result.queryMeta.brand.filterMode).toBe('clear');
    expect(result.queryMeta.brand.brandSource).toBe('none');
  });

  it('should NOT override an explicitly passed brand with the session brand', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [makeJobData({ basicInfo: { brandName: 'KFC' } })],
      total: 1,
    });

    const result = await executeTool(
      {
        ...mockContext,
        sessionBrandState: {
          currentBrand: { canonicalName: '大米先生', brandId: null },
          excludedBrands: [],
        },
      },
      { ...defaultInput, cityNameList: ['上海'], brandAliasList: ['KFC'] },
    );

    expect(mockSpongeService.fetchJobs).toHaveBeenCalledWith(
      expect.objectContaining({ brandAliasList: ['KFC'] }),
      undefined,
      expect.any(AbortSignal),
    );
    expect(result.queryMeta.brand.brandSource).toBe('model_input');
  });

  it('剥离泛化统称"店员"，排序信号与披露都不受污染（badcase 6a66d888 同源防线）', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [
        makeJobData({
          basicInfo: {
            jobId: 1,
            brandName: '果蔬好',
            jobName: '果蔬好-天津乐提港店-收银员-小时工',
          },
        }),
      ],
      total: 1,
    });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: ['天津'],
      jobCategoryList: ['店员'],
    });

    // jobCategoryList 已彻底不下传 API（本地软排序信号）
    expect(mockSpongeService.fetchJobs.mock.calls[0][0]).not.toHaveProperty('jobCategoryList');
    // 观测：被剥离的泛化词落在 queryMeta 上，供排障对账
    expect(result.queryMeta.jobCategoryUmbrellaStripped).toEqual(['店员']);
    // "店员"剥离后无剩余关键词：不触发排序也不注入"无明确匹配工种"披露，避免误导模型说"没有店员岗"
    expect(result.queryMeta.jobCategoryRank).toBeNull();
    // 结果非空：候选人拿到该品牌在招岗位，而非"查无"
    expect(result.resultCount).toBe(1);
  });

  it('rejects unverified brand inputs（Gattouzo 昵称臆造 → rejected，不查询不静默放行）', async () => {
    const result = await executeTool(
      {
        ...mockContext,
        contactName: 'Gattouzo',
        currentUserMessage: '[位置分享] 上海松江',
      },
      { ...defaultInput, cityNameList: ['上海'], brandAliasList: ['Gattouzo'] },
    );

    // 全部入参未过目录验证：不发起查询（防跨品牌乱推），结构化披露 rejected
    expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_BRAND_NO_PROVENANCE);
    expect(result.queryMeta.brand.rejected).toEqual([{ input: 'Gattouzo', reason: 'unmatched' }]);
    // 联系人昵称不是候选人点名的品牌，不能替模型臆造的品牌生成没合作话术。
    expect(result.brandNotPartneredScript).toBeUndefined();
    expect(result.noMatchScript).toBeUndefined();
  });

  it('unknown brand stays rejected even when the candidate explicitly names it（查不到就不猜，§6.2）', async () => {
    const result = await executeTool(
      {
        ...mockContext,
        contactName: 'Gattouzo',
        currentUserMessage: 'Gattouzo 还招人吗',
      },
      { ...defaultInput, cityNameList: ['上海'], brandAliasList: ['Gattouzo'] },
    );

    expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
    expect(result.queryMeta.brand.rejected[0].reason).toBe('unmatched');
  });

  it('empty brand list + enforce/exclude 是矛盾组合，报错引导补品牌或改 mode（§8.1）', async () => {
    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: ['上海'],
      brandFilterMode: 'enforce',
    } as never);

    expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_BRAND_MODE_CONFLICT);
  });

  it('exclude mode 本地剔除指定品牌（上游无品牌排除参数，§8.1）', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [
        makeJobData({ basicInfo: { jobId: 1, brandName: '肯德基' } }),
        makeJobData({ basicInfo: { jobId: 2, brandName: '大米先生' } }),
      ],
      total: 2,
    });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: ['上海'],
      brandAliasList: ['肯德基'],
      brandFilterMode: 'exclude',
    } as never);

    // 查询本身不带品牌条件，召回后本地剔除
    expect(mockSpongeService.fetchJobs).toHaveBeenCalledWith(
      expect.objectContaining({ brandAliasList: [], brandIdList: [] }),
      undefined,
      expect.any(AbortSignal),
    );
    expect(result.resultCount).toBe(1);
    expect(result.queryMeta.brand.filterMode).toBe('exclude');
    expect(result.queryMeta.brand.appliedCanonicalNames).toEqual(['肯德基']);
    expect(result.markdown).toContain('大米先生');
    expect(result.markdown).not.toContain('肯德基');
  });

  it('exclude mode 全部过滤为空时不把排除品牌说成“没查到该品牌”', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [makeJobData({ basicInfo: { jobId: 1, brandName: '肯德基' } })],
      total: 1,
    });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: ['上海'],
      brandAliasList: ['肯德基'],
      brandFilterMode: 'exclude',
    } as never);

    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
    expect(result.noMatchScript.querySummary).not.toContain('肯德基');
    expect(result.noMatchScript.candidateMessage).not.toContain('肯德基');
    expect(result.queryMeta.brand).toMatchObject({
      filterMode: 'exclude',
      appliedCanonicalNames: ['肯德基'],
    });
  });

  it('exclude mode 距离过滤为空时不把排除品牌写进无结果话术', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({
      jobs: [
        makeJobData({
          basicInfo: {
            jobId: 2,
            brandName: '大米先生',
            storeInfo: {
              storeName: '远距离店',
              storeAddress: '北京市朝阳区xx路',
              storeCityName: '北京',
              storeRegionName: '朝阳区',
              latitude: 39.9,
              longitude: 116.4,
            },
          },
        }),
      ],
      total: 1,
    });
    const contextWithThreshold: JobListTestContext = {
      ...mockContext,
      thresholds: [
        {
          flag: 'max_recommend_distance_km',
          label: '推荐距离上限',
          rule: '仅推荐距离范围内门店',
          max: 3,
          unit: 'km',
        },
      ],
    };

    const result = await executeTool(contextWithThreshold, {
      ...defaultInput,
      cityNameList: ['北京'],
      brandAliasList: ['肯德基'],
      brandFilterMode: 'exclude',
      location: { latitude: 31.23, longitude: 121.47 },
    } as never);

    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
    expect(result.noMatchScript.querySummary).not.toContain('肯德基');
    expect(result.noMatchScript.candidateMessage).not.toContain('肯德基');
  });

  it('should return error when no jobs found', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });

    const result = await executeTool();

    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
    expect(result.noMatchScript.nextAction).toBe('wait_for_inventory');
    expect(result._replyInstruction).toContain('不得调用 invite_to_group');
  });

  it('does not infer recommendation dissatisfaction from message regex history', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
    const messages = [
      {
        role: 'assistant',
        content: '推荐肯德基 A 店岗位，薪资 22 元/小时，班次 09:00-18:00',
      },
      { role: 'user', content: '这家太远了，不合适' },
      {
        role: 'assistant',
        content: '再看瑞幸 B 店岗位，薪资 21 元/小时，班次 12:00-20:00',
      },
      { role: 'user', content: '时间也不行，换别的吧' },
    ];

    const result = await executeTool({ ...mockContext, messages });

    expect(result.errorType).toBeUndefined();
    expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(1);
  });

  it('closes job queries after the candidate was already invited to a group', async () => {
    const result = await executeTool({
      ...mockContext,
      invitedGroups: [
        {
          groupName: '上海餐饮兼职群',
          city: '上海',
          industry: '餐饮',
          invitedAt: '2026-08-20T09:00:00.000Z',
        },
      ],
    });

    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_GROUP_HANDOFF_COMPLETE);
    expect(result.noMatchScript.nextAction).toBe('group_handoff_complete');
    expect(result.noMatchScript.candidateMessage).toContain('上海餐饮兼职群');
    expect(result._replyInstruction).toContain('不得继续查询、推荐岗位或询问其他区域');
    expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
  });

  it.each(['archived', 'same_turn'])(
    '按已预约岗位 ID 重查（%s），保留拉群后查询豁免与候选池隔离',
    async (source) => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
      const recordFetchedJobs = jest.fn();
      const result = await executeTool(
        {
          ...createToolContext({
            ledger: {
              jobs: {
                confirmedBookings:
                  source === 'same_turn' ? [{ jobId: 528697, ownedByCandidate: true }] : [],
              },
            },
          }),
          invitedGroups: [
            {
              groupName: '上海餐饮兼职群',
              city: '上海',
              industry: '餐饮',
              invitedAt: '2026-08-20T09:00:00.000Z',
            },
          ],
          activeBookingJobIds: source === 'archived' ? [528697] : [],
          isRecalledJobId: (jobId: number) => jobId === 528697,
          currentUserMessage: '我约的那个岗位工资怎么算的',
          recordFetchedJobs,
        },
        { ...defaultInput, jobIdList: [528697] },
      );

      expect(result.errorType).toBeUndefined();
      expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toEqual(
        expect.objectContaining({ jobIdList: [528697], onlySignableJobs: false }),
      );
      expect(result.bookedJobLookupNote).toContain('不得据此推荐、不得再次报名');
      expect(recordFetchedJobs).not.toHaveBeenCalled();
    },
  );

  it('jobIdList 混入未预约岗位时不按已预约重查：仍走原闸门与默认 onlySignableJobs', async () => {
    const result = await executeTool(
      {
        ...mockContext,
        invitedGroups: [
          {
            groupName: '上海餐饮兼职群',
            city: '上海',
            industry: '餐饮',
            invitedAt: '2026-08-20T09:00:00.000Z',
          },
        ],
        activeBookingJobIds: [528697],
        isRecalledJobId: (jobId: number) => jobId === 528697 || jobId === 1,
      },
      { ...defaultInput, jobIdList: [528697, 1] },
    );
    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_GROUP_HANDOFF_COMPLETE);
    expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
  });

  it('allows a candidate-initiated store detail query after group handoff', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });

    const result = await executeTool(
      {
        ...mockContext,
        currentUserMessage: '朝阳店入职有什么要求吗',
        invitedGroups: [
          {
            groupName: '北京餐饮兼职群',
            city: '北京',
            industry: '餐饮',
            invitedAt: '2026-09-03T05:00:00.000Z',
          },
        ],
      },
      {
        ...defaultInput,
        cityNameList: ['北京'],
        brandAliasList: ['KFC'],
        searchJobName: '朝阳店',
        includeHiringRequirement: true,
      } as never,
    );

    expect(result.errorType).toBeUndefined();
    expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(1);
  });

  it('blocks a post-handoff lookup when its store selector is not grounded in the candidate message', async () => {
    const result = await executeTool(
      {
        ...mockContext,
        currentUserMessage: '谢谢，我知道了',
        invitedGroups: [
          {
            groupName: '北京餐饮兼职群',
            city: '北京',
            industry: '餐饮',
            invitedAt: '2026-09-03T05:00:00.000Z',
          },
        ],
      },
      {
        ...defaultInput,
        cityNameList: ['北京'],
        brandAliasList: ['KFC'],
        searchJobName: '朝阳店',
      } as never,
    );

    expect(result.errorType).toBe('job_list.group_handoff_complete');
    expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
  });

  it('裸门店查询缺城市与坐标时被前置门禁拦下，不盲目发起无城市查询', async () => {
    const ctx = createToolContext({
      turnInput: { currentUserMessage: '龙华店\n兼职什么时间可以？' },
    });
    const result = await executeTool(ctx, {
      ...defaultInput,
      storeNameList: ['龙华店'],
    } as typeof defaultInput);
    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_MISSING_CITY_CONTEXT);
    expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
  });

  it('已确认城市时按已锚定城市查店并清除跨城旧坐标；路名店（如南京路店）不被前缀误判覆盖城市', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
    const szCtx = createToolContext({
      archive: { confirmedCity: '深圳' },
      turnInput: { currentUserMessage: '龙华店' },
    });
    await executeTool(szCtx, {
      ...defaultInput,
      cityNameList: ['上海'],
      location: { longitude: 121.4, latitude: 31.2 },
      searchJobName: '龙华',
    } as typeof defaultInput);
    expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toMatchObject({
      cityNameList: ['深圳'],
      searchJobName: '龙华',
    });
    expect(mockSpongeService.fetchJobs.mock.calls[0][0].location).toBeUndefined();

    mockSpongeService.fetchJobs.mockClear();
    const shCtx = createToolContext({
      archive: { confirmedCity: '上海' },
      turnInput: { currentUserMessage: '南京路店还招吗' },
    });
    const shLocation = { longitude: 121.47, latitude: 31.23 };
    await executeTool(shCtx, {
      ...defaultInput,
      cityNameList: ['上海'],
      location: shLocation,
      searchJobName: '南京路',
    } as typeof defaultInput);
    expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toMatchObject({
      cityNameList: ['上海'],
      location: shLocation,
      searchJobName: '南京路',
    });
  });

  it.each([true, false])(
    '昵称与本人原话同为上海，包住或门店搜索取上海（包住 %s）',
    async (accommodation) => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });
      const ctx = createToolContext({
        session: { contactName: '上海' },
        archive: { confirmedCity: '北京' },
        turnInput: { currentUserMessage: '上海' },
      });
      await executeTool(ctx, {
        ...defaultInput,
        ...(accommodation ? { requireAccommodation: true } : { storeNameList: ['龙华店'] }),
      } as typeof defaultInput);
      expect(mockSpongeService.fetchJobs.mock.calls[0][0].cityNameList).toEqual(['上海']);
    },
  );

  it.each([
    ['北京和上海都看看', '北京'],
    ['上饶市或三明市都可以', '上饶'],
  ])('本轮说「%s」时，高置信提示、账本和归档均不能替候选人选定门店城市', async (quote, city) => {
    const ctx = createToolContext({
      archive: { confirmedCity: '广州' },
      ledger: {
        facts: { turnHints: testTurnHints(testTurnHint('preferences.city', city, quote)) },
      },
      turnInput: { currentUserMessage: quote },
    });
    ctx.ledger.recordCityAttestation({
      city: '深圳',
      evidence: '本轮高德',
      source: 'geocode_unique',
    });
    const result = await executeTool(ctx, {
      ...defaultInput,
      storeNameList: ['人民路店'],
    } as typeof defaultInput);
    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_MISSING_CITY_CONTEXT);
    expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
  });

  it.each([
    '附近的店',
    '换一家店',
    '还有别的店吗？',
    '不想去龙华店',
    '包住的店',
  ])('自然语言 %s 绝不触发旧版门店正则误拦截，完整保留正常查岗参数', async (message) => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
    const context = createToolContext({ turnInput: { currentUserMessage: message } });
    await executeTool(context, {
      ...defaultInput,
      cityNameList: ['南京'],
      searchJobName: '滨江',
    } as typeof defaultInput);
    expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toMatchObject({
      cityNameList: ['南京'],
      searchJobName: '滨江',
    });
  });

  it.each([
    ['深圳市龙华店', '深圳'],
    ['我在嘉定\n龙华店', '上海'],
    ['张江\n龙华店', '上海'],
  ])('经 geo 唯一真相源从原话 %s 的明示城市、唯一区县或地标补齐门店查询城市', async (message, city) => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
    await executeTool(createToolContext({ turnInput: { currentUserMessage: message } }), {
      ...defaultInput,
      searchJobName: '龙华',
    } as typeof defaultInput);
    expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toMatchObject({
      cityNameList: [city],
      searchJobName: '龙华',
    });
  });

  it('单句改城（如不是上海，是深圳的龙华店）不把首个命中城市当唯一真相覆盖已落地的目标城市与坐标', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
    const szLocation = { longitude: 114.03, latitude: 22.65 };
    const ctx = createToolContext({
      archive: { confirmedCity: '上海' },
      turnInput: { currentUserMessage: '不是上海，是深圳的龙华店' },
    });
    await executeTool(ctx, {
      ...defaultInput,
      cityNameList: ['深圳'],
      location: szLocation,
      searchJobName: '龙华',
    } as typeof defaultInput);
    expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toMatchObject({
      cityNameList: ['深圳'],
      location: szLocation,
      searchJobName: '龙华',
    });

    mockSpongeService.fetchJobs.mockClear();
    const conflictCtx = createToolContext({
      turnInput: { currentUserMessage: '不是上海，是北京的朝阳店' },
    });
    const missingRes = await executeTool(conflictCtx, {
      ...defaultInput,
      storeNameList: ['朝阳店'],
    } as typeof defaultInput);
    expect(missingRes.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_MISSING_CITY_CONTEXT);
    expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
  });

  it('肯德基龙华店保留已传城市、坐标和精确查询词，有品牌也能按关键词搜', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
    const context = createToolContext({ turnInput: { currentUserMessage: '肯德基龙华店' } });
    const location = { longitude: 114.06, latitude: 22.55 };
    await executeTool(context, {
      ...defaultInput,
      cityNameList: ['深圳'],
      location,
      searchJobName: '龙华',
    } as typeof defaultInput);
    expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toMatchObject({
      cityNameList: ['深圳'],
      location,
      searchJobName: '龙华',
    });
  });

  it.each([false, true])(
    '地理工具确权可用于门店查询，全国未锚定搜索保持待确认 %s',
    async (nationwideSearch) => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
      const context = createToolContext({ turnInput: { currentUserMessage: '龙华店' } });
      context.ledger.recordCityAttestation({
        city: '深圳',
        source: 'geocode_unique',
        evidence: '地理工具',
        nationwideSearch,
      });
      const tool = buildJobListTool(
        mockSpongeService as never,
        { recordEvent: jest.fn() } as never,
        { geocode: jest.fn() } as never,
      )(context);
      const result = (await tool.execute!(
        { ...defaultInput, storeNameList: ['龙华店'] } as never,
        { toolCallId: 'store', messages: [] } as never,
      )) as Record<string, unknown>;
      if (nationwideSearch) {
        expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_MISSING_CITY_CONTEXT);
        expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
      } else {
        expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toMatchObject({
          cityNameList: ['深圳'],
          storeNameList: ['龙华店'],
        });
      }
    },
  );

  it('本轮截图的岗位标题与品牌目录不符时返回一次保留城市的岗位名查询，发布方不能生成该建议', async () => {
    for (const key of ['job_title', 'publisher'] as const) {
      const ctx = createToolContext({
        archive: { confirmedCity: '南京' },
        turnInput: { currentUserMessage: '这张图的岗位还招吗？' },
      });
      ctx.ledger.recordVisualFacts(
        {
          kind: 'job_posting',
          degraded: false,
          rawDescription: '三立方兼职',
          fields: [{ key, value: '三立方兼职', ownership: 'publisher' }],
        },
        { messageId: 'fixture-ad' },
      );
      const built = buildJobListTool(
        mockSpongeService as never,
        { recordEvent: jest.fn() } as never,
        { geocode: jest.fn() } as never,
      )(ctx);
      const run = (input: Record<string, unknown>) =>
        built.execute!(
          input as never,
          { toolCallId: 'picture', messages: [] } as never,
        ) as ReturnType<typeof executeTool>;
      const result = await run({ ...defaultInput, brandAliasList: ['三立方'] });
      if (key === 'publisher') {
        expect(result.suggestedQuery).toBeUndefined();
        expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_BRAND_NO_PROVENANCE);
      } else {
        expect(result.suggestedQuery).toEqual({
          brandFilterMode: 'clear',
          searchJobName: '三立方',
          cityNameList: ['南京'],
        });
        expect(result.noMatchScript).toBeUndefined();
        expect(result.brandNotPartneredScript).toBeUndefined();
        mockSpongeService.fetchJobs.mockResolvedValue({
          jobs: [makeJobData({ basicInfo: { jobName: '三立方兼职', brandName: '三立方' } })],
          total: 1,
        });
        const found = await run({ ...defaultInput, ...result.suggestedQuery });
        expect(found.resultCount).toBe(1);
        expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toMatchObject({
          searchJobName: '三立方',
          cityNameList: ['南京'],
        });
      }
    }
  });

  it.each(['query', 'picture', 'ledger'] as const)(
    '跨轮招聘图按标题内的品牌词补查并使用 %s 城市',
    async (source) => {
      const sheet = {
        kind: 'job_posting' as const,
        degraded: false,
        rawDescription: '岗位海报',
        fields: [
          {
            key: 'job_title' as const,
            value: '三立方门店服务员兼职',
            ownership: 'publisher' as const,
          },
          ...(source === 'picture'
            ? [{ key: 'city' as const, value: '南京市', ownership: 'publisher' as const }]
            : []),
        ],
      };
      const ctx = createToolContext({
        archive: { confirmedCity: '苏州' },
        turnInput: {
          currentUserMessage: '上次看的还招吗？',
        },
        ledger: {
          initialVisualFacts: [
            { messageId: 'prior-image', content: '较早的岗位截图', sheet },
            {
              messageId: 'other-job', content: '另一张岗位截图',
              sheet: {
                kind: 'job_posting', degraded: false, rawDescription: '无关岗位',
                fields: [
                  { key: 'job_title', value: '仓库管理员', ownership: 'publisher' },
                  { key: 'city', value: '北京市', ownership: 'publisher' },
                ],
              },
            },
          ],
        },
      });
      if (source === 'ledger')
        ctx.ledger.recordCityAttestation({
          city: '南京',
          source: 'location_share',
          evidence: '分享位置',
        });
      const tool = buildJobListTool(
        mockSpongeService as never,
        { recordEvent: jest.fn() } as never,
        { geocode: jest.fn() } as never,
      )(ctx);
      const result = await tool.execute!(
        {
          ...defaultInput,
          cityNameList: source === 'query' ? ['南京'] : [],
          brandAliasList: ['三立方'],
        } as never,
        { toolCallId: 'history-picture', messages: [] } as never,
      );
      expect(result).toMatchObject({
        suggestedQuery: {
          searchJobName: '三立方',
          brandFilterMode: 'clear',
          cityNameList: ['南京'],
        },
      });
      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();

      if (source === 'picture') {
        mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
        await tool.execute!(
          {
            ...defaultInput,
            brandFilterMode: 'clear',
            searchJobName: '三立方',
            cityNameList: ['南京'],
          } as never,
          { toolCallId: 'history-picture-retry', messages: [] } as never,
        );
        expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(1);
        expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toMatchObject({
          cityNameList: ['南京'],
          searchJobName: '三立方',
        });

        mockSpongeService.fetchJobs.mockClear();
        await tool.execute!(
          {
            ...defaultInput,
            brandFilterMode: 'clear',
            searchJobName: '南京路',
            cityNameList: ['南京'],
          } as never,
          { toolCallId: 'unrelated-store-with-stale-picture', messages: [] } as never,
        );
        expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toMatchObject({
          cityNameList: ['苏州'],
          searchJobName: '南京路',
        });
      }
    },
  );

  it('should block region-only queries when city is missing', async () => {
    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: [],
      regionNameList: ['徐汇'],
    });

    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_MISSING_CITY_CONTEXT);
    expect(result._replyInstruction).toContain('城市');
    expect(result._replyInstruction).not.toMatch(/上海|北京|杭州|成都/);
    expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
  });

  it('should block store-only queries when city and coordinates are missing', async () => {
    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: [],
      storeNameList: ['人民广场店'],
    });

    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_MISSING_CITY_CONTEXT);
    expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
  });

  it('should allow region queries when coordinates are provided', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: [],
      regionNameList: ['徐汇'],
      location: { longitude: 121.45, latitude: 31.18 },
    });

    expect(result.errorType).not.toBe(TOOL_ERROR_TYPES.JOB_LIST_MISSING_CITY_CONTEXT);
    expect(mockSpongeService.fetchJobs).toHaveBeenCalled();
  });

  it('should derive location.range from max_recommend_distance_km when caller omits range', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
    const ctx: JobListTestContext = {
      ...mockContext,
      thresholds: [
        {
          flag: 'max_recommend_distance_km',
          label: '推荐距离上限',
          rule: '仅推荐距离范围内门店',
          max: 10,
          unit: 'km',
        },
      ],
    };

    await executeTool(ctx, {
      ...defaultInput,
      cityNameList: ['上海'],
      location: { longitude: 121.46, latitude: 31.18 },
    });

    expect(mockSpongeService.fetchJobs).toHaveBeenCalledWith(
      expect.objectContaining({
        location: { longitude: 121.46, latitude: 31.18, range: 10000 },
      }),
      undefined,
      expect.any(AbortSignal),
    );
  });

  it('should keep explicit location.range untouched even when threshold exists', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
    const ctx: JobListTestContext = {
      ...mockContext,
      thresholds: [
        {
          flag: 'max_recommend_distance_km',
          label: '推荐距离上限',
          rule: '仅推荐距离范围内门店',
          max: 10,
          unit: 'km',
        },
      ],
    };

    await executeTool(ctx, {
      ...defaultInput,
      cityNameList: ['上海'],
      location: { longitude: 121.46, latitude: 31.18, range: 3000 },
    });

    expect(mockSpongeService.fetchJobs).toHaveBeenCalledWith(
      expect.objectContaining({
        location: { longitude: 121.46, latitude: 31.18, range: 3000 },
      }),
      undefined,
      expect.any(AbortSignal),
    );
  });

  describe('searchJobName 全名查空的简名重试（badcase o33c79xe 乐高乐园→乐高）', () => {
    it('shortenSearchJobName 剥通用后缀或取词头', () => {
      expect(shortenSearchJobName('乐高乐园')).toBe('乐高');
      expect(shortenSearchJobName('长泰广场')).toBe('长泰');
      expect(shortenSearchJobName('万辉国际大厦')).toBe('万辉国际');
      expect(shortenSearchJobName('哈根达斯')).toBe('哈根');
      expect(shortenSearchJobName('乐高')).toBeNull();
      expect(shortenSearchJobName('店')).toBeNull();
    });

    it('全名 0 条 → 按简名重试命中并披露 searchNameShortened', async () => {
      mockSpongeService.fetchJobs
        .mockResolvedValueOnce({ jobs: [], total: 0 })
        .mockResolvedValueOnce({
          jobs: [makeJobData({ basicInfo: { jobId: 77, jobName: '乐高-金山-服务员-小时工' } })],
          total: 1,
        });

      const result = await executeTool(mockContext, {
        ...defaultInput,
        cityNameList: ['上海'],
        searchJobName: '乐高乐园',
      } as typeof defaultInput);

      expect(mockSpongeService.fetchJobs).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ searchJobName: '乐高' }),
        undefined,
        expect.any(AbortSignal),
      );
      expect(result.queryMeta.searchNameShortened).toEqual({ from: '乐高乐园', to: '乐高' });
      expect(String(result.queryMeta.searchNameShortenedInstruction)).toContain('核对');
    });
  });

  describe('requireAccommodation：包住诉求解除距离锚 + 住宿福利筛（badcase 9d0o1dfi）', () => {
    const thresholds = [
      {
        flag: 'max_recommend_distance_km',
        label: '推荐距离上限',
        rule: '仅推荐距离范围内门店',
        max: 10,
        unit: 'km',
      },
    ];
    // 用户坐标 (121.0, 31.0)；纬度 +0.45° ≈ 50km 远
    const userCoords = { longitude: 121.0, latitude: 31.0 };
    const makeAccommodationJob = (
      id: number,
      latitude: number,
      accommodation: string | null,
      accommodationAllowance?: number,
    ) =>
      makeJobData({
        basicInfo: {
          jobId: id,
          brandName: 'KFC',
          storeInfo: {
            storeId: id,
            storeName: `门店${id}`,
            storeAddress: `上海市测试路${id}号`,
            storeCityName: '上海',
            storeRegionName: '浦东新区',
            latitude,
            longitude: 121.0,
          },
        },
        welfare: {
          accommodation,
          ...(accommodationAllowance != null ? { accommodationAllowance } : {}),
        },
      });

    it('全城召回（请求不带坐标）、不按半径过滤、只留包住/房补岗位并披露 queryMeta', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          makeAccommodationJob(1, 31.01, '不包住'),
          makeAccommodationJob(2, 31.45, '包住'),
          makeAccommodationJob(3, 31.45, '员工自理', 500),
        ],
        total: 3,
      });

      const result = await executeTool({ ...mockContext, thresholds }, {
        ...defaultInput,
        cityNameList: ['上海'],
        location: userCoords,
        requireAccommodation: true,
      } as typeof defaultInput);

      expect(mockSpongeService.fetchJobs).toHaveBeenCalledWith(
        expect.objectContaining({ location: undefined }),
        undefined,
        expect.any(AbortSignal),
      );
      expect(result.queryMeta.accommodationFilter).toEqual(
        expect.objectContaining({
          applied: true,
          distanceAnchorReleased: true,
          keptCount: 2,
          allowanceOnlyCount: 1,
          excludedCount: 1,
        }),
      );
      expect(result.queryMeta.distanceThresholdKm).toBeNull();
      expect(String(result.markdown)).toContain('门店2');
      expect(String(result.markdown)).toContain('门店3');
      expect(String(result.markdown)).not.toContain('门店1');
    });

    it('全城都没有包住岗位时报真实无岗，指令禁止拿不包住岗位硬推', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [makeAccommodationJob(1, 31.01, '不包住'), makeAccommodationJob(2, 31.02, null)],
        total: 2,
      });

      const result = await executeTool({ ...mockContext, thresholds }, {
        ...defaultInput,
        cityNameList: ['上海'],
        location: userCoords,
        requireAccommodation: true,
      } as typeof defaultInput);

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
      expect(String(result._outcome)).toContain('包住');
      expect(String(result._replyInstruction)).toContain('不得把不包住的岗位当替代硬推');
    });
  });

  describe('显式 location.range 在本地距离过滤生效（badcase batch_6a850deece406a6aee24c149）', () => {
    // 用户坐标 (121.0, 31.0)，门店纬度 +0.135° ≈ 15km
    const userCoords = { longitude: 121.0, latitude: 31.0 };
    const storeAtKm15 = () =>
      makeJobData({
        basicInfo: {
          jobId: 7001,
          storeInfo: {
            storeName: '十五公里店',
            storeAddress: '上海市奉贤区xx路',
            storeCityName: '上海',
            storeRegionName: '奉贤区',
            longitude: 121.0,
            latitude: 31.135,
          },
        },
      });
    const thresholdCtx = (): JobListTestContext => ({
      ...mockContext,
      thresholds: [
        {
          flag: 'max_recommend_distance_km',
          label: '推荐距离上限',
          rule: '仅推荐距离范围内门店',
          max: 10,
          unit: 'km',
        },
      ],
    });

    it('只有城市查询时，默认距离阈值不能冒充实际查询半径', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });
      const result = await executeTool(thresholdCtx(), { ...defaultInput, cityNameList: ['上海'] });
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
      expect(result.noMatchScript.querySummary).not.toContain('10km');
      expect(result.noMatchScript.candidateMessage).not.toContain('10 公里');
      expect(result.noMatchScript.candidateMessage).not.toContain('附近');
    });

    it('传 range=20000 时 15km 门店不被业务阈值 10km 截掉', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [storeAtKm15()], total: 1 });

      const result = await executeTool(thresholdCtx(), {
        ...defaultInput,
        cityNameList: ['上海'],
        location: { ...userCoords, range: 20000 },
      });

      expect(result.errorType).toBeUndefined();
      expect(result.resultCount).toBe(1);
      expect(result.queryMeta.distanceThresholdKm).toBe(20);
      expect(result.queryMeta.distanceCapSource).toBe('model_range');
      expect(result.queryMeta.distanceRangeClamped).toBe(false);
    });

    it('传 range=20000 时超出 20km 的门店仍被过滤，无结果话术按 20km 口径', async () => {
      // 门店纬度 +0.23° ≈ 25.5km
      const storeAtKm25 = makeJobData({
        basicInfo: {
          jobId: 7002,
          storeInfo: {
            storeName: '廿五公里店',
            storeAddress: '上海市金山区xx路',
            storeCityName: '上海',
            storeRegionName: '金山区',
            longitude: 121.0,
            latitude: 31.23,
          },
        },
      });
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [storeAtKm25], total: 1 });

      const result = await executeTool(thresholdCtx(), {
        ...defaultInput,
        cityNameList: ['上海'],
        location: { ...userCoords, range: 20000 },
      });

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
      expect(result._outcome).toContain('20km');
      expect(result.noMatchScript.querySummary).toContain('20km');
    });

    it('range 超硬上限（50000）按 30km 截断，并在结果中披露截断', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [storeAtKm15()], total: 1 });

      const result = await executeTool(thresholdCtx(), {
        ...defaultInput,
        cityNameList: ['上海'],
        location: { ...userCoords, range: 50000 },
      });

      expect(result.resultCount).toBe(1);
      expect(result.queryMeta.distanceThresholdKm).toBe(30);
      expect(result.queryMeta.distanceRangeClamped).toBe(true);
      expect(result.markdown).toContain('硬上限 30km');
    });

    it('未传 range 时仍按业务阈值过滤（15km 门店被 10km 阈值截掉）', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [storeAtKm15()], total: 1 });

      const result = await executeTool(thresholdCtx(), {
        ...defaultInput,
        cityNameList: ['上海'],
        location: { ...userCoords },
      });

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
      expect(result._outcome).toContain('10km');
    });
  });

  it('normalizes Yanji to Sponge prefecture city and region even without coordinates', async () => {
    const yanjiJob = makeJobData({
      basicInfo: {
        jobId: 528176,
        brandName: '必胜客',
        jobName: '必胜客-延吉万达店-小时工',
        storeInfo: {
          storeName: '延吉万达店',
          storeAddress: '延河西路6999号延吉万达广场',
          storeCityName: '延边朝鲜族自治州',
          storeRegionName: '延吉市',
          latitude: 42.906,
          longitude: 129.471,
        },
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValueOnce({ jobs: [yanjiJob], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: ['延吉'],
    });

    expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(1);
    expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        cityNameList: ['延边朝鲜族自治州'],
        regionNameList: ['延吉市'],
      }),
    );
    expect(result.resultCount).toBe(1);
    expect(result.markdown).toContain('延吉万达店');
    expect(result.queryMeta.cityFilterNormalization).toEqual([
      {
        requestedCity: '延吉',
        spongeCity: '延边朝鲜族自治州',
        spongeRegion: '延吉市',
      },
    ]);
    expect(result.queryMeta.cityFilterRecovery).toBeNull();
  });

  it('意向工种不下传 API 也不触发额外重查，县级市映射照常生效', async () => {
    const yanjiJob = makeJobData({
      basicInfo: {
        jobId: 528177,
        brandName: '必胜客',
        jobName: '必胜客-延吉万达店-服务员-小时工',
        jobCategoryName: '服务员',
        storeInfo: {
          storeName: '延吉万达店',
          storeAddress: '延河西路6999号延吉万达广场',
          storeCityName: '延边朝鲜族自治州',
          storeRegionName: '延吉市',
        },
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [yanjiJob], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: ['延吉'],
      jobCategoryList: ['服务员'],
    });

    // 单次请求即召回：不存在"类目过滤查空 → 二次放宽重查"的额外 API 往返
    expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(1);
    expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        cityNameList: ['延边朝鲜族自治州'],
        regionNameList: ['延吉市'],
      }),
    );
    expect(mockSpongeService.fetchJobs.mock.calls[0][0]).not.toHaveProperty('jobCategoryList');
    expect(result.resultCount).toBe(1);
    expect(result.queryMeta.jobCategoryRank).toEqual({
      requested: ['服务员'],
      matchedCount: 1,
      totalCount: 1,
    });
  });

  it('意向工种匹配岗位稳定分区排最前并注入 ℹ️ 排序披露（仅排序不过滤）', async () => {
    const serviceJob = makeJobData({
      basicInfo: {
        jobId: 11,
        jobName: 'KFC-朝阳店-服务员-小时工',
        jobCategoryName: '服务员',
        jobContent: '前台点餐',
      },
    });
    const cashierJob = makeJobData({
      basicInfo: {
        jobId: 12,
        jobName: 'KFC-朝阳店-收银员-小时工',
        jobCategoryName: '收银员',
        jobContent: '负责收银',
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [serviceJob, cashierJob], total: 2 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: ['北京'],
      jobCategoryList: ['收银员'],
    });

    // 未过滤：两条岗位都在
    expect(result.resultCount).toBe(2);
    expect(result.queryMeta.jobCategoryRank).toEqual({
      requested: ['收银员'],
      matchedCount: 1,
      totalCount: 2,
    });
    expect(result.markdown).toContain('明确匹配的 1 个岗位排在最前');
    // 匹配的收银员岗位排在服务员岗位之前
    expect(result.markdown.indexOf('收银员-小时工')).toBeLessThan(
      result.markdown.indexOf('服务员-小时工'),
    );
  });

  it('意向工种无明确匹配时一条不剔，注入 ⚠️ 披露引导按岗位名称/内容判断', async () => {
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: ['北京'],
      jobCategoryList: ['美甲师'],
    });

    // 岗位全部保留：不再出现"工种过滤查成空"
    expect(result.resultCount).toBe(1);
    expect(result.queryMeta.jobCategoryRank).toEqual({
      requested: ['美甲师'],
      matchedCount: 0,
      totalCount: 1,
    });
    expect(result.markdown).toContain('没有 岗位名称/岗位类型/工作内容 明确匹配「美甲师」');
  });

  it('recovers an unmapped county-level city from coordinates without adopting neighboring cities', async () => {
    const yiwuJob = makeJobData({
      basicInfo: {
        jobId: 98,
        storeInfo: {
          storeName: '义乌店',
          storeCityName: '金华市',
          storeRegionName: '义乌市',
          latitude: 31.2,
          longitude: 121.0,
        },
      },
    });
    mockSpongeService.fetchJobs
      .mockResolvedValueOnce({ jobs: [], total: 0 })
      .mockResolvedValueOnce({ jobs: [yiwuJob], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: ['义乌'],
      location: { longitude: 121.0, latitude: 31.2, range: 10000 },
    });

    expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(2);
    expect(mockSpongeService.fetchJobs.mock.calls[1][0]).toEqual(
      expect.objectContaining({ cityNameList: [] }),
    );
    expect(result.resultCount).toBe(1);
    expect(result.queryMeta.cityFilterRecovery).toEqual({
      attempted: true,
      applied: true,
      requestedCities: ['义乌'],
      candidateCount: 1,
      recoveredCount: 1,
    });
  });

  it('does not adopt cross-city jobs from coordinate recovery when the city label does not match', async () => {
    const yiwuJob = makeJobData({
      basicInfo: {
        jobId: 99,
        storeInfo: {
          storeName: '义乌店',
          storeCityName: '金华市',
          storeRegionName: '义乌市',
          latitude: 31.2,
          longitude: 121.0,
        },
      },
    });
    mockSpongeService.fetchJobs
      .mockResolvedValueOnce({ jobs: [], total: 0 })
      .mockResolvedValueOnce({ jobs: [yiwuJob], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: ['上海'],
      location: { longitude: 121.0, latitude: 31.2, range: 10000 },
    });

    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
    expect(result.cityFilterRecovery).toEqual({
      attempted: true,
      applied: false,
      requestedCities: ['上海'],
      candidateCount: 1,
      recoveredCount: 0,
    });
  });

  it('should call recordFetchedJobs callback', async () => {
    const job = makeJobData({
      jobSalary: {
        salaryScenarioList: [
          {
            comprehensiveSalary: {
              minComprehensiveSalary: 4000,
              maxComprehensiveSalary: 5000,
              comprehensiveSalaryUnit: '元/月',
            },
          },
        ],
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });

    const recordFetchedJobs = jest.fn();
    const contextWithCallback = { ...mockContext, recordFetchedJobs };

    await executeTool(contextWithCallback);

    expect(recordFetchedJobs).toHaveBeenCalledWith([
      expect.objectContaining({
        jobId: 1,
        brandName: 'KFC',
        salaryDesc: '4000-5000元/月',
      }),
    ]);
  });

  it('should include distance, store address and booking constraints in recordFetchedJobs summary', async () => {
    const job = makeJobData({
      basicInfo: {
        storeInfo: {
          storeName: '朝阳店',
          storeAddress: '北京市朝阳区xx路',
          storeCityName: '北京',
          storeRegionName: '朝阳区',
          longitude: 116.48,
          latitude: 39.94,
        },
      },
      hiringRequirement: {
        basicPersonalRequirements: { minAge: 18, maxAge: 35 },
        certificate: { education: '本科', healthCertificate: '需健康证' },
        remark: '不招学生，需上传简历',
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });

    const recordFetchedJobs = jest.fn();
    const contextWithCallback = {
      ...mockContext,
      recordFetchedJobs,
      thresholds: [
        {
          flag: 'max_recommend_distance_km',
          label: '推荐距离上限',
          rule: '仅推荐距离范围内门店',
          max: 50,
          unit: 'km',
        },
      ],
    };

    await executeTool(contextWithCallback, {
      ...defaultInput,
      location: {
        latitude: 39.93,
        longitude: 116.47,
      },
    });

    expect(recordFetchedJobs).toHaveBeenCalledWith([
      expect.objectContaining({
        jobId: 1,
        storeAddress: '北京市朝阳区xx路',
        ageRequirement: '18-35岁',
        educationRequirement: '本科',
        healthCertificateRequirement: '需健康证',
        // 备注明写「不招学生」→ 结构化档位 social_only，文案与岗位卡同一函数生成。
        studentRequirement: '不接受学生（仅限社会人士）',
        studentTier: 'social_only',
        resumeRequired: true,
        distanceKm: expect.any(Number),
      }),
    ]);
  });

  describe('品牌提及出处门', () => {
    it('首轮未提及肯德基时，在外部查询和无岗话术生成前拒绝', async () => {
      const context = createToolContext({
        turnInput: { currentUserMessage: '我是朱振亿\n日结的\n还有吗' },
        ledger: { mentionedBrands: new Set() },
      });
      context.ledger.recordGeoResolution({
        city: '上海',
        longitude: 121.69,
        latitude: 31.18,
        areaLevelQuery: false,
        areaName: null,
        source: 'geocode_unique',
      });
      const result = await executeTool(context, {
        ...defaultInput,
        cityNameList: ['上海'],
        brandAliasList: ['肯德基'],
      });
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_BRAND_NO_PROVENANCE);
      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
      expect(result.noMatchScript).toBeUndefined();
      expect(result._replyInstruction).toContain("brandFilterMode='clear'");
      expect(context.ledger.mentionedBrands?.size).toBe(0);
      expect(context.ledger.jobs.fetchedJobs).toEqual([]);
    });

    it.each([new Set(['肯德基']), null])('提及过或来源不可用时正常查岗（%s）', async (brands) => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });
      const result = await executeTool(createToolContext({ ledger: { mentionedBrands: brands } }), {
        ...defaultInput,
        cityNameList: ['上海'],
        brandAliasList: ['肯德基'],
      });
      expect(result.errorType).not.toBe(TOOL_ERROR_TYPES.JOB_LIST_BRAND_NO_PROVENANCE);
      expect(mockSpongeService.fetchJobs).toHaveBeenCalled();
    });

    it('可靠空集合允许不指定品牌的查询', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });
      const result = await executeTool(
        createToolContext({ ledger: { mentionedBrands: new Set() } }),
        {
          ...defaultInput,
          cityNameList: ['上海'],
        },
      );
      expect(result.errorType).not.toBe(TOOL_ERROR_TYPES.JOB_LIST_BRAND_NO_PROVENANCE);
      expect(mockSpongeService.fetchJobs).toHaveBeenCalled();
    });
  });

  describe('目录外品牌 ID（badcase 2026-10-16 trace batch_6ad1eb74ce406a6aeec80597_1792142350490：视觉把 10006 读成 100006）', () => {
    const catalogWithIds = [
      ...brandCatalog.map((brand, index) => ({ ...brand, id: 20001 + index })),
      { id: 10006, name: '必胜客', aliases: [] },
    ];

    it.each(['id', 'alias'])(
      '数字输入走 %s 参数均不生成未合作话术，要求回看截图',
      async (inputKind) => {
        mockSpongeService.fetchBrandList.mockResolvedValue(catalogWithIds);
        const result = await executeTool(
          { ...mockContext, currentUserMessage: '[图片] 日结服务员兼职[100006]' },
          {
            ...defaultInput,
            cityNameList: ['常州'],
            regionNameList: ['武进区'],
            brandIdList: inputKind === 'id' ? [100006] : [],
            brandAliasList: inputKind === 'alias' ? ['100006'] : [],
          },
        );

        expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
        expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
        expect(result.rejectedBrandIds).toEqual(['100006']);
        expect(result.fuzzySuggestions).toEqual(result.idSuggestions);
        expect(result.idSuggestions).toEqual([
          expect.objectContaining({ inputId: '100006', brandId: 10006, brandName: '必胜客' }),
        ]);
        expect(result.queryMeta.brand.rejected).toEqual([
          { input: '100006', reason: 'unmatched_id' },
        ]);
        expect(result.queryMeta.brand.appliedCanonicalNames).toEqual([]);
        expect(result.noMatchScript).toBeUndefined();
        expect(result.brandNotPartneredScript).toBeUndefined();
        expect(result._replyInstruction).toContain('回看截图');
        expect(result._replyInstruction).toContain('必胜客');
        expect(result._replyInstruction).toContain('禁止');
      },
    );

    it('目录异常不把有效 ID 判成截图读错，恢复后用原参数重试', async () => {
      mockSpongeService.fetchBrandList.mockRejectedValueOnce(
        new Error('catalog temporarily unavailable'),
      );
      const input = { ...defaultInput, cityNameList: ['常州'], brandIdList: [10006] };
      const context = { ...mockContext, currentUserMessage: '必胜客有岗吗' };
      const failed = await executeTool(context, input);
      expect(failed.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_FETCH_FAILED);
      expect(failed.rejectedBrandIds).toBeUndefined();
      expect(failed._replyInstruction).toContain('保留原品牌');
      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
      mockSpongeService.fetchBrandList.mockResolvedValue(catalogWithIds);
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });
      await executeTool(context, input);
      expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toEqual(
        expect.objectContaining({ brandIdList: [10006] }),
      );
    });

    it('目录内 ID 与目录外 ID 混传：只按目录内 ID 查询', async () => {
      mockSpongeService.fetchBrandList.mockResolvedValue(catalogWithIds);
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });
      await executeTool(
        { ...mockContext, currentUserMessage: '必胜客有岗吗' },
        { ...defaultInput, cityNameList: ['常州'], brandIdList: [10006, 100006] },
      );
      expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toEqual(
        expect.objectContaining({ brandIdList: [10006] }),
      );
    });
  });

  describe('目录外品牌名出处门（badcase 2026-10-13 trace batch_6acda349ce406a6aee8d6641_1791862156121：模型凭空传「星巴克」）', () => {
    const evidence = (content: string, role: 'user' | 'assistant' = 'user') => ({
      id: `${role}-${content}`,
      domain: 'evidence' as const,
      role,
      content,
    });

    it('候选人从没提过的目录外品牌：拒绝查询、要求清空品牌重查，不生成「没合作」话术', async () => {
      const result = await executeTool(
        {
          ...mockContext,
          corpusBlocks: [evidence('我想找工作'), evidence('福贤路岭南天地店有岗吗')],
          currentUserMessage: '福贤路岭南天地店有岗吗',
        },
        { ...defaultInput, cityNameList: ['佛山'], brandAliasList: ['星巴克'] },
      );

      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_BRAND_NO_PROVENANCE);
      expect(result.unprovenancedBrands).toEqual(['星巴克']);
      expect(result.brandNotPartneredScript).toBeUndefined();
      expect(result.noMatchScript).toBeUndefined();
      expect(result._replyInstruction).toContain("brandFilterMode='clear'");
      expect(result._replyInstruction).toContain('不得对候选人说该品牌没合作');
    });

    it('助手自己说过的品牌不算出处', async () => {
      const result = await executeTool(
        {
          ...mockContext,
          corpusBlocks: [evidence('附近有星巴克在招吗？', 'assistant'), evidence('有岗吗')],
          currentUserMessage: '有岗吗',
        },
        { ...defaultInput, cityNameList: ['佛山'], brandAliasList: ['星巴克'] },
      );
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_BRAND_NO_PROVENANCE);
    });

    it('候选人引用的助手品牌不算本人原话出处', async () => {
      const quoted = '[引用 招聘经理：星巴克有岗吗]不是';
      const result = await executeTool(
        { ...mockContext, corpusBlocks: [evidence(quoted)], currentUserMessage: quoted },
        { ...defaultInput, cityNameList: ['佛山'], brandAliasList: ['星巴克'] },
      );
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_BRAND_NO_PROVENANCE);
      expect(result.brandNotPartneredScript).toBeUndefined();
    });

    it('候选人历史原话提过：照常走「没合作」话术（运营 2026-09-24 裁定不变）', async () => {
      const result = await executeTool(
        {
          ...mockContext,
          corpusBlocks: [evidence('星巴克还招人吗'), evidence('佛山的')],
          currentUserMessage: '佛山的',
        },
        { ...defaultInput, cityNameList: ['佛山'], brandAliasList: ['星巴克'] },
      );
      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
      expect(result.brandNotPartneredScript.candidateMessage).toContain(
        '星巴克我们这边目前没有合作',
      );
      expect(result._replyInstruction).not.toContain('若这个品牌名不是候选人说的');
    });

    it.each([false, true])(
      '带说明的图文消息逐段核验，截图发布方只在手打也提及时可作查岗出处 %s',
      async (typed) => {
        const text = '[图片消息] 发布方星巴克';
        const spoken = typed ? '想看星巴克的岗位' : '还有岗位吗';
        const context = createToolContext({
          ledger: {
            initialVisualFacts: [
              {
                messageId: 'poster',
                content: text,
                sheet: {
                  kind: 'job_posting',
                  degraded: false,
                  rawDescription: '发布方星巴克',
                  fields: [{ key: 'publisher', value: '星巴克', ownership: 'publisher' }],
                },
              },
            ],
          },
          turnInput: {
            corpusBlocks: [
              {
                id: 'block',
                messageId: 'poster',
                role: 'user',
                domain: 'evidence',
                content: [
                  { type: 'text', text },
                  { type: 'text', text: spoken },
                ],
              },
            ],
            currentUserMessage: text + '\n' + spoken,
          },
        });
        const result = await executeTool(context, {
          ...defaultInput,
          cityNameList: ['佛山'],
          brandAliasList: ['星巴克'],
        });
        expect(result.errorType).toBe(
          typed
            ? TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS
            : TOOL_ERROR_TYPES.JOB_LIST_BRAND_NO_PROVENANCE,
        );
      },
    );

    it('截图视觉事实里出现过的品牌名算出处', async () => {
      const context = createToolContext({
        turnInput: {
          corpusBlocks: [evidence('[图片]')],
          currentUserMessage: '[图片]',
        },
        ledger: {
          initialVisualFacts: [
            {
              messageId: 'posting',
              content: '[图片]',
              sheet: {
                kind: 'other',
                fields: [],
                rawDescription: '招聘截图：星巴克 门店伙伴 兼职',
              } as never,
            },
          ],
        },
      });
      const result = await executeTool(context as JobListTestContext, {
        ...defaultInput,
        cityNameList: ['佛山'],
        brandAliasList: ['星巴克'],
      });
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
      expect(result.brandNotPartneredScript).toBeDefined();
    });

    it('语料块不可用时仍阻断当前消息未提及的品牌', async () => {
      const result = await executeTool(
        { ...mockContext, currentUserMessage: '佛山的' },
        { ...defaultInput, cityNameList: ['佛山'], brandAliasList: ['星巴克'] },
      );
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_BRAND_NO_PROVENANCE);
      expect(result.brandNotPartneredScript).toBeUndefined();
      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
    });

    it('没有语料块时仍采信当前原话', async () => {
      const result = await executeTool(
        { ...mockContext, currentUserMessage: '佛山星巴克有岗吗' },
        { ...defaultInput, cityNameList: ['佛山'], brandAliasList: ['星巴克'] },
      );
      expect(result.brandNotPartneredScript).toBeDefined();
    });

    it('已登记的提及集合可以提供目录外品牌出处', async () => {
      const context = createToolContext({ ledger: { mentionedBrands: new Set(['星巴克']) } });
      const result = await executeTool(context, {
        ...defaultInput,
        cityNameList: ['佛山'],
        brandAliasList: ['星巴克'],
      });
      expect(result.brandNotPartneredScript).toBeDefined();
    });

    it('合法和无出处品牌混传时也阻断查询', async () => {
      const context = createToolContext({
        ledger: { mentionedBrands: new Set(['肯德基']) },
        turnInput: { currentUserMessage: '佛山肯德基有岗吗' },
      });
      const result = await executeTool(context, {
        ...defaultInput,
        cityNameList: ['佛山'],
        brandAliasList: ['肯德基', '星巴克'],
      });
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_BRAND_NO_PROVENANCE);
      expect(result.unmentionedBrands).toEqual(['星巴克']);
      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
    });
  });

  it.each(['recommend', 'inspect'] as const)(
    '%s 查询拉取面试流程，但按展示开关隐藏详情并保留面试形式',
    async (purpose) => {
      const job = makeJobData({
        hiringRequirement: { basicPersonalRequirements: { minAge: 18, maxAge: 40 } },
        interviewProcess: { firstInterview: { firstInterviewWay: 'AI面试' } },
      });
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });
      const result = await executeTool(mockContext, {
        ...defaultInput,
        purpose,
        ...(purpose === 'inspect' ? { jobIdList: [1] } : {}),
        includeHiringRequirement: true,
        includeInterviewProcess: false,
      } as typeof defaultInput);
      expect(mockSpongeService.fetchJobs.mock.calls[0][0].options).toEqual(
        expect.objectContaining({ includeInterviewProcess: true }),
      );
      expect(result.markdown).toContain('**面试形式**: AI面试');
      // 面试流程详情段仍由 includeInterviewProcess 开关控制
      expect(result.markdown).not.toContain('### 面试流程');
    },
  );

  describe('jobIdList provenance gate (badcase 6a6c4c13 幻觉参数查询)', () => {
    it('blocks jobIdList entries never recalled in this session', async () => {
      const gatedContext: JobListTestContext = {
        ...mockContext,
        isRecalledJobId: (jobId: number) => jobId === 528697,
        recalledJobIds: [528697],
      };

      const result = await executeTool(gatedContext, {
        ...defaultInput,
        jobIdList: [53035],
        cityNameList: ['上海'],
        brandAliasList: ['新白鹿'],
      });

      expect(result.errorType).toBe('job_list.jobid_no_provenance');
      expect(result._replyInstruction).toContain('53035');
      expect(result._replyInstruction).toContain('528697');
      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
    });

    it('blocks with zero-recall wording when session has no recalled jobs', async () => {
      const gatedContext: JobListTestContext = {
        ...mockContext,
        isRecalledJobId: () => false,
        recalledJobIds: [],
      };

      const result = await executeTool(gatedContext, {
        ...defaultInput,
        jobIdList: [53035],
      });

      expect(result.errorType).toBe('job_list.jobid_no_provenance');
      expect(result._replyInstruction).toContain('禁止凭空按 jobId 查询');
    });

    it('allows re-querying a legitimately recalled jobId', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
      const gatedContext: JobListTestContext = {
        ...mockContext,
        isRecalledJobId: (jobId: number) => jobId === 1,
        recalledJobIds: [1],
      };

      const result = await executeTool(gatedContext, { ...defaultInput, jobIdList: [1] });

      expect(result.errorType).toBeUndefined();
      expect(mockSpongeService.fetchJobs).toHaveBeenCalled();
    });
  });

  describe('student identity hard filter (badcase fazpqciu 先筛后推)', () => {
    const socialOnlyJob = (jobId: number, brandName: string) =>
      makeJobData({
        basicInfo: { jobId, brandName },
        hiringRequirement: {
          basicPersonalRequirements: { minAge: 20, maxAge: 35 },
          remark: '不招学生',
        },
      });
    const openJob = (jobId: number, brandName: string) =>
      makeJobData({
        basicInfo: { jobId, brandName },
        hiringRequirement: { basicPersonalRequirements: { minAge: 18, maxAge: 40 } },
      });
    const studentContext = {
      ...mockContext,
      sessionFacts: {
        interview_info: { is_student: true },
      } as ToolBuildContext['archive']['sessionFacts'],
    };

    it('收资确认的学生身份经过真实高置信投影后，下一轮查岗仍剔除社会人士岗位', async () => {
      const field: ContractFieldDef = {
        labelId: 1,
        labelTitle: '社会身份',
        fieldType: 'TEXT',
        required: true,
        acceptedOptions: [],
        rejectedOptions: [],
      };
      const form = createForm({ jobId: 1, contract: [field] });
      form.slots[field.labelId] = {
        labelId: field.labelId,
        state: 'filled',
        askCount: 0,
        value: {
          value: '全日制在校学生',
          sourceText: '全日制在校学生',
          producer: 'candidate_quote',
        },
      };
      const session = { saveCollectionProgressFact: jest.fn() };
      const collection = new CollectionFormService({} as never, session as never);
      await collection.saveFinalizedProgressFacts(
        { corpId: 'corp', userId: 'user', botUserId: 'bot', sessionId: 'session', jobId: 1 },
        form,
        [field],
        [field],
      );
      const savedFact = session.saveCollectionProgressFact.mock.calls[0][4];
      const facts = sessionFactsOf();
      facts.interview_info.is_student = savedFact;
      const view = resolveHardConstraintsPromptView({
        sessionFacts: facts,
        turnHints: null,
        laborFormIntent: { kind: 'ignore' },
        brandState: null,
      });
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [socialOnlyJob(1, '拉瓦萨'), openJob(2, '成都你六姐')],
        total: 2,
      });
      const result = await executeTool(
        {
          ...mockContext,
          sessionFacts: {
            interview_info: {
              ...view.facts!.interview,
              has_health_certificate: normalizeHealthCertificateState(
                view.facts!.interview.has_health_certificate,
              ),
            },
            preferences: view.facts!.preferences,
            reasoning: 'resolved turn constraints',
          },
        },
        { ...defaultInput },
      );
      expect(result.markdown).not.toContain('拉瓦萨');
      expect(result.queryMeta.studentIdentityFilter).toMatchObject({
        applied: true,
        excludedCount: 1,
      });
    });

    it('excludes 不接受学生 jobs for a known student and discloses the filtering', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [socialOnlyJob(1, '拉瓦萨'), openJob(2, '成都你六姐')],
        total: 2,
      });

      const result = await executeTool(studentContext, { ...defaultInput });

      expect(result.markdown).not.toContain('拉瓦萨');
      expect(result.markdown).toContain('成都你六姐');
      expect(result.markdown).toContain('已剔除 1 个「不接受学生」的岗位');
      expect(result.queryMeta.studentIdentityFilter).toEqual(
        expect.objectContaining({ applied: true, excludedCount: 1 }),
      );
    });

    it('returns student_filter_empty with noMatchScript when all jobs reject students', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [socialOnlyJob(1, '拉瓦萨'), socialOnlyJob(2, '肯德基')],
        total: 2,
      });

      const result = await executeTool(studentContext, { ...defaultInput });

      expect(result.errorType).toBe('job_list.student_filter_empty');
      expect(result.noMatchScript?.nextAction).toBe('wait_for_inventory');
      expect(result._replyInstruction).toContain('严禁');
      expect(result.queryMeta.studentIdentityFilter.excludedCount).toBe(2);
    });

    it('excludes 仅限第二职业 jobs for a known student (figure=第二职业 需已有主职)', async () => {
      const secondJobOnly = makeJobData({
        basicInfo: { jobId: 3, brandName: '必胜客' },
        hiringRequirement: {
          basicPersonalRequirements: { minAge: 18, maxAge: 40 },
          figure: '第二职业',
        },
      });
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [secondJobOnly, openJob(2, '成都你六姐')],
        total: 2,
      });

      const result = await executeTool(studentContext, { ...defaultInput });

      expect(result.markdown).not.toContain('必胜客');
      expect(result.queryMeta.studentIdentityFilter).toEqual(
        expect.objectContaining({ applied: true, excludedCount: 1 }),
      );
    });

    // 运营 2026-09-24 裁定：社会身份在岗位后台是必填项，字段为空属数据缺失，
    // 不得按"不限身份"放行；已知学生时走人工，理由须点明是数据问题。
    it('flags jobs whose identity field is empty as suspected missing data, not as 不限身份', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [openJob(2, '成都你六姐')],
        total: 1,
      });

      const result = await executeTool(studentContext, {
        ...defaultInput,
        includeHiringRequirement: true,
      });

      // 回执只列字段为空的岗位并指回工具说明；转人工口径唯一居所是说明里的「学生安排只服从岗位数据」一条。
      const identitySummary = result.markdown.slice(
        result.markdown.indexOf('## 候选人社会身份筛选提示'),
      );
      const summaryEnd = identitySummary.indexOf('\n## ', 1);
      const identitySection =
        summaryEnd > 0 ? identitySummary.slice(0, summaryEnd) : identitySummary;
      expect(identitySection).toContain('## 候选人社会身份筛选提示');
      expect(identitySection).toContain('1 个岗位的社会身份要求字段为空');
      expect(identitySection).toContain('成都你六姐');
      expect(identitySection).toContain('按本工具说明「学生安排只服从岗位数据」一条处理');
      expect(identitySection).not.toContain('identity_age_exception');
      expect(identitySection).not.toContain('request_handoff');
      expect(identitySection).not.toContain('不得按"不限身份"放行');
      expect(result.queryMeta.identityScreening).toEqual(
        expect.objectContaining({
          candidateIsStudent: true,
          counts: expect.objectContaining({ unspecified: 1 }),
        }),
      );
    });

    it('reports an explicit figure=不限 as identity-unrestricted in the summary', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          makeJobData({
            basicInfo: { jobId: 4, brandName: '成都你六姐' },
            hiringRequirement: {
              basicPersonalRequirements: { minAge: 18, maxAge: 40 },
              figure: '不限',
            },
          }),
        ],
        total: 1,
      });

      const result = await executeTool(studentContext, {
        ...defaultInput,
        includeHiringRequirement: true,
      });

      expect(result.markdown).toContain('不限身份（学生/社会人士均可） 1 个');
      expect(result.markdown).not.toContain('社会身份要求字段为空');
      expect(result.queryMeta.identityScreening.counts.any).toBe(1);
    });

    it('does not filter when is_student is false or unknown（false 有污染史不可作过滤依据）', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [socialOnlyJob(1, '拉瓦萨')],
        total: 1,
      });

      const falseContext = {
        ...mockContext,
        sessionFacts: {
          interview_info: { is_student: false },
        } as ToolBuildContext['archive']['sessionFacts'],
      };
      const filtered = await executeTool(falseContext, { ...defaultInput });
      expect(filtered.markdown).toContain('拉瓦萨');
      expect(filtered.queryMeta.studentIdentityFilter).toEqual({ applied: false });

      const unknownResult = await executeTool(mockContext, { ...defaultInput });
      expect(unknownResult.markdown).toContain('拉瓦萨');
      expect(unknownResult.queryMeta.studentIdentityFilter).toEqual({ applied: false });
    });
  });

  it('keeps the student gate off candidate cards but flags it in interview summary (badcase fazpqciu)', async () => {
    const job = makeJobData({
      hiringRequirement: {
        basicPersonalRequirements: { minAge: 20, maxAge: 35 },
        certificate: { healthCertificate: '需健康证' },
        remark: '不招学生',
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });

    // 候选人可见卡片不展示身份筛选信息（2026-08-04 用户裁定）
    const compact = await executeTool(mockContext, { ...defaultInput });
    expect(compact.markdown).not.toContain('只招社会人士');
    expect(compact.markdown).not.toContain('不接受学生');

    // 约面重点（模型内部上下文）：保留纯事实行，行为口径在 prompt 不在数据行
    const detailed = await executeTool(mockContext, {
      ...defaultInput,
      includeHiringRequirement: true,
      includeInterviewProcess: true,
    });
    expect(detailed.markdown).toContain('**学生身份要求**: 不接受学生');
  });

  it('should keep explicit meal and accommodation facts in the compact job summary', async () => {
    const job = makeJobData({
      welfare: {
        catering: '无餐饮福利',
        accommodation: '无住宿福利',
        trafficAllowanceSalary: 200,
        promotionWelfare: '表现优秀可晋升',
        otherWelfare: ['法定节假日三薪'],
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });

    const recordFetchedJobs = jest.fn();
    await executeTool(
      { ...mockContext, recordFetchedJobs },
      { ...defaultInput, includeWelfare: true },
    );

    expect(recordFetchedJobs).toHaveBeenCalledWith([
      expect.objectContaining({
        jobId: 1,
        welfareFacts: {
          meals: 'self_or_none',
          accommodation: 'self_or_none',
          hasTrafficAllowance: true,
          hasPromotionWelfare: true,
          otherWelfareItems: ['法定节假日三薪'],
        },
      }),
    ]);
  });

  it('should handle SpongeService error', async () => {
    mockSpongeService.fetchJobs.mockRejectedValue(new Error('API timeout'));

    const result = await executeTool();

    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_FETCH_FAILED);
    expect(result.reason).toBe('API timeout');
    expect(result._replyInstruction).not.toContain('API timeout');
  });

  it('does not fall back to historical non-summer jobs when a summer-worker query fails', async () => {
    mockSpongeService.fetchJobs.mockRejectedValue(new Error('API timeout'));

    const result = await executeTool({
      ...mockContext,
      sessionFacts: {
        interview_info: {},
        preferences: { labor_form: '暑假工' },
      } as ToolBuildContext['archive']['sessionFacts'],
    });

    expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_FETCH_FAILED);
    expect(result._replyInstruction).toContain('候选人已明确只要暑假工');
    expect(result._replyInstruction).toContain('不得基于 [会话记忆] 的普通兼职/小时工/全职岗位');
    expect(result._replyInstruction).toContain('不得推荐、收资或约面');
  });

  it('should prepend interview decision summary when requirement or interview flags are enabled', async () => {
    const job = makeJobData({
      hiringRequirement: {
        basicPersonalRequirements: { minAge: 18, maxAge: 40 },
        certificate: { healthCertificate: '食品健康证' },
        remark: '有分拣经验优先，能接受体力活',
      },
      interviewProcess: {
        interviewTotal: 1,
        firstInterview: {
          firstInterviewWay: '线下面试',
          interviewDemand: '提交报名信息需完整齐全',
        },
        remark: '没有健康证的需办加急，最迟1/31完成面试',
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      includeHiringRequirement: true,
      includeInterviewProcess: true,
    });

    expect(result.markdown).toContain('### 约面重点');
    expect(result.markdown).toContain('**年龄要求**: 18-40岁');
    expect(result.markdown).toContain('**健康证**: 食品健康证');
    expect(result.markdown).toContain('**关键要求**: 有分拣经验优先，能接受体力活');
    expect(result.markdown).toContain('**面试形式**: 线下面试');
    expect(result.markdown).toContain('**报名要求**: 提交报名信息需完整齐全');
    expect(result.markdown).toContain('**时效限制**: 没有健康证的需办加急');
  });

  it('should suppress clearly expired date constraints from interview highlights', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-03-30T08:00:00.000Z'));

    const job = makeJobData({
      hiringRequirement: {
        certificate: { healthCertificate: '食品健康证' },
      },
      interviewProcess: {
        firstInterview: {
          firstInterviewWay: '线下面试',
          interviewDemand: '提交报名信息需完整齐全',
        },
        remark: '有健康的最迟1/31面试完毕，2/1最后入职时间，过期不再办理入职；没有健康证的需办加急',
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      includeHiringRequirement: true,
      includeInterviewProcess: true,
    });

    expect(result.markdown).toContain('### 约面重点');
    expect(result.markdown).toContain('**时效限制**: 没有健康证的需办加急');
    expect(result.markdown).not.toContain('**时效限制**: 有健康的最迟1/31');
    expect(result.markdown).not.toContain('**时效限制**: 2/1最后入职时间');
  });

  it('should suppress stale spring festival constraints across requirement and work-time fields', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-04-01T02:00:00.000Z'));

    const job = makeJobData({
      hiringRequirement: {
        basicPersonalRequirements: { minAge: 18, maxAge: 40 },
        remark: '周四、六、日需要能给班，过年不返乡',
      },
      workTime: {
        employmentForm: '兼职',
        ...scheduledJob(1, '固定排班', [['09:00', '17:00']]).workTime,
        workTimeRemark: '每天8小时，过年不返乡',
      },
      interviewProcess: {
        firstInterview: {
          firstInterviewWay: '线下面试',
          interviewDemand: '能接受排班，过年不返乡',
        },
        remark: '年后返岗，面试前联系店长',
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      includeHiringRequirement: true,
      includeWorkTime: true,
      includeInterviewProcess: true,
    });

    expect(result.markdown).toContain('**其他要求**: 周四、六、日需要能给班');
    expect(result.markdown).toContain('**工时备注**: 每天8小时');
    expect(result.markdown).toContain('**面试备注**: 面试前联系店长');
    expect(result.markdown).not.toContain('过年不返乡');
    expect(result.markdown).not.toContain('年后返岗');
  });

  it('should render sections with merged semantic projection (no raw field tree, no projection block)', async () => {
    const job = makeJobData({
      basicInfo: {
        brandId: 10005,
        projectName: 'KFC 项目',
        projectId: 5,
        storeInfo: {
          storeId: 100,
          storeName: '朝阳店',
          storeAddress: '北京市朝阳区xx路',
          storeCityName: '北京',
          storeRegionName: '朝阳区',
          longitude: 116.1,
          latitude: 39.9,
        },
      },
      workTime: {
        employmentForm: '长期用工',
        minWorkMonths: 3,
        weekAndMonthWorkTime: {
          arrangementCycleType: '每月',
          onWorkLimitType: '至多上岗',
          onWorkTimeUnit: '天',
          onWorkTime: 26,
        },
        dayWorkTime: {
          arrangementType: '固定排班',
          combinedArrangement: [
            { combinedArrangementStartTime: '11:00', combinedArrangementEndTime: '14:00' },
          ],
          fixedTime: null,
        },
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      responseFormat: ['markdown'],
      includeBasicInfo: true,
      includeWorkTime: true,
    });

    // Sections exist
    expect(result.markdown).toContain('### 基本信息');
    expect(result.markdown).toContain('### 工作时间');

    // Merged semantic fields (new projection)
    expect(result.markdown).toContain('**品牌**: KFC (ID: 10005)');
    expect(result.markdown).toContain('**项目**: KFC 项目 (ID: 5)');
    expect(result.markdown).toContain('**门店**: 朝阳店 (ID: 100)');
    expect(result.markdown).toContain('**坐标**: 116.1, 39.9');
    expect(result.markdown).toContain('**最少工作月数**: 3 个月');
    expect(result.markdown).toContain('班次跨度 3 小时');
    expect(result.markdown).toContain('**排班周期**: 每月: 至多上岗 26 天');
    expect(result.markdown).toContain('固定排班（需接受全部班次）');

    // No legacy projection block artifacts
    expect(result.markdown).not.toContain('字段投影');
    expect(result.markdown).not.toContain('已省略未设置字段');
    expect(result.markdown).not.toContain('**门店信息 / 城市**');
    expect(result.markdown).not.toContain('未设置');
    expect(result.markdown).not.toContain('```json');
  });

  it('should hide null/empty fields and only render ones with values', async () => {
    const job = makeJobData({
      hiringRequirement: {
        basicPersonalRequirements: {
          genderRequirement: '男性,女性',
          minAge: 18,
          maxAge: 35,
        },
        certificate: {
          education: '不限',
          healthCertificate: null,
          certificates: null,
        },
        language: {
          languages: null,
          languageRemark: null,
        },
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      includeHiringRequirement: true,
    });

    expect(result.markdown).toContain('### 招聘要求');
    expect(result.markdown).toContain('**性别**: 男性,女性');
    expect(result.markdown).toContain('**年龄**: 18-35 岁');
    expect(result.markdown).toContain('**学历**: 不限');
    // Null / empty fields must NOT appear
    expect(result.markdown).not.toContain('**健康证**');
    expect(result.markdown).not.toContain('**证件**');
    expect(result.markdown).not.toContain('**语言**');
    expect(result.markdown).not.toContain('**语言备注**');
    expect(result.markdown).not.toContain('字段投影');
    expect(result.markdown).not.toContain('已省略未设置字段');
  });

  it('should render 固定排班全部时段 and weekly requirements independently', async () => {
    const job = makeJobData({
      workTime: {
        weekAndMonthWorkTime: {
          arrangementCycleType: '每周',
          weekMonthArrangementMode: '做几休几',
          perWeekWorkDays: 7,
          perWeekRestDays: 0,
        },
        dayWorkTime: {
          arrangementType: '固定排班',
          combinedArrangement: [
            { combinedArrangementStartTime: '09:00', combinedArrangementEndTime: '18:30' },
            { combinedArrangementStartTime: '13:00', combinedArrangementEndTime: '22:30' },
          ],
          fixedTime: null,
        },
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      includeWorkTime: true,
    });

    // 两档重叠：运营口径认定不在同一天上，须全部都能接受。
    expect(result.markdown).toContain('固定排班（各班次不在同一天上，需全部都能接受）');
    expect(result.markdown).toContain('**每日排班**');
    expect(result.markdown).toContain('09:00-18:30');
    expect(result.markdown).toContain('13:00-22:30');
    // 固定排班全部出勤；周频单独提示。
    expect(result.markdown).toContain('需全部都能接受');
    expect(result.markdown).toContain('**排班硬约束提示**');
    expect(result.markdown).toContain('须核对周频限制');
  });

  it('should render stair salary and periodic interview times for complex jobs', async () => {
    const job = makeJobData({
      jobSalary: {
        salaryScenarioList: [
          {
            salaryType: '正式',
            salaryPeriod: '月结算',
            payday: '15号',
            hasStairSalary: '有阶梯薪资',
            basicSalary: { basicSalary: 17, basicSalaryUnit: '元/时' },
            comprehensiveSalary: {
              minComprehensiveSalary: 3000,
              maxComprehensiveSalary: 6000,
              comprehensiveSalaryUnit: '元/月',
            },
            stairSalaries: [
              {
                description: '超出后所有工时按照新的薪资标准计算',
                perTimeUnit: '每月',
                fullWorkTime: 100,
                fullWorkTimeUnit: '小时',
                salary: 21,
                salaryUnit: '元/时',
              },
            ],
            holidaySalary: { holidaySalaryType: '无薪资' },
            overtimeSalary: { overtimeSalaryType: '无薪资' },
          },
        ],
      },
      interviewProcess: {
        interviewTotal: 1,
        firstInterview: {
          firstInterviewWay: '视频面试',
          interviewTimeMode: '周期',
          periodicInterviewTimes: [
            {
              interviewWeekday: '每周二',
              interviewTimes: [
                {
                  interviewStartTime: '10:00',
                  interviewEndTime: '15:00',
                  cycleDeadlineDay: '前一天',
                  cycleDeadlineEnd: '18:30',
                },
              ],
            },
          ],
        },
      },
    });
    mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      includeJobSalary: true,
      includeInterviewProcess: true,
    });

    expect(result.markdown).toContain('#### 薪资方案 1（正式）');
    expect(result.markdown).toContain('**结算周期**: 月结算, 15号发薪');
    expect(result.markdown).toContain('**基础薪资**: 17 元/时');
    expect(result.markdown).toContain('**综合薪资**: 3000-6000 元/月');
    expect(result.markdown).toContain('**阶梯薪资**');
    expect(result.markdown).toContain('累计满 100小时: 21 元/时');
    expect(result.markdown).toContain('**节假日薪资**: 无薪资');
    expect(result.markdown).toContain('**加班薪资**: 无薪资');
    expect(result.markdown).toContain('**一轮面试**');
    expect(result.markdown).toContain('**周期面试时间**');
    expect(result.markdown).toContain('每周二 10:00-15:00（报名截止: 前一天 18:30）');
  });

  it('should scan additional pages before distance filtering to reduce first-page bias', async () => {
    const makeGeoJob = (id: number, latitude: number, longitude: number) =>
      makeJobData({
        basicInfo: {
          jobId: id,
          storeInfo: {
            storeId: id,
            storeName: `门店${id}`,
            storeAddress: `上海市浦东新区测试路${id}号`,
            storeCityName: '上海',
            storeRegionName: '浦东新区',
            latitude,
            longitude,
          },
        },
      });

    const farJobs = Array.from({ length: 19 }, (_, index) =>
      makeGeoJob(2 + index, 31.5 + index * 0.001, 121.3 + index * 0.001),
    );
    const secondPageFarJobs = Array.from({ length: 19 }, (_, index) =>
      makeGeoJob(22 + index, 31.45 + index * 0.001, 121.25 + index * 0.001),
    );

    mockSpongeService.fetchJobs
      .mockResolvedValueOnce({
        jobs: [makeGeoJob(1, 31.1856, 121.6981), ...farJobs],
        total: 40,
      })
      .mockResolvedValueOnce({
        jobs: [makeGeoJob(21, 31.1849, 121.6976), ...secondPageFarJobs],
        total: 40,
      });

    const contextWithThresholds: JobListTestContext = {
      ...mockContext,
      thresholds: [
        {
          flag: 'max_recommend_distance_km',
          label: '推荐距离上限',
          rule: '仅推荐距离范围内门店',
          max: 10,
          unit: 'km',
        },
      ],
    };

    const result = await executeTool(contextWithThresholds, {
      ...defaultInput,
      location: {
        latitude: 31.185104,
        longitude: 121.697948,
      },
      responseFormat: ['rawData'],
    });

    const rawData = result.rawData as {
      result: Array<{ basicInfo?: { jobId?: number } }>;
      total: number;
    };
    const nearJobIds = rawData.result.map((job) => job.basicInfo?.jobId);

    expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(2);
    expect(rawData.total).toBe(2);
    expect(nearJobIds).toEqual(expect.arrayContaining([1, 21]));
    expect(result.queryMeta.distanceThresholdKm).toBe(10);
    expect(result.queryMeta.distanceScanPages).toBe(2);
    expect(result.queryMeta.distanceScanTruncated).toBe(false);
  });

  it('should keep base filters when store-name fuzzy fallback re-queries (badcase 6a266b51536c9654027cbf40)', async () => {
    const storeJob = makeJobData({
      basicInfo: {
        jobId: 7,
        brandName: '成都你六姐',
        storeInfo: {
          storeName: '上海宝山正大乐城店',
          storeAddress: '上海市宝山区陆翔路111号',
          storeCityName: '上海',
          storeRegionName: '宝山区',
        },
      },
    });
    mockSpongeService.fetchJobs
      .mockResolvedValueOnce({ jobs: [], total: 0 })
      .mockResolvedValueOnce({ jobs: [storeJob], total: 1 });

    const result = await executeTool(mockContext, {
      ...defaultInput,
      cityNameList: ['上海'],
      regionNameList: ['宝山'],
      brandAliasList: ['成都你六姐'],
      storeNameList: ['正大乐城'],
    });

    expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(2);
    // 上游要求至少一个筛选条件：回退查询必须保留城市/品牌等范围筛选，只去掉门店名
    const fallbackParams = mockSpongeService.fetchJobs.mock.calls[1][0];
    expect(fallbackParams.cityNameList).toEqual(['上海']);
    expect(fallbackParams.regionNameList).toEqual(['宝山']);
    expect(fallbackParams.brandAliasList).toEqual(['成都你六姐']);
    expect(fallbackParams.storeNameList).toEqual([]);
    expect(result.queryMeta.storeMatchStrategy).toBe('local_fuzzy_match');
    expect(result.resultCount).toBe(1);
  });

  describe('multi-store same-brand rendering (badcase laybqxn4)', () => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const makeKfcJob = (jobId: number, storeName: string, distanceKm: number, wage: number) =>
      ({
        ...makeJobData({
          basicInfo: {
            jobId,
            brandId: 100,
            brandName: '肯德基',
            storeInfo: { storeName, storeAddress: '上海市虹桥', storeCityName: '上海' },
          },
          jobSalary: {
            salaryScenarioList: [
              {
                comprehensiveSalary: {
                  minComprehensiveSalary: wage,
                  maxComprehensiveSalary: wage + 5,
                  comprehensiveSalaryUnit: '元/时',
                },
              },
            ],
          },
        }),
        _distanceKm: distanceKm,
      }) as any;
    /* eslint-enable @typescript-eslint/no-explicit-any */

    it('emits ⚠️ 同品牌多门店 section in markdown when ≥2 stores share a brand', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [makeKfcJob(1, '绿地缤纷城店', 2.3, 17), makeKfcJob(2, '日月光店', 5.1, 17)],
        total: 2,
      });

      const result = await executeTool(mockContext, {
        ...defaultInput,
        location: { latitude: 31.21, longitude: 121.29 },
      });

      const md = result.markdown as string;
      expect(md).toContain('⚠️ 同品牌多门店');
      expect(md).toContain('肯德基 餐饮（绿地缤纷城店，2.3km，17-22元/时）');
      expect(md).toContain('肯德基 餐饮（日月光店，5.1km，17-22元/时）');
      expect(md).toContain('jobId: 1');
      expect(md).toContain('jobId: 2');
    });

    it('exposes multiStoreSameBrandGroups in queryMeta', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [makeKfcJob(1, '绿地缤纷城店', 2.3, 17), makeKfcJob(2, '日月光店', 5.1, 17)],
        total: 2,
      });

      const result = await executeTool(mockContext, {
        ...defaultInput,
        location: { latitude: 31.21, longitude: 121.29 },
      });

      expect(result.queryMeta.multiStoreSameBrandGroups).toEqual([
        expect.objectContaining({
          brandName: '肯德基',
          totalStoreCount: 2,
          requiresStoreDifferentiation: true,
          displayLines: [
            '肯德基 餐饮（绿地缤纷城店，2.3km，17-22元/时）',
            '肯德基 餐饮（日月光店，5.1km，17-22元/时）',
          ],
        }),
      ]);
    });

    it('counts two stores for three jobs while retaining all job cards', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          makeKfcJob(1, '绿地缤纷城店', 2.3, 17),
          makeKfcJob(2, '日月光店', 5.1, 18),
          makeKfcJob(3, '日月光店', 5.1, 24),
        ],
        total: 3,
      });

      const result = await executeTool(mockContext, {
        ...defaultInput,
        location: { latitude: 31.21, longitude: 121.29 },
      });

      expect(result.queryMeta.brandNearestStores[0].totalStoreCount).toBe(2);
      expect(result.queryMeta.multiStoreSameBrandGroups[0].totalStoreCount).toBe(2);
      expect(result.markdown).toContain('共 2 家');
      expect(result.markdown).toContain('17-22元/时');
      expect(result.markdown).toContain('18-23元/时');
      expect(result.markdown).toContain('24-29元/时');
    });

    it('does not emit warning section when each brand has only 1 store', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          makeKfcJob(1, '绿地缤纷城店', 2.3, 17),
          {
            ...makeJobData({
              basicInfo: {
                jobId: 2,
                brandId: 200,
                brandName: '麦当劳',
                storeInfo: { storeName: '徐汇店', storeCityName: '上海' },
              },
            }),
            _distanceKm: 3.0,
          },
        ],
        total: 2,
      });

      const result = await executeTool(mockContext, {
        ...defaultInput,
        location: { latitude: 31.21, longitude: 121.29 },
      });

      const md = result.markdown as string;
      expect(md).not.toContain('⚠️ 同品牌多门店');
      expect(result.queryMeta.multiStoreSameBrandGroups).toBeNull();
    });
  });

  describe('brand alias 同音回指 (badcase batch_6a0c074c536c9654029b6930)', () => {
    it('high confidence 单一匹配：候选人说"刘姐妹"实指上轮"成都你六姐"，工具回指并指示直接沿用', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });

      const ctxWithRecentBrands: JobListTestContext = {
        ...mockContext,
        recentBrandPool: ['成都你六姐', '奥乐齐'],
        currentUserMessage: '刘姐妹有岗吗',
      };

      const result = await executeTool(ctxWithRecentBrands, {
        ...defaultInput,
        cityNameList: ['上海'],
        brandAliasList: ['刘姐妹'],
      });

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
      expect(result._outcome).toContain('已自动回指');
      expect(result.aliasFuzzyMatch).not.toBeNull();
      expect(result.aliasFuzzyMatch.confidence).toBe('high');
      expect(result.aliasFuzzyMatch.suggestions[0].brandName).toBe('成都你六姐');
      expect(result.aliasFuzzyMatch.suggestions[0].sharedChars).toEqual(['姐']);
      expect(result._replyInstruction).toContain('直接按该品牌继续推进');
      // 高置信分支必须明确禁止 invite_to_group 拉群（语义检查："不要...invite_to_group"）
      expect(result._replyInstruction).toMatch(/不要[^。]*invite_to_group/);
      expect(result._replyInstruction).toContain('成都你六姐');
    });

    it('low confidence 多个相近匹配（分数完全相同）：要求反问澄清', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });

      // "肯德" 同时对"肯德基"和"肯德乐"得满分（共享[肯,德]+共享拼音[ken,de]）
      // → 两个候选 score 都=1，margin=0 < 0.15 → low confidence
      const ctxWithAmbiguousBrands: JobListTestContext = {
        ...mockContext,
        recentBrandPool: ['肯德基', '肯德乐'],
        currentUserMessage: '肯德有岗吗',
      };

      const result = await executeTool(ctxWithAmbiguousBrands, {
        ...defaultInput,
        cityNameList: ['上海'],
        brandAliasList: ['肯德'],
      });

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
      expect(result.aliasFuzzyMatch).not.toBeNull();
      expect(result.aliasFuzzyMatch.confidence).toBe('low');
      expect(result.aliasFuzzyMatch.suggestions).toHaveLength(2);
      expect(result._replyInstruction).toContain('列出实际候选品牌，用一句话请候选人选择');
      expect(result._replyInstruction).not.toContain('直接按该品牌继续推进');
    });

    it('no fuzzy match：候选人输入与最近推荐品牌完全无关，走不合作话术', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });

      const ctxWithUnrelatedBrand: JobListTestContext = {
        ...mockContext,
        recentBrandPool: ['奥乐齐'],
        currentUserMessage: '真功夫有岗吗',
      };

      const result = await executeTool(ctxWithUnrelatedBrand, {
        ...defaultInput,
        cityNameList: ['上海'],
        brandAliasList: ['真功夫'], // 与"奥乐齐"无任何同音/共享字
      });

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
      expect(result.aliasFuzzyMatch).toBeNull();
      expect(result.brandNotPartneredScript.nextAction).toBe('brand_not_partnered');
      expect(result._replyInstruction).toContain('禁止调用 invite_to_group');
    });

    it('no recentBrandPool：未传品牌池时不触发模糊匹配，走不合作话术', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });

      const result = await executeTool(
        { ...mockContext, currentUserMessage: '刘姐妹有岗吗' },
        {
          ...defaultInput,
          cityNameList: ['上海'],
          brandAliasList: ['刘姐妹'],
        },
      );

      expect(result.aliasFuzzyMatch).toBeNull();
      expect(result._replyInstruction).toContain('禁止调用 invite_to_group');
    });
  });

  describe.each<{
    name: string;
    stored?: CandidateScheduleConstraint;
    patch?: CandidateScheduleConstraint;
  }>([
    { name: '未提供条件' },
    { name: '空条件对象', stored: {}, patch: {} },
    {
      name: '已保存的撤销值',
      stored: {
        onlyWeekends: false,
        maxDaysPerWeek: null,
        includeAnyTags: [],
        excludeTags: [],
        availableWindow: null,
        unavailableWindow: null,
        minShiftHours: null,
        maxShiftHours: null,
      },
    },
    {
      name: '本轮撤销最后一个条件',
      stored: { availableWindow: { start: '18:00' } },
      patch: { availableWindow: null },
    },
  ])('无有效班次条件：$name', ({ stored, patch }) => {
    const context = {
      ...mockContext,
      currentUserMessage: '现在时间不限了',
      sessionFacts: { preferences: { schedule_constraint: stored } },
    } as JobListTestContext;
    const input = {
      ...defaultInput,
      cityNameList: ['北京'],
      candidateScheduleConstraint: patch,
      candidateScheduleCitation: { quote: '现在时间不限了' },
    } as typeof defaultInput;

    it('有岗位时不标记班次筛选，也不强制获取工作时间', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });

      const result = await executeTool(context, input);

      expect(result.resultCount).toBe(1);
      expect(result.queryMeta.scheduleFilter).toEqual({ applied: false });
      expect(mockSpongeService.fetchJobs.mock.calls[0][0]).toMatchObject({
        options: { includeWorkTime: false },
      });
    });

    it('无岗位时查询摘要不附加未明确的班次限制', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });

      const result = await executeTool(context, input);

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
      expect(result.noMatchScript.querySummary).toBe('岗位（北京）');
    });
  });

  describe('班次条件引用与事实核对', () => {
    it.each([
      ['可出勤时间：（只能周末上班）', true],
      ['2、可出勤时间：只能周末上班（平时要上课）', true],
      ['（2）可出勤时间：2.（我只能做周六日）', true],
      ['只能周末上班（09:00-18:00）', true],
      ['可出勤时间   ：只能周末上班（09:00-18:00）', true],
      ['可出勤时间备注：只能周末上班（09:00-18:00）', false],
      ['周末也能上班（09:00-18:00）', false],
      ['可出勤时间：我没说只能周末上班（09:00-18:00）', false],
      ['可出勤时间：我只考虑双休工作', false],
      ['可出勤时间：周末也能上', false],
      ['可出勤时间：不是只能周末', false],
    ])('表单须用候选人实际勾选的排他原话：%s', (quote, expected) => {
      const answer = {
        id: 'availability', jobId: 1, labelId: 10, labelTitle: '可出勤时间',
        value: '只能周末上班', quote: String(quote),
      };
      expect(verifyScheduleCitation({collectionAnswerIds: [answer.id]}, '', [answer], true)).toBe(expected);
    });

    it('引用 precheck 已验证的本人表单答案，免抄原话，并在后续查岗继续保留有效时间条件', async () => {
      const context = createToolContext({ turnInput: { currentUserMessage: '帮我看看其他岗位' } });
      context.ledger.recordCollectionAnswers(529230, [
        {
          id: 'verified-availability',
          jobId: 529230,
          labelId: 741,
          labelTitle: '每天可工作时间段',
          value: '07:00-16:00',
          quote: '每天可工作时间段：（07:00-16:00',
        },
      ]);
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          scheduledJob(1, '固定排班', [['08:00', '15:00']]),
          scheduledJob(2, '固定排班', [['16:00', '23:00']]),
        ],
        total: 2,
      });
      const query = {
        ...defaultInput,
        cityNameList: ['北京'],
        candidateScheduleConstraint: { availableWindow: { start: '07:00', end: '16:00' } },
        candidateScheduleCitation: { collectionAnswerIds: ['verified-availability'] },
      };
      const built = buildJobListTool(
        mockSpongeService as never,
        { recordEvent: jest.fn() } as never,
        { geocode: jest.fn() } as never,
      )(context);
      const run = (input: Record<string, unknown>) =>
        built.execute!(
          input as never,
          { toolCallId: 'form-reuse', messages: [] } as never,
        ) as ReturnType<typeof executeTool>;
      const result = await run(query);
      expect(result.resultCount).toBe(1);
      expect(result.queryMeta.scheduleFilter).toMatchObject({
        applied: true,
        candidateConstraint: { availableWindow: { start: '07:00', end: '16:00' } },
      });
      expect(context.ledger.jobs.scheduleConstraint).not.toHaveProperty('onlyWeekends');
      const next = await run({ ...defaultInput, cityNameList: ['北京'] });
      expect(next.resultCount).toBe(1);
      expect(next.queryMeta.scheduleFilter.applied).toBe(true);
    });

    it.each([
      ['周末也能上', '周末也能上'],
      ['我不是只能周末上班', '只能周末上班'],
      ['只有周末班吗？', '只有周末班'],
    ])('不把 %s 当作只能周末的证据', async (message, quote) => {
      const context = createToolContext({ turnInput: { currentUserMessage: message } });
      const result = await executeTool(context, {
        ...defaultInput,
        candidateScheduleConstraint: { onlyWeekends: true },
        candidateScheduleCitation: { quote },
      } as typeof defaultInput);
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_SCHEDULE_NO_PROVENANCE);
      expect(result._replyInstruction).toContain('去掉误设的 onlyWeekends');
      expect(context.ledger.jobs.scheduleConstraint).toBeUndefined();
      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
    });

    it('无效表单引用不能更改班次或调用岗位接口，回执提供修复出口', async () => {
      const context = createToolContext({ turnInput: { currentUserMessage: '继续查岗' } });
      const result = await executeTool(context, {
        ...defaultInput,
        candidateScheduleConstraint: { onlyWeekends: true },
        candidateScheduleCitation: { collectionAnswerIds: ['expired'] },
      } as typeof defaultInput);
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_SCHEDULE_NO_PROVENANCE);
      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
      expect(context.ledger.jobs.scheduleConstraint).toBeUndefined();
      expect(result.verifiedWorkAnswers).toEqual([]);
      expect(result._replyInstruction).not.toContain('去掉误设的 onlyWeekends');
    });
    it('已有标签重排和去重不要求本轮重新提供班次引用', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [scheduledJob(1, '固定排班', [['06:00', '10:00']])],
        total: 1,
      });
      const result = await executeTool(
        {
          ...mockContext,
          currentUserMessage: '帮我查北京的岗位',
          sessionFacts: {
            preferences: {
              schedule_constraint: {
                includeAnyTags: ['early', 'morning'],
                excludeTags: ['night', 'evening'],
              },
            },
          } as ToolBuildContext['archive']['sessionFacts'],
        },
        {
          ...defaultInput,
          candidateScheduleConstraint: {
            includeAnyTags: ['morning', 'early', 'early'],
            excludeTags: ['evening', 'night'],
          },
        } as typeof defaultInput,
      );
      expect(result.resultCount).toBe(1);
      expect(mockSpongeService.fetchJobs).toHaveBeenCalled();
    });

    describe.each([
      {
        name: '用工形式',
        hints: testTurnHints(testTurnHint('preferences.labor_form', '全职', '候选人要全职')),
        input: {},
        rejected: { basicInfo: { laborForm: '兼职' } },
        errorType: TOOL_ERROR_TYPES.JOB_LIST_LABOR_FORM_FILTER_EMPTY,
      },
      {
        name: '学生身份',
        hints: testTurnHints(testTurnHint('interview_info.is_student', true, '候选人是学生')),
        input: {},
        rejected: { hiringRequirement: { remark: '不招学生' } },
        errorType: TOOL_ERROR_TYPES.JOB_LIST_STUDENT_FILTER_EMPTY,
      },
      {
        name: '包住要求',
        hints: testTurnHints(),
        input: { requireAccommodation: true },
        rejected: { welfare: null },
        errorType: TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS,
      },
    ])('班次匹配的岗位仍须满足其他条件：$name', ({ hints, input, rejected, errorType }) => {
      it.each([false, true])(
        '其他条件排除全部岗位时返回对应空结果，含固定排班岗位=%s',
        async (withMatched) => {
          // 灵活排班区间 18:00–23:00 能在“18点后有空”内排出完整班次，班次本身匹配。
          const pending = {
            ...makeJobData(rejected),
            workTime: flexibleJob(1, '18:00', '23:00').workTime,
          };
          const matched = {
            ...makeJobData(rejected),
            basicInfo: { ...makeJobData(rejected).basicInfo, jobId: 2 },
            workTime: scheduledJob(2, '固定排班', [['18:00', '22:00']]).workTime,
          };
          const jobs = withMatched ? [pending, matched] : [pending];
          mockSpongeService.fetchJobs.mockResolvedValue({ jobs, total: jobs.length });
          const query = {
            ...defaultInput,
            cityNameList: ['北京'],
            ...input,
            candidateScheduleConstraint: { availableWindow: { start: '18:00' } },
            candidateScheduleCitation: { quote: '18点后有空' },
          };

          const result = await executeTool(
            mergeToolContext(mockContext, {
              turnInput: { currentUserMessage: '18点后有空' },
              ledger: { facts: { turnHints: hints } },
            }),
            query,
          );

          expect(result.errorType).toBe(errorType);
          expect(result.queryMeta).toMatchObject({
            scanComplete: true,
          });
        },
      );
    });
    it.each([
      { start: '18:00', end: '23:00', inPool: true },
      { start: '05:00', end: '23:00', inPool: true },
      { start: '05:00', end: '21:00', inPool: false },
    ])(
      '灵活排班区间内排得出落在候选人时段内的完整班次才进入推荐池：$start-$end',
      async ({ start, end, inPool }) => {
        const job = { ...makeJobData(), workTime: flexibleJob(1, start, end).workTime };
        mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });
        const recordFetchedJobs = jest.fn();
        const result = await executeTool(
          { ...mockContext, currentUserMessage: '18点后有空', recordFetchedJobs },
          {
            ...defaultInput,
            cityNameList: ['北京'],
            candidateScheduleConstraint: { availableWindow: { start: '18:00' } },
            candidateScheduleCitation: { quote: '18点后有空' },
          } as typeof defaultInput,
        );
        if (inPool) {
          expect(result.errorType).toBeUndefined();
          expect(result.resultCount).toBe(1);
          expect(recordFetchedJobs).toHaveBeenCalled();
        } else {
          expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_SCHEDULE_FILTER_EMPTY);
          expect(recordFetchedJobs).not.toHaveBeenCalled();
        }
        expect(result.queryMeta).not.toHaveProperty('unknownCount');
      },
    );
    it.each([undefined, { quote: '助手说只能晚班' }, { quote: '旧轮只能晚班' }])(
      '缺少本轮引用不能设置任何时间条件: %j',
      async (citation) => {
        const result = await executeTool({ ...mockContext, currentUserMessage: '几点上班？' }, {
          ...defaultInput,
          cityNameList: ['上海'],
          candidateScheduleConstraint: { availableWindow: { start: '18:00' } },
          candidateScheduleCitation: citation,
        } as typeof defaultInput);
        expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
        expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_SCHEDULE_NO_PROVENANCE);
        expect(result.noMatchScript).toBeUndefined();
      },
    );
    it('原话说到早班而模型只写了早班标签时，按固定映射补上上午班再筛选', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          scheduledJob(1, '固定排班', [['08:00', '12:00']]),
          scheduledJob(2, '固定排班', [['18:00', '22:00']]),
        ],
        total: 2,
      });
      const result = await executeTool({ ...mockContext, currentUserMessage: '有早班吗' }, {
        ...defaultInput,
        cityNameList: ['上海'],
        candidateScheduleConstraint: { includeAnyTags: ['early'] },
        candidateScheduleCitation: { quote: '有早班吗' },
      } as typeof defaultInput);
      expect(result.queryMeta.scheduleFilter.candidateConstraint).toMatchObject({
        includeAnyTags: ['early', 'morning'],
      });
      expect(result.resultCount).toBe(1);
    });
    it('正确引用放行并强制取得workTime', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [scheduledJob(1, '固定排班', [['18:00', '22:00']])],
        total: 1,
      });
      const result = await executeTool({ ...mockContext, currentUserMessage: '18点后有空' }, {
        ...defaultInput,
        candidateScheduleConstraint: { availableWindow: { start: '18:00' } },
        candidateScheduleCitation: { quote: '18点后有空' },
      } as typeof defaultInput);
      expect(mockSpongeService.fetchJobs).toHaveBeenCalledWith(
        expect.objectContaining({ options: expect.objectContaining({ includeWorkTime: true }) }),
        undefined,
        expect.any(AbortSignal),
      );
      expect(result.resultCount).toBe(1);
    });
    it.each([
      { includeWorkTime: true, sessionFacts: undefined, expected: true },
      { includeWorkTime: false, sessionFacts: undefined, expected: false },
      {
        includeWorkTime: false,
        sessionFacts: { preferences: { schedule_constraint: { includeAnyTags: ['evening'] } } },
        expected: true,
      },
    ])(
      'inspect默认取班次，仅问其他事实且无班次条件时尊重显式关闭：%j',
      async ({ includeWorkTime, sessionFacts, expected }) => {
        mockSpongeService.fetchJobs.mockResolvedValue({
          jobs: [scheduledJob(1, '固定排班', [['18:00', '22:00']])],
          total: 1,
        });
        const ctx = normalizeContext({ ...mockContext, sessionFacts: sessionFacts as never });
        const result = await executeTool(ctx, {
          ...defaultInput,
          purpose: 'inspect',
          jobIdList: [1],
          includeWorkTime,
        } as typeof defaultInput);
        expect(result.errorType).toBeUndefined();
        expect(mockSpongeService.fetchJobs.mock.calls[0][0].options.includeWorkTime).toBe(expected);
      },
    );
    it('inspect附上与推荐卡片同源的班次行，组合排班保留全部档位与选择方式', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          scheduledJob(1, '组合排班制', [
            ['07:00', '15:00'],
            ['15:00', '23:00'],
          ]),
        ],
        total: 1,
      });
      const result = await executeTool(mockContext, {
        ...defaultInput,
        purpose: 'inspect',
        jobIdList: [1],
      } as typeof defaultInput);
      expect(result.shiftLines).toEqual([
        { jobId: 1, shiftLine: '07:00-15:00 / 15:00-23:00 二选一' },
      ]);
      expect(result._replyInstruction ?? result.replyInstruction).toContain('shiftLines');
    });
    it('inspect返回的岗位事实同样替换公司旧称', async () => {
      const job = scheduledJob(1, '固定排班', [['18:00', '22:00']]);
      job.basicInfo = { ...job.basicInfo, brandName: '独立日餐饮', storeName: '独立日餐饮一店' };
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });
      const result = await executeTool(mockContext, {
        ...defaultInput,
        purpose: 'inspect',
        jobIdList: [1],
      } as typeof defaultInput);
      expect(result.markdown).toContain('独立客餐饮');
      expect(result.markdown).not.toContain('独立日');
    });
    it.each([{ ids: [] }, { ids: [1] }])(
      'inspect缺少部分或全部指定岗位时不返回成功事实：%j',
      async ({ ids }) => {
        mockSpongeService.fetchJobs.mockResolvedValue({
          jobs: ids.map((id) => scheduledJob(id, '固定排班', [['08:00', '16:00']])),
          total: ids.length,
        });
        const result = await executeTool(mockContext, {
          ...defaultInput,
          purpose: 'inspect',
          jobIdList: [1, 2],
        } as typeof defaultInput);
        expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_FETCH_FAILED);
        expect(result.missingJobIds).toEqual(ids.length ? [2] : [1, 2]);
        expect(result.markdown).toBeUndefined();
        expect(result._replyInstruction).toContain('不能用历史岗位摘要');
      },
    );
    it('inspect返回不匹配岗位事实，不写推荐池或推荐事件', async () => {
      const recordFetchedJobs = jest.fn();
      const recordEvent = jest.fn();
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [scheduledJob(1, '固定排班', [['08:00', '16:00']])],
        total: 1,
      });
      const ctx = normalizeContext({
        ...mockContext,
        recordFetchedJobs,
        sessionFacts: {
          preferences: { schedule_constraint: { availableWindow: { start: '18:00' } } },
        } as never,
      });
      const built = buildJobListTool(
        mockSpongeService as never,
        { recordEvent } as never,
        { geocode: jest.fn() } as never,
      )(ctx);
      const result = (await built.execute!(
        { ...defaultInput, purpose: 'inspect', jobIdList: [1] } as never,
        {} as never,
      )) as Awaited<ReturnType<typeof executeTool>>;
      expect(result.resultCount).toBe(1);
      expect(result.markdown).toContain('08:00-16:00');
      expect(result.queryMeta.scheduleFilter.assessments[0].status).toBe('unmatched');
      expect(recordFetchedJobs).not.toHaveBeenCalled();
      expect(recordEvent).not.toHaveBeenCalled();
    });
    it('灵活排班区间内排不出候选人时段内的完整班次时按排班不符给出确定结论，不说附近没岗', async () => {
      // 区间 05:00-23:00、每班 4 小时：20 点后开始排不满一班。
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [flexibleJob()], total: 1 });
      const result = await executeTool({ ...mockContext, currentUserMessage: '20点后有空' }, {
        ...defaultInput,
        candidateScheduleConstraint: { availableWindow: { start: '20:00' } },
        candidateScheduleCitation: { quote: '20点后有空' },
      } as typeof defaultInput);
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_SCHEDULE_FILTER_EMPTY);
      expect(result.queryMeta).not.toHaveProperty('unknownCount');
      expect(result.queryMeta.scheduleFilter.excludedExamples).toEqual([
        expect.objectContaining({ reason: expect.stringContaining('排不出一个') }),
      ]);
      expect(result.noMatchScript.candidateMessage).toContain('有 1 家在招');
      expect(result.noMatchScript.candidateMessage).not.toContain('没找到');
    });
    it.each([false, true])('门店模糊回退仍扫描后页，班次约束=%s', async (withSchedule) => {
      const first = Array.from({ length: 20 }, (_, i) => {
        const job = scheduledJob(i + 1, '固定排班', [['19:00', '22:00']]);
        job.basicInfo.storeInfo = { storeName: '其他店' };
        return job;
      });
      const target = scheduledJob(21, '固定排班', [['19:00', '22:00']]);
      target.basicInfo.storeInfo = { storeName: '目标门店' };
      mockSpongeService.fetchJobs
        .mockResolvedValueOnce({ jobs: [], total: 0 })
        .mockResolvedValueOnce({ jobs: first, total: 21 })
        .mockResolvedValueOnce({ jobs: [target], total: 21 });
      const result = await executeTool({ ...mockContext, currentUserMessage: '18点后有空' }, {
        ...defaultInput,
        cityNameList: ['上海'],
        storeNameList: ['目标'],
        candidateScheduleConstraint: withSchedule
          ? { availableWindow: { start: '18:00' } }
          : undefined,
        candidateScheduleCitation: { quote: '18点后有空' },
      } as typeof defaultInput);
      expect(result.resultCount).toBe(1);
      expect(result.queryMeta).toMatchObject({
        upstreamTotal: 21,
        scannedCount: 21,
        scanComplete: true,
      });
      expect(mockSpongeService.fetchJobs.mock.calls[2][0]).toMatchObject({
        cityNameList: ['上海'],
        storeNameList: [],
        pageNum: 2,
      });
    });
    it('补页后只返回排序后的20条，匹配总数单独记录', async () => {
      const all = Array.from({ length: 45 }, (_, i) =>
        scheduledJob(i + 1, '固定排班', [['19:00', '22:00']]),
      );
      all[44] = flexibleJob(45);
      mockSpongeService.fetchJobs.mockImplementation(async ({ pageNum = 1 }) => ({
        jobs: all.slice((pageNum - 1) * 20, pageNum * 20),
        total: all.length,
      }));
      const recordFetchedJobs = jest.fn();
      const context = {
        ...mockContext,
        currentUserMessage: '优先灵活排班',
        recordFetchedJobs,
      };
      const result = await executeTool(context, {
        ...defaultInput,
        cityNameList: ['上海'],
        responseFormat: ['markdown', 'rawData'],
        candidateScheduleConstraint: { preferFlexibleSchedule: true },
        candidateScheduleCitation: { quote: '优先灵活排班' },
      } as typeof defaultInput);
      expect(result.resultCount).toBe(20);
      expect(result.rawData.result).toHaveLength(20);
      expect(result.rawData.result[0].workTime.dayWorkTime.arrangementType).toBe('灵活排班');
      expect(result.queryMeta).toMatchObject({
        scannedCount: 45,
        matchedCount: 45,
        returnedCount: 20,
        hasMoreMatches: true,
      });
      expect(recordFetchedJobs.mock.calls[0][0]).toHaveLength(20);
      expect(result.markdown).toContain('本次展示排序后的前 20 个');
    });
    it('单个岗位班次数据异常只剔除该岗位，其余岗位照常推荐并回执剔除明细', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [scheduledJob(1, '固定排班', [['19:00', '22:00']])],
        total: 2,
        skippedInvalidWorkTime: [{ jobId: 2, brandName: 'KFC', reason: '班次起止钟点相同' }],
      });
      const result = await executeTool({ ...mockContext, currentUserMessage: '18点后有空' }, {
        ...defaultInput,
        cityNameList: ['上海'],
        candidateScheduleConstraint: { availableWindow: { start: '18:00' } },
        candidateScheduleCitation: { quote: '18点后有空' },
      } as typeof defaultInput);
      expect(mockSpongeService.fetchJobs).toHaveBeenCalledWith(
        expect.objectContaining({
          invalidWorkTime: 'skip',
          options: expect.objectContaining({ includeWorkTime: true }),
        }),
        undefined,
        expect.any(AbortSignal),
      );
      expect(result.resultCount).toBe(1);
      expect(result.queryMeta).toMatchObject({
        scanComplete: true,
        skippedInvalidWorkTime: 1,
        invalidWorkTimeSkipped: { count: 1, jobIds: [2] },
      });
    });
    it('只剩班次数据异常的岗位时不断言无岗', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [],
        total: 1,
        skippedInvalidWorkTime: [{ jobId: 2, brandName: 'KFC', reason: '班次起止钟点相同' }],
      });
      const result = await executeTool({ ...mockContext, currentUserMessage: '18点后有空' }, {
        ...defaultInput,
        cityNameList: ['上海'],
        candidateScheduleConstraint: { availableWindow: { start: '18:00' } },
        candidateScheduleCitation: { quote: '18点后有空' },
      } as typeof defaultInput);
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_QUERY_INCOMPLETE);
      expect(result.noMatchScript).toBeUndefined();
      expect(result._replyInstruction).toContain('班次信息异常');
      expect(result._replyInstruction).toContain('按剔除的编号补查');
      const built = buildJobListTool(
        mockSpongeService as never,
        { recordEvent: jest.fn() } as never,
        { geocode: jest.fn() } as never,
      )(mockContext) as unknown as {
        toModelOutput: (options: { output: unknown }) => {
          value: { queryMeta: { invalidWorkTimeSkipped: unknown } };
        };
      };
      const model = built.toModelOutput({ output: result });
      expect(model.value.queryMeta.invalidWorkTimeSkipped).toEqual({ count: 1 });
      expect(result.queryMeta).toMatchObject({ invalidWorkTimeSkipped: { count: 1, jobIds: [2] } });
    });
    it('名称查询只返回班次异常岗位时不按 0 条做简名重试，也不断言无岗', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [],
        total: 1,
        skippedInvalidWorkTime: [{ jobId: 77, brandName: '乐高', reason: '班次起止钟点相同' }],
      });
      const result = await executeTool(mockContext, {
        ...defaultInput,
        cityNameList: ['上海'],
        searchJobName: '乐高乐园',
        includeWorkTime: true,
      } as typeof defaultInput);
      expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(1);
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_QUERY_INCOMPLETE);
      expect(result.noMatchScript).toBeUndefined();
      expect(result.queryMeta?.searchNameShortened ?? null).toBeNull();
    });
    it('同一工具实例多次调用时，剔除明细只属于本次调用', async () => {
      const built = buildJobListTool(
        mockSpongeService as never,
        { recordEvent: jest.fn() } as never,
        { geocode: jest.fn().mockResolvedValue(null) } as never,
      )(normalizeContext({ ...mockContext, currentUserMessage: '18点后有空' }));
      const run = () =>
        built.execute!(
          {
            ...defaultInput,
            cityNameList: ['上海'],
            candidateScheduleConstraint: { availableWindow: { start: '18:00' } },
            candidateScheduleCitation: { quote: '18点后有空' },
          } as never,
          {} as never,
        ) as Promise<Awaited<ReturnType<typeof executeTool>>>;
      mockSpongeService.fetchJobs
        .mockResolvedValueOnce({
          jobs: [scheduledJob(1, '固定排班', [['19:00', '22:00']])],
          total: 2,
          skippedInvalidWorkTime: [{ jobId: 2, brandName: 'KFC', reason: '班次起止钟点相同' }],
        })
        .mockResolvedValueOnce({
          jobs: [scheduledJob(1, '固定排班', [['19:00', '22:00']])],
          total: 1,
        });
      expect((await run()).queryMeta.invalidWorkTimeSkipped).toEqual({ count: 1, jobIds: [2] });
      expect((await run()).queryMeta).not.toHaveProperty('invalidWorkTimeSkipped');
    });
    it('核对的指定岗位班次数据异常时说明需修数据，不当作停招', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [],
        total: 1,
        skippedInvalidWorkTime: [{ jobId: 2, brandName: 'KFC', reason: '班次起止钟点相同' }],
      });
      const result = await executeTool(mockContext, {
        ...defaultInput,
        purpose: 'inspect',
        jobIdList: [2],
      } as typeof defaultInput);
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_FETCH_FAILED);
      expect(result.invalidWorkTimeJobIds).toEqual([2]);
      expect(result._replyInstruction).toContain('班次数据有误');
      expect(result._replyInstruction).toContain('不能据此断言岗位已停招');
    });
    it('后页契约错误不能返回第一页推荐或写入候选池', async () => {
      const recordFetchedJobs = jest.fn();
      mockSpongeService.fetchJobs
        .mockResolvedValueOnce({
          jobs: Array.from({ length: 20 }, (_, i) =>
            scheduledJob(i + 1, '固定排班', [['19:00', '22:00']]),
          ),
          total: 40,
        })
        .mockRejectedValueOnce(new SpongeResponseContractError('缺少data'));
      const result = await executeTool(
        {
          ...mockContext,
          currentUserMessage: '18点后有空',
          recordFetchedJobs,
        },
        {
          ...defaultInput,
          cityNameList: ['上海'],
          candidateScheduleConstraint: { availableWindow: { start: '18:00' } },
          candidateScheduleCitation: { quote: '18点后有空' },
        } as typeof defaultInput,
      );
      expect(result.success).toBe(false);
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_FETCH_FAILED);
      expect(result._replyInstruction).toContain('需数据源团队修复');
      expect(recordFetchedJobs).not.toHaveBeenCalled();
    });
    it('第一页不符仍查询第二页，不改变城市品牌和条件', async () => {
      const first = Array.from({ length: 20 }, (_, i) =>
        scheduledJob(i + 1, '固定排班', [['08:00', '12:00']]),
      );
      mockSpongeService.fetchJobs
        .mockResolvedValueOnce({ jobs: first, total: 21 })
        .mockResolvedValueOnce({
          jobs: [scheduledJob(21, '固定排班', [['19:00', '22:00']])],
          total: 21,
        });
      const result = await executeTool({ ...mockContext, currentUserMessage: '18点后有空' }, {
        ...defaultInput,
        cityNameList: ['上海'],
        candidateScheduleConstraint: { availableWindow: { start: '18:00' } },
        candidateScheduleCitation: { quote: '18点后有空' },
      } as typeof defaultInput);
      expect(result.resultCount).toBe(1);
      expect(result.queryMeta).toMatchObject({
        upstreamTotal: 21,
        scannedCount: 21,
        scanComplete: true,
      });
      expect(mockSpongeService.fetchJobs.mock.calls[1][0]).toMatchObject({
        cityNameList: ['上海'],
        pageNum: 2,
      });
    });
    it('补页扫描200条时只回传展示岗位的班次评估，剔除岗位只给样例和计数', async () => {
      const all = Array.from({ length: 200 }, (_, i) =>
        scheduledJob(i + 1, '固定排班', i % 2 === 0 ? [['19:00', '22:00']] : [['08:00', '12:00']]),
      );
      mockSpongeService.fetchJobs.mockImplementation(async ({ pageNum = 1 }) => ({
        jobs: all.slice((pageNum - 1) * 20, pageNum * 20),
        total: all.length,
      }));
      const result = await executeTool({ ...mockContext, currentUserMessage: '18点后有空' }, {
        ...defaultInput,
        cityNameList: ['上海'],
        responseFormat: ['markdown', 'rawData'],
        candidateScheduleConstraint: { availableWindow: { start: '18:00' } },
        candidateScheduleCitation: { quote: '18点后有空' },
      } as typeof defaultInput);

      const displayedIds = result.rawData.result.map(
        (job: { basicInfo: { jobId: number } }) => job.basicInfo.jobId,
      );
      const filter = result.queryMeta.scheduleFilter;
      expect(result.queryMeta).toMatchObject({ scannedCount: 200, matchedCount: 100 });
      expect(displayedIds).toHaveLength(20);
      expect(filter.assessments.map((item: { jobId: number }) => item.jobId)).toEqual(displayedIds);
      expect(filter.statusCounts).toEqual({ matched: 100, unmatched: 100 });
      expect(filter).toMatchObject({ excludedCount: 100 });
      expect(filter).not.toHaveProperty('unknownSchedules');
      expect(filter.excludedExamples).toHaveLength(5);
      expect(JSON.stringify(filter).length).toBeLessThan(4000);
    });
    it('模型关闭基本信息时补页仍取得岗位ID，不误报海绵契约错误', async () => {
      const all = Array.from({ length: 21 }, (_, i) =>
        scheduledJob(i + 1, '固定排班', [['19:00', '22:00']]),
      );
      mockSpongeService.fetchJobs.mockImplementation(
        async ({
          pageNum = 1,
          options,
        }: {
          pageNum?: number;
          options?: { includeBasicInfo?: boolean };
        }) => ({
          jobs: all
            .slice((pageNum - 1) * 20, pageNum * 20)
            .map((job) => (options?.includeBasicInfo ? job : { ...job, basicInfo: null })),
          total: all.length,
        }),
      );
      const result = await executeTool({ ...mockContext, currentUserMessage: '18点后有空' }, {
        ...defaultInput,
        cityNameList: ['上海'],
        includeBasicInfo: false,
        candidateScheduleConstraint: { availableWindow: { start: '18:00' } },
        candidateScheduleCitation: { quote: '18点后有空' },
      } as typeof defaultInput);

      expect(result.errorType).toBeUndefined();
      expect(result.queryMeta).toMatchObject({ scannedCount: 21, matchedCount: 21 });
      expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(2);
      for (const [params] of mockSpongeService.fetchJobs.mock.calls) {
        expect(params.options.includeBasicInfo).toBe(true);
      }
    });
  });

  describe('等价空值不视为班次条件变更', () => {
    const run = (saved: Record<string, unknown>, patch: Record<string, unknown>) => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [scheduledJob(1, '固定排班', [['18:00', '21:00']])],
        total: 1,
      });
      return executeTool(
        {
          ...mockContext,
          currentUserMessage: '再推荐几个',
          sessionFacts: {
            preferences: { schedule_constraint: saved },
          } as ToolBuildContext['archive']['sessionFacts'],
        },
        {
          ...defaultInput,
          cityNameList: ['上海'],
          candidateScheduleConstraint: patch,
        } as typeof defaultInput,
      );
    };
    it.each([
      { availableWindow: null },
      { unavailableWindow: null },
      { excludeTags: [] },
      { onlyWeekends: false },
      { preferFlexibleSchedule: false },
      { minShiftHours: null, maxShiftHours: null },
      { maxDaysPerWeek: null },
      { includeAnyTags: ['evening', 'evening'], excludeTags: [], availableWindow: null },
    ])('已保存晚班，再推荐时多传 %j 不要求本轮引用', async (patch) => {
      const result = await run({ includeAnyTags: ['evening'] }, patch);
      expect(result.errorType).toBeUndefined();
      expect(result.resultCount).toBe(1);
    });
    it('时段 endDayOffset:0 与省略等价', async () => {
      const result = await run(
        { availableWindow: { start: '18:00' } },
        { availableWindow: { start: '18:00', endDayOffset: 0 } },
      );
      expect(result.errorType).toBeUndefined();
      expect(result.resultCount).toBe(1);
    });
    it.each([
      { includeAnyTags: ['evening'], excludeTags: ['night'] },
      { includeAnyTags: [] },
      { availableWindow: { start: '18:00' } },
    ])('有效条件真的变化仍要求本轮引用：%j', async (patch) => {
      const result = await run({ includeAnyTags: ['evening'] }, patch);
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_SCHEDULE_NO_PROVENANCE);
      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
    });
    it('撤销待确认的旧时段是实际变化，仍要求本轮引用', async () => {
      const result = await run({ onlyEvenings: true }, { availableWindow: null });
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_SCHEDULE_NO_PROVENANCE);
    });
  });

  describe.each([
    {
      name: '品牌等值包含',
      input: { brandAliasList: ['KFC'], brandFilterMode: 'enforce' },
      facts: {},
      rejected: { basicInfo: { brandName: '史伟莎' } },
      accepted: { basicInfo: { brandName: 'KFC' } },
    },
    {
      name: '品牌排除',
      input: { brandAliasList: ['KFC'], brandFilterMode: 'exclude' },
      facts: {},
      rejected: { basicInfo: { brandName: 'KFC' } },
      accepted: { basicInfo: { brandName: '史伟莎' } },
    },
    {
      name: '用工形式',
      input: {},
      facts: { preferences: { labor_form: '全职' } },
      rejected: { basicInfo: { laborForm: '兼职' } },
      accepted: { basicInfo: { laborForm: '全职' } },
    },
    {
      name: '学生身份',
      input: {},
      facts: { interview_info: { is_student: true } },
      rejected: { basicInfo: {}, hiringRequirement: { remark: '不招学生' } },
      accepted: { basicInfo: {} },
    },
  ])('无班次条件的本地筛选补页：$name', ({ input, facts, rejected, accepted }) => {
    const context = { ...mockContext, sessionFacts: facts } as JobListTestContext;
    const query = { ...defaultInput, cityNameList: ['北京'], ...input } as typeof defaultInput;
    const first = Array.from({ length: 20 }, (_, i) =>
      makeJobData({ ...rejected, basicInfo: { ...rejected.basicInfo, jobId: i + 1 } }),
    );

    it('第一页全被过滤仍能找到第二页岗位', async () => {
      mockSpongeService.fetchJobs
        .mockResolvedValueOnce({ jobs: first, total: 21 })
        .mockResolvedValueOnce({
          jobs: [makeJobData({ ...accepted, basicInfo: { ...accepted.basicInfo, jobId: 21 } })],
          total: 21,
        });

      const result = await executeTool(context, query);

      expect(result.resultCount).toBe(1);
      expect(result.queryMeta).toMatchObject({
        upstreamTotal: 21,
        scannedCount: 21,
        scanComplete: true,
        scheduleFilter: { applied: false },
      });
      expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(2);
      expect(mockSpongeService.fetchJobs.mock.calls[1][0]).toMatchObject({
        ...mockSpongeService.fetchJobs.mock.calls[0][0],
        pageNum: 2,
        pageSize: 20,
      });
    });

    it('后页失败不能断言全范围没有岗位', async () => {
      mockSpongeService.fetchJobs
        .mockResolvedValueOnce({ jobs: first, total: 21 })
        .mockRejectedValueOnce(new Error('page 2 unavailable'));

      const result = await executeTool(context, query);

      expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(2);
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_QUERY_INCOMPLETE);
      expect(result.queryMeta).toMatchObject({ scanComplete: false, stopReason: 'page_error' });
      expect(result.noMatchScript).toBeUndefined();
    });
  });

  it('没有本地硬筛选时不额外扫描后页', async () => {
    mockSpongeService.fetchJobs.mockResolvedValueOnce({
      jobs: Array.from({ length: 20 }, (_, i) => makeJobData({ basicInfo: { jobId: i + 1 } })),
      total: 21,
    });

    const result = await executeTool(mockContext, { ...defaultInput, cityNameList: ['北京'] });

    expect(mockSpongeService.fetchJobs).toHaveBeenCalledTimes(1);
    expect(result.queryMeta).toMatchObject({ scanComplete: false, stopReason: 'not_scanned' });
  });

  describe('乡镇/街道级地名误当 regionNameList (badcase batch_6a2fabf0536c9654020e6683)', () => {
    it('候选人答"川沙"被塞进 regionNameList 查 0 条：引导先 geocode 而非拉群收口', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });

      const result = await executeTool(mockContext, {
        ...defaultInput,
        cityNameList: ['上海'],
        regionNameList: ['川沙'],
      });

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_REGION_NEEDS_GEOCODE);
      expect(result._replyInstruction).toContain('geocode');
      // 明确指示「不要直接 invite_to_group 拉群」，而非引导拉群
      expect(result._replyInstruction).toContain('不要直接 invite_to_group');
      expect(result.suspectedRegions).toEqual(['川沙']);
    });

    it('区名简称"浦东"同样引导 geocode 拿规范全称再查', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });

      const result = await executeTool(mockContext, {
        ...defaultInput,
        cityNameList: ['上海'],
        regionNameList: ['浦东'],
      });

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_REGION_NEEDS_GEOCODE);
    });

    it('规范区级名"浦东新区"命中 0 条：照旧走 noMatchScript 拉群，不再 geocode', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });

      const result = await executeTool(mockContext, {
        ...defaultInput,
        cityNameList: ['上海'],
        regionNameList: ['浦东新区'],
      });

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_NO_RESULTS);
      expect(result._replyInstruction).toContain('不得调用 invite_to_group');
    });

    it('乡镇级 region + 已有坐标时不触发 geocode 引导（坐标已足够定位）', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });

      const result = await executeTool(mockContext, {
        ...defaultInput,
        cityNameList: ['上海'],
        regionNameList: ['川沙'],
        location: { longitude: 121.69, latitude: 31.19 },
      });

      expect(result.errorType).not.toBe(TOOL_ERROR_TYPES.JOB_LIST_REGION_NEEDS_GEOCODE);
    });
  });

  describe('同轮查询延续已验证班次条件', () => {
    const run = (context: ToolBuildContext, input: Record<string, unknown>) => {
      const builder = buildJobListTool(
        mockSpongeService as never,
        { recordEvent: jest.fn() } as never,
        { geocode: jest.fn() } as never,
      );
      // 每次重建工具但沿用本轮账本，覆盖工具重试和生成器重入。
      return builder(context).execute!(
        { ...defaultInput, ...input } as never,
        {
          toolCallId: 'test',
          messages: [],
        } as never,
      ) as Promise<{
        errorType?: string;
        missingJobIds?: number[];
        noMatchScript?: unknown;
        _replyInstruction?: string;
        resultCount?: number;
        queryMeta: {
          scheduleFilter: { applied: boolean; candidateConstraint?: CandidateScheduleConstraint };
        };
      }>;
    };
    it('已知岗位查空后撤销值仍保留，后续省略不会复活旧限制', async () => {
      const context = createToolContext({
        archive: {
          sessionFacts: {
            preferences: {
              schedule_constraint: { availableWindow: { start: '07:00', end: '14:00' } },
            },
          } as ToolBuildContext['archive']['sessionFacts'],
        },
        turnInput: { currentUserMessage: '现在全天都能上班' },
      });
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [], total: 0 });
      const first = await run(context, {
        jobIdList: [1],
        candidateScheduleConstraint: { availableWindow: null },
        candidateScheduleCitation: { quote: '现在全天都能上班' },
      });
      expect(first.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_FETCH_FAILED);
      expect(first.missingJobIds).toEqual([1]);
      expect(first.noMatchScript).toBeUndefined();
      expect(first._replyInstruction).toContain('本轮不要自动改查');
      expect(context.ledger.drain().jobs.scheduleConstraint).toEqual({ availableWindow: null });
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [scheduledJob(1, '固定排班', [['18:00', '22:00']])],
        total: 1,
      });
      const second = await run(context, {});
      expect(second.resultCount).toBe(1);
      expect(second.queryMeta.scheduleFilter).toEqual({ applied: false });
    });
    it('后续省略条件仍排除夜班，新一轮账本不会继承上轮临时状态', async () => {
      const context = createToolContext({ turnInput: { currentUserMessage: '不做夜班' } });
      const response = {
        jobs: [
          scheduledJob(1, '固定排班', [['09:00', '14:00']]),
          scheduledJob(2, '固定排班', [['22:00', '02:00']]),
        ],
        total: 2,
      };
      mockSpongeService.fetchJobs.mockResolvedValue(response);
      const first = await run(context, {
        candidateScheduleConstraint: { excludeTags: ['night'] },
        candidateScheduleCitation: { quote: '不做夜班' },
      });
      const second = await run(context, {});
      expect(first.resultCount).toBe(1);
      expect(second.resultCount).toBe(1);
      expect(second.queryMeta.scheduleFilter.candidateConstraint).toEqual({
        excludeTags: ['night'],
      });
      expect(createToolContext().ledger.jobs.scheduleConstraint).toBeUndefined();
    });
    it('无本轮引用的撤销不能污染后续查询', async () => {
      const context = createToolContext({
        archive: {
          sessionFacts: {
            preferences: { schedule_constraint: { excludeTags: ['night'] } },
          } as ToolBuildContext['archive']['sessionFacts'],
        },
        turnInput: { currentUserMessage: '帮我再查一下' },
      });
      const first = await run(context, { candidateScheduleConstraint: { excludeTags: [] } });
      expect(first.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_SCHEDULE_NO_PROVENANCE);
      expect(context.ledger.jobs.scheduleConstraint).toBeUndefined();
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [scheduledJob(1, '固定排班', [['09:00', '14:00']])],
        total: 1,
      });
      const second = await run(context, {});
      expect(second.queryMeta.scheduleFilter.candidateConstraint).toEqual({
        excludeTags: ['night'],
      });
    });
  });

  describe('灵活排班排序偏好跨轮延续', () => {
    const context = () =>
      ({
        ...mockContext,
        currentUserMessage: '再给我看看其他岗位',
        sessionFacts: { preferences: { schedule_constraint: { preferFlexibleSchedule: true } } },
      }) as JobListTestContext;
    beforeEach(() =>
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [scheduledJob(1, '固定排班', [['09:00', '14:00']]), flexibleJob(2)],
        total: 2,
      }),
    );
    it('历史优先排序无需本轮引用，也不筛掉固定班岗位', async () => {
      const result = await executeTool(context(), {
        ...defaultInput,
        responseFormat: ['markdown', 'rawData'],
      });
      expect(result.resultCount).toBe(2);
      expect(
        result.rawData.result.map((job: { basicInfo: { jobId: number } }) => job.basicInfo.jobId),
      ).toEqual([2, 1]);
      expect(result.queryMeta.scheduleFilter).toEqual({ applied: false });
      expect(mockSpongeService.fetchJobs.mock.calls[0][0].options.includeWorkTime).toBe(true);
    });
    it('未经候选人本轮原话不能清除已保存的排序偏好', async () => {
      const result = await executeTool(context(), {
        ...defaultInput,
        candidateScheduleConstraint: { preferFlexibleSchedule: false },
      } as typeof defaultInput);
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_SCHEDULE_NO_PROVENANCE);
      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
    });
    it('候选人明确取消后恢复原始排序', async () => {
      const result = await executeTool(
        { ...context(), currentUserMessage: '不需要优先灵活排班了' },
        {
          ...defaultInput,
          responseFormat: ['markdown', 'rawData'],
          candidateScheduleConstraint: { preferFlexibleSchedule: false },
          candidateScheduleCitation: { quote: '不需要优先灵活排班了' },
        } as typeof defaultInput,
      );
      expect(
        result.rawData.result.map((job: { basicInfo: { jobId: number } }) => job.basicInfo.jobId),
      ).toEqual([1, 2]);
    });
  });

  describe('班次条件跨轮增改撤销', () => {
    const previous = {
      onlyWeekends: true,
      includeAnyTags: ['evening'],
      availableWindow: { start: '18:00' },
    };
    const ctx = () =>
      ({
        ...mockContext,
        currentUserMessage: '现在时间不限了',
        sessionFacts: { preferences: { schedule_constraint: previous } },
      }) as JobListTestContext;
    beforeEach(() => {
      const job = scheduledJob(1, '固定排班', [['18:00', '22:00']]);
      job.workTime = { ...job.workTime, weekAndMonthWorkTime: { perWeekWorkDays: 2 } };
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [job], total: 1 });
    });
    it('省略沿用已有条件，无需把历史原话冒充当前引用', async () => {
      const result = await executeTool(ctx(), {
        ...defaultInput,
        candidateScheduleConstraint: {},
      } as typeof defaultInput);
      expect(result.queryMeta.scheduleFilter.candidateConstraint).toEqual(previous);
    });
    it('撤销日内时间不抹除周末条件', async () => {
      const result = await executeTool(ctx(), {
        ...defaultInput,
        candidateScheduleConstraint: { includeAnyTags: [], availableWindow: null },
        candidateScheduleCitation: { quote: '现在时间不限了' },
      } as typeof defaultInput);
      expect(result.queryMeta.scheduleFilter.candidateConstraint).toEqual({
        onlyWeekends: true,
        includeAnyTags: [],
        availableWindow: null,
      });
    });
    it('新字段替换同字段，未提及条件保留', async () => {
      const result = await executeTool({ ...ctx(), currentUserMessage: '下午到晚上都行' }, {
        ...defaultInput,
        candidateScheduleConstraint: {
          includeAnyTags: ['afternoon', 'evening'],
          availableWindow: null,
        },
        candidateScheduleCitation: { quote: '下午到晚上都行' },
      } as typeof defaultInput);
      expect(result.queryMeta.scheduleFilter.candidateConstraint).toEqual({
        onlyWeekends: true,
        includeAnyTags: ['afternoon', 'evening'],
        availableWindow: null,
      });
    });
    it('历史早晚班布尔值无明确含义时要求确认，不悄悄放宽', async () => {
      const result = await executeTool({
        ...mockContext,
        sessionFacts: { preferences: { schedule_constraint: { onlyEvenings: true } } },
      } as JobListTestContext);
      expect(mockSpongeService.fetchJobs).not.toHaveBeenCalled();
      expect(result._outcome).toBe('已有班次条件需要重新确认');
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_SCHEDULE_NEEDS_CONFIRMATION);
    });
  });

  describe('用工形式家族放宽提示 laborFormRelaxNotice', () => {
    const contextWithLaborForm = (laborForm: string): JobListTestContext => ({
      ...mockContext,
      sessionFacts: {
        interview_info: {},
        preferences: { labor_form: laborForm },
      } as ToolBuildContext['archive']['sessionFacts'],
    });

    it('严格匹配为空、按兼职家族放宽命中：markdown 注入强制提示且 metadata 带 relaxedToFamily', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          makeJobData({
            basicInfo: { jobId: 1, brandName: 'KFC', laborForm: '兼职', partTimeJobType: '小时工' },
          }),
          makeJobData({ basicInfo: { jobId: 2, brandName: '瑞幸', laborForm: '兼职' } }),
          makeJobData({ basicInfo: { jobId: 3, brandName: '奥乐齐', laborForm: '全职' } }),
        ],
        total: 3,
      });

      const result = await executeTool(contextWithLaborForm('寒假工'));

      // 强制提示：禁止把家族岗位包装成候选人原话里的用工形式
      expect(result.markdown).toContain('附近暂无结构化字段严格标注为「寒假工」的岗位');
      expect(result.markdown).toContain('必须按每个岗位真实的用工形式/兼职类型说明');
      expect(result.markdown).toContain('不得把它们统称或包装成「寒假工」');
      expect(result.queryMeta.laborFormFilter).toEqual(
        expect.objectContaining({
          applied: true,
          candidateLaborForm: '寒假工',
          relaxedToFamily: true,
        }),
      );
      // 家族放宽只扩到 laborForm=兼职：全职岗仍被剔除
      expect(result.resultCount).toBe(2);
      expect(result.markdown).not.toContain('奥乐齐');
    });

    it('严格匹配有结果时不注入放宽提示，relaxedToFamily=false', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          makeJobData({ basicInfo: { jobId: 1, brandName: 'KFC', laborForm: '兼职' } }),
          makeJobData({ basicInfo: { jobId: 2, brandName: '瑞幸', laborForm: '全职' } }),
        ],
        total: 2,
      });

      const result = await executeTool(contextWithLaborForm('兼职'));

      expect(result.markdown).not.toContain('附近暂无结构化字段严格标注为');
      expect(result.queryMeta.laborFormFilter).toEqual(
        expect.objectContaining({
          applied: true,
          candidateLaborForm: '兼职',
          relaxedToFamily: false,
        }),
      );
      // 严格匹配命中时只保留严格匹配岗位
      expect(result.resultCount).toBe(1);
    });

    it('候选人无用工形式偏好时不过滤也不注入提示', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [makeJobData({ basicInfo: { jobId: 1, brandName: 'KFC', laborForm: '兼职' } })],
        total: 1,
      });

      const result = await executeTool();

      expect(result.markdown).not.toContain('附近暂无结构化字段严格标注为');
      expect(result.queryMeta.laborFormFilter).toEqual({ applied: false });
    });

    it('当前轮明确撤销旧用工形式时不再沿用旧事实硬过滤', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          makeJobData({ basicInfo: { jobId: 1, brandName: '普通兼职品牌', laborForm: '兼职' } }),
        ],
        total: 1,
      });

      const result = await executeTool({
        ...contextWithLaborForm('暑假工'),
        currentLaborFormIntent: { kind: 'clear', clearedValues: ['暑假工'] },
      });

      expect(result.resultCount).toBe(1);
      expect(result.markdown).toContain('普通兼职品牌');
      expect(result.queryMeta.laborFormFilter).toEqual({ applied: false });
    });

    it('要全职时不参与家族放宽：附近只有兼职形态岗位应返回过滤后为空的错误', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          makeJobData({
            basicInfo: { jobId: 1, brandName: 'KFC', laborForm: '兼职', partTimeJobType: '寒假工' },
          }),
          makeJobData({
            basicInfo: {
              jobId: 2,
              brandName: '瑞幸',
              laborForm: '兼职',
              partTimeJobType: '小时工',
            },
          }),
        ],
        total: 2,
      });

      const result = await executeTool(contextWithLaborForm('全职'));

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_LABOR_FORM_FILTER_EMPTY);
      expect(result._replyInstruction).toContain('附近暂时没有全职的岗位');
    });

    it('要暑假工时不参与家族放宽：普通兼职/小时工不得包装成暑假工', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          makeJobData({ basicInfo: { jobId: 1, brandName: 'KFC', laborForm: '兼职' } }),
          makeJobData({
            basicInfo: {
              jobId: 2,
              brandName: '瑞幸',
              laborForm: '兼职',
              partTimeJobType: '小时工',
            },
          }),
        ],
        total: 2,
      });

      const result = await executeTool(contextWithLaborForm('暑假工'));

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_LABOR_FORM_FILTER_EMPTY);
      expect(result._replyInstruction).toContain('附近暂时没有暑假工的岗位');
      expect(result._replyInstruction).toContain(
        '不得将其他用工形式的岗位描述为符合候选人的用工形式要求',
      );
      expect(result._replyInstruction).toContain(
        '不得主动推荐、展示或询问是否考虑普通兼职/小时工/全职',
      );
      expect(result._replyInstruction).toContain('并结束本轮');
      expect(result._replyInstruction).toContain('不得追加问题、替代建议');
      expect(result.queryMeta.laborFormFilter).toEqual(
        expect.objectContaining({
          applied: true,
          candidateLaborForm: '暑假工',
          excludedCount: 2,
        }),
      );
      expect(result.queryMeta.laborFormFilter).not.toHaveProperty('excludedExamples');
    });

    it('要暑假工时不向模型暴露契约异常岗位详情', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          makeJobData({
            basicInfo: {
              jobId: 99,
              brandName: '脏数据品牌',
              laborForm: '暑假工',
              partTimeJobType: null,
            },
          }),
        ],
        total: 1,
      });

      const result = await executeTool(contextWithLaborForm('暑假工'));

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.JOB_LIST_LABOR_FORM_FILTER_EMPTY);
      expect(result.queryMeta).not.toHaveProperty('laborFormAnomalies');
      expect(JSON.stringify(result)).not.toContain('脏数据品牌');
    });

    it('要暑假工时混合岗位池只返回暑假工，并隐藏被剔除普通岗位详情', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          makeJobData({
            basicInfo: {
              jobId: 1,
              brandName: '暑假工品牌',
              laborForm: '兼职',
              partTimeJobType: '暑假工',
            },
          }),
          makeJobData({ basicInfo: { jobId: 2, brandName: '普通兼职品牌', laborForm: '兼职' } }),
          makeJobData({
            basicInfo: {
              jobId: 3,
              brandName: '小时工品牌',
              laborForm: '兼职',
              partTimeJobType: '小时工',
            },
          }),
        ],
        total: 3,
      });

      const result = await executeTool(contextWithLaborForm('暑假工'));

      expect(result.resultCount).toBe(1);
      expect(result.markdown).toContain('只能推荐下方暑假工岗位');
      expect(result.markdown).toContain('暑假工品牌');
      expect(result.markdown).not.toContain('普通兼职品牌');
      expect(result.markdown).not.toContain('小时工品牌');
      expect(result.queryMeta.laborFormFilter).toEqual(
        expect.objectContaining({
          applied: true,
          candidateLaborForm: '暑假工',
          relaxedToFamily: false,
          excludedCount: 2,
        }),
      );
      expect(result.queryMeta.laborFormFilter).not.toHaveProperty('excludedExamples');
    });

    it('当前轮高置信暑假工意向覆盖旧会话兼职意向', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({
        jobs: [
          makeJobData({
            basicInfo: {
              jobId: 1,
              brandName: '暑假工品牌',
              laborForm: '兼职',
              partTimeJobType: '暑假工',
            },
          }),
          makeJobData({ basicInfo: { jobId: 2, brandName: '普通兼职品牌', laborForm: '兼职' } }),
        ],
        total: 2,
      });

      const result = await executeTool({
        ...contextWithLaborForm('兼职'),
        turnHints: testTurnHints(
          testTurnHint('preferences.labor_form', '暑假工', '用工形式识别：暑假工'),
        ),
      });

      expect(result.resultCount).toBe(1);
      expect(result.markdown).toContain('暑假工品牌');
      expect(result.markdown).not.toContain('普通兼职品牌');
      expect(result.queryMeta.laborFormFilter).toEqual(
        expect.objectContaining({
          applied: true,
          candidateLaborForm: '暑假工',
        }),
      );
    });
  });

  describe('地理信号冲突 shadow（方案 §8.2 / Phase 3 第 6 步）', () => {
    it('会话事实多信号指向不同城市 → queryMeta.geoSignalConflictShadow 记录候选，行为不变', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
      const ctx: JobListTestContext = {
        ...mockContext,
        sessionFacts: {
          preferences: { district: ['静安区'], location: ['光谷'] },
        } as unknown as ToolBuildContext['archive']['sessionFacts'],
      };

      const result = await executeTool(ctx, { ...defaultInput, cityNameList: ['北京'] });

      expect(result.resultCount).toBe(1);
      expect(result.queryMeta.geoSignalConflictShadow).toEqual({
        candidates: [
          { city: '上海', evidence: 'unique_district_alias', matchedText: '静安区' },
          { city: '武汉', evidence: 'hotspot_alias', matchedText: '光谷' },
        ],
        firstHitCity: '上海',
      });
    });

    it('信号一致或缺失 → shadow 为 null', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });

      const result = await executeTool(mockContext, { ...defaultInput, cityNameList: ['北京'] });

      expect(result.queryMeta.geoSignalConflictShadow).toBeNull();
    });
    it('冲突观测以已归档的武汉消歧，忽略本轮投影的上海', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [makeJobData()], total: 1 });
      const ctx = createToolContext({
        archive: {
          confirmedCity: '武汉',
          sessionFacts: {
            preferences: {
              city: { value: '上海', confidence: 'high' },
              district: ['静安区'],
              location: ['光谷'],
            },
          } as ToolBuildContext['archive']['sessionFacts'],
        },
      });
      const result = await executeTool(ctx, { ...defaultInput, cityNameList: ['武汉'] });
      expect(result.queryMeta.geoSignalConflictShadow).toMatchObject({
        firstHitCity: '上海',
        adjudicatedByKnownCity: '武汉',
      });
    });
  });

  describe('区级锚点距离估算口径（方案 11.3 B-1）', () => {
    const haidianStoreJob = () =>
      makeJobData({
        basicInfo: {
          jobId: 9101,
          brandName: 'KFC',
          storeInfo: {
            storeName: '中关村店',
            storeAddress: '北京市海淀区中关村大街1号',
            storeCityName: '北京',
            storeRegionName: '海淀区',
            longitude: 116.3,
            latitude: 39.96,
          },
        },
      });

    it('本轮坐标命中 geocode 区级锚点 → 距离带"约/按XX估算"标记 + 头部精度声明 + queryMeta.anchor', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [haidianStoreJob()], total: 1 });
      const ctx: JobListTestContext = {
        ...mockContext,
        geocodeAnchors: [
          {
            longitude: 116.29,
            latitude: 39.95,
            areaLevelQuery: true,
            areaName: '海淀区',
            city: '北京市',
          },
        ],
      };

      // 模型转抄坐标时常截断小数位：偏移 < 0.005° 仍应命中锚点
      const result = await executeTool(ctx, {
        ...defaultInput,
        cityNameList: ['北京'],
        location: { longitude: 116.2901, latitude: 39.9502, range: 10000 },
      });

      expect(result.markdown).toContain('定位精度：区级代表点（海淀区）');
      expect(result.markdown).toMatch(/约\d+\.\dkm（按海淀区估算）/);
      expect(result.queryMeta.anchor).toEqual({
        source: 'geocode',
        precision: 'area_level',
        areaLevelQuery: true,
        areaName: '海淀区',
        coordsProvenance: 'turn_geocode',
        coordsDeviationKm: null,
      });
      // brandNearestStores displayLine 同样必须带估算口径
      expect(result.queryMeta.brandNearestStores[0].nearestStores[0].displayLine).toContain(
        '（按海淀区估算）',
      );
    });

    it('POI 级 geocode 锚点 → 保持精确距离口径，无头部声明', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [haidianStoreJob()], total: 1 });
      const ctx: JobListTestContext = {
        ...mockContext,
        geocodeAnchors: [
          {
            longitude: 116.29,
            latitude: 39.95,
            areaLevelQuery: false,
            areaName: null,
            city: '北京市',
          },
        ],
      };

      const result = await executeTool(ctx, {
        ...defaultInput,
        cityNameList: ['北京'],
        location: { longitude: 116.29, latitude: 39.95, range: 10000 },
      });

      expect(result.markdown).not.toContain('定位精度：区级代表点');
      expect(result.markdown).not.toContain('估算');
      expect(result.markdown).toMatch(/\d+\.\dkm/);
      expect(result.queryMeta.anchor).toEqual({
        source: 'geocode',
        precision: 'poi',
        areaLevelQuery: false,
        areaName: null,
        coordsProvenance: 'turn_geocode',
        coordsDeviationKm: null,
      });
    });

    it('坐标与本轮 geocode 锚点偏差>1km → shadow 记 model_supplied，不干预查询与渲染（方案 11.3 v3.2）', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [haidianStoreJob()], total: 1 });
      const ctx: JobListTestContext = {
        ...mockContext,
        geocodeAnchors: [
          {
            longitude: 121.47,
            latitude: 31.23,
            areaLevelQuery: true,
            areaName: '静安区',
            city: '上海市',
          },
        ],
      };

      const result = await executeTool(ctx, {
        ...defaultInput,
        cityNameList: ['北京'],
        location: { longitude: 116.29, latitude: 39.95, range: 10000 },
      });

      // 渲染与查询行为不变（shadow 只观测）：仍按 poi 精确口径
      expect(result.markdown).not.toContain('估算');
      expect(result.queryMeta.anchor).toEqual(
        expect.objectContaining({
          source: 'model_supplied',
          precision: 'poi',
          areaLevelQuery: false,
          areaName: null,
          coordsProvenance: 'model_supplied',
        }),
      );
      expect(result.queryMeta.anchor.coordsDeviationKm).toBeGreaterThan(1);
    });

    it('坐标偏离锚点 ≤1km（超出 0.005° 严格容差）→ 仍按 turn_geocode 记录偏差，不误报自编', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [haidianStoreJob()], total: 1 });
      const ctx: JobListTestContext = {
        ...mockContext,
        geocodeAnchors: [
          {
            longitude: 116.29,
            latitude: 39.95,
            areaLevelQuery: false,
            areaName: null,
            city: '北京市',
          },
        ],
      };

      // Δlng 0.008°(~0.68km) + Δlat 0.002°(~0.22km)：严格容差外、1km 内
      const result = await executeTool(ctx, {
        ...defaultInput,
        cityNameList: ['北京'],
        location: { longitude: 116.298, latitude: 39.952, range: 10000 },
      });

      expect(result.queryMeta.anchor.coordsProvenance).toBe('turn_geocode');
      expect(result.queryMeta.anchor.source).toBe(null);
      expect(result.queryMeta.anchor.coordsDeviationKm).toBeGreaterThan(0);
      expect(result.queryMeta.anchor.coordsDeviationKm).toBeLessThanOrEqual(1);
    });

    it('本轮无 geocode 锚点但模型传了坐标（改半径复查未重新 geocode）→ 记 unreferenced', async () => {
      mockSpongeService.fetchJobs.mockResolvedValue({ jobs: [haidianStoreJob()], total: 1 });

      const result = await executeTool(
        { ...mockContext, geocodeAnchors: [] },
        {
          ...defaultInput,
          cityNameList: ['北京'],
          location: { longitude: 116.29, latitude: 39.95, range: 5000 },
        },
      );

      expect(result.queryMeta.anchor).toEqual(
        expect.objectContaining({
          source: null,
          coordsProvenance: 'unreferenced',
          coordsDeviationKm: null,
        }),
      );
    });

    it('工具内区级兜底（regionRelaxedToLocation）→ 同样按区级估算口径渲染', async () => {
      // 首次区级精确查询 0 条 → geocode 区中心 → 距离召回命中
      mockSpongeService.fetchJobs
        .mockResolvedValueOnce({ jobs: [], total: 0 })
        .mockResolvedValueOnce({ jobs: [haidianStoreJob()], total: 1 });
      const geocodeMock = jest.fn().mockResolvedValue({ longitude: 116.29, latitude: 39.95 });
      const builder = buildJobListTool(
        mockSpongeService as never,
        { recordEvent: jest.fn() } as never,
        { geocode: geocodeMock } as never,
      );
      const ctx: JobListTestContext = {
        ...mockContext,
        thresholds: [
          {
            flag: 'max_recommend_distance_km',
            label: '推荐距离上限',
            rule: '仅推荐距离范围内门店',
            max: 10,
            unit: 'km',
          },
        ],
      };
      const builtTool = builder(normalizeContext(ctx));

      /* eslint-disable @typescript-eslint/no-explicit-any */
      const result = (await builtTool.execute(
        {
          ...defaultInput,
          cityNameList: ['北京'],
          regionNameList: ['海淀区'],
        } as any,
        { toolCallId: 'test', context: {}, messages: [], abortSignal: undefined as any },
      )) as any;
      /* eslint-enable @typescript-eslint/no-explicit-any */

      expect(geocodeMock).toHaveBeenCalledWith('海淀区', '北京');
      expect(result.markdown).toContain('定位精度：区级代表点（海淀区）');
      expect(result.markdown).toMatch(/约\d+\.\dkm（按海淀区估算）/);
      expect(result.queryMeta.anchor).toEqual({
        source: 'geocode',
        precision: 'area_level',
        areaLevelQuery: true,
        areaName: '海淀区',
        coordsProvenance: 'turn_geocode',
        coordsDeviationKm: null,
      });
    });

    it('description 声明区级定位的估算表述约束', () => {
      const builder = buildJobListTool(
        mockSpongeService as never,
        { recordEvent: jest.fn() } as never,
        { geocode: jest.fn().mockResolvedValue(null) } as never,
      );
      const builtTool = builder(mockContext);

      expect(builtTool.description).toContain('区级定位下距离必须按估算口径转述');
      expect(builtTool.description).toContain('约 X.Xkm（按 XX 估算）');
      expect(builtTool.description).toContain('location 坐标禁止凭记忆自编');
    });
  });
});
