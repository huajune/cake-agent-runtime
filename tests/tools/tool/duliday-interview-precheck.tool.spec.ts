import { buildPreHandoffReceipt } from '@agent/runner/handoff-receipt';
import { buildSaveImageDescriptionTool } from '@tools/save-image-description.tool';
import { normalizeConversationWithCorpus } from '@agent/generator/preparation/conversation-normalizer';
import { CallerKind } from '@enums/agent.enum';
import { wrapToolsWithTiming } from '@agent/generator/preparation/tool-context.builder';
import { AgentTracerService } from '@observability/agent-tracer.service';
import { RequestContextService } from '@observability/context/request-context.service';

import { getTomorrowDate } from '@infra/utils/date.util';
import { buildBookableSlots } from '@tools/booking/bookable-slot.util';
import {
  createForm,
  markSubmitted,
  type BookingCollectionForm,
  type ContractFieldDef,
} from '@resolution/collection';
import type { ToolBuildContext } from '@shared-types/tool.types';
import {
  buildInterviewPrecheckTool,
  COLLECTION_TEMPLATE_SEND_INSTRUCTION,
  PRECHECK_DESCRIPTION,
  PRECHECK_INPUT_SCHEMA,
} from '@tools/duliday-interview-precheck.tool';
import { TOOL_ERROR_TYPES } from '@tools/shared/tool-error-types';
import { buildRequestHandoffTool } from '@tools/request-handoff.tool';
import { detectBookingReceiptMismatch } from '@agent/guardrail/output/rules/booking-receipt.rule';
import { detectBookingDoneClaimWithoutSubmission } from '@agent/guardrail/output/rules/booking-claim-reconciliation.rule';
import { createToolContext, mergeToolContext } from '../../helpers/tool-context.fixture';
import {
  DURATION_FIELD,
  AVAILABILITY_FIELD,
  WEEKEND_FIELD,
} from '../../helpers/work-condition.fixture';

const CONTRACT = [
  {
    labelId: 101,
    labelTitle: '姓名',
    fieldType: 'TEXT' as const,
    required: true,
    acceptedOptions: [],
    rejectedOptions: [],
    systemField: 'name' as const,
  },
  {
    labelId: 102,
    labelTitle: '联系电话',
    fieldType: 'TEXT' as const,
    required: true,
    acceptedOptions: [],
    rejectedOptions: [],
    systemField: 'phone' as const,
  },
  {
    labelId: 103,
    labelTitle: '年龄',
    fieldType: 'TEXT' as const,
    required: true,
    acceptedOptions: [],
    rejectedOptions: [],
    systemField: 'age' as const,
  },
  {
    labelId: 104,
    labelTitle: '性别',
    fieldType: 'SINGLE_OPTION' as const,
    required: true,
    acceptedOptions: [
      { optionCode: 'MALE', optionLabel: '男' },
      { optionCode: 'FEMALE', optionLabel: '女' },
    ],
    rejectedOptions: [],
    systemField: 'gender' as const,
  },
];
const PROFESSIONAL_CONTRACT = [
  {
    labelId: 213,
    labelTitle: '专业',
    fieldType: 'TEXT' as const,
    required: true,
    acceptedOptions: [],
    rejectedOptions: [],
  },
];
const RECAP_TAIL = '没问题的话我这就帮你提交，有不对的地方直接说改哪项';

const JOB = {
  basicInfo: {
    jobId: 100,
    brandName: '测试品牌',
    jobName: '服务员',
    storeInfo: { storeName: '测试门店' },
  },
  hiringRequirement: {
    basicPersonalRequirements: { minAge: 18, maxAge: 20 },
  },
  interviewProcess: {
    firstInterview: {
      firstInterviewWay: '电话面试',
      periodicInterviewTimes: [],
      fixedInterviewTimes: [],
    },
  },
};

// 覆盖全周的周期性面试窗口：requestedDate 可约性校验对任意未来日期都能命中时段。
const JOB_WITH_WINDOWS = {
  ...JOB,
  interviewProcess: {
    firstInterview: {
      firstInterviewWay: '线下面试',
      periodicInterviewTimes: ['一', '二', '三', '四', '五', '六', '日'].map((day) => ({
        interviewWeekday: `每周${day}`,
        interviewTimes: [{ interviewStartTime: '10:00', interviewEndTime: '18:00' }],
      })),
      fixedInterviewTimes: [],
    },
  },
};

// 面试窗口只标日期（海绵录成 00:00-00:00，「周一至周五 00:00，前一天 17:30 前报名」）：slot 全部
// bookingAllowed=false / requiresManualConfirmation=true，系统没有任何可自助提交的时段。
const JOB_WITH_DATE_ONLY_WINDOWS = {
  ...JOB,
  interviewProcess: {
    firstInterview: {
      firstInterviewWay: '线下面试',
      periodicInterviewTimes: ['一', '二', '三', '四', '五', '六', '日'].map((day) => ({
        interviewWeekday: `每周${day}`,
        interviewTimes: [{ interviewStartTime: '00:00', interviewEndTime: '00:00' }],
      })),
      fixedInterviewTimes: [],
    },
  },
};

// 同日双窗口（上午 10:00-11:00 + 下午 13:00-16:00）：唯一 slot 兜底失效的形态。
const JOB_WITH_TWO_WINDOWS = {
  ...JOB,
  interviewProcess: {
    firstInterview: {
      firstInterviewWay: '线下面试',
      periodicInterviewTimes: ['一', '二', '三', '四', '五', '六', '日'].map((day) => ({
        interviewWeekday: `每周${day}`,
        interviewTimes: [
          { interviewStartTime: '10:00', interviewEndTime: '11:00' },
          { interviewStartTime: '13:00', interviewEndTime: '16:00' },
        ],
      })),
      fixedInterviewTimes: [],
    },
  },
};

function filledForm(contract = CONTRACT): BookingCollectionForm {
  const form = createForm({ jobId: 100, contract });
  form.contractSnapshot = { fields: [...contract] };
  for (const field of contract) {
    const values: Record<number, { value: string; optionCodes?: string[] }> = {
      101: { value: '兮兮' },
      102: { value: '18271421690' },
      103: { value: '25' },
      104: { value: '女', optionCodes: ['FEMALE'] },
    };
    const value = values[field.labelId] ?? { value: '已填写' };
    form.slots[field.labelId] = {
      labelId: field.labelId,
      state: 'filled',
      askCount: 1,
      value: {
        ...value,
        sourceText: value.value,
        producer: field.labelId === contract[0]?.labelId ? 'archive' : 'candidate_quote',
      },
    };
  }
  form.lastRecap = { labelIds: contract.map((field) => field.labelId) };
  return form;
}

function recapDialogue(reply: string): Array<{ role: 'assistant' | 'user'; content: string }> {
  return [
    {
      role: 'assistant',
      content: [
        '帮你核对一下报名信息：',
        '姓名：兮兮',
        '联系电话：18271421690',
        '年龄：25',
        '性别：女',
        '',
        RECAP_TAIL,
      ].join('\n'),
    },
    { role: 'user', content: reply },
  ];
}

function recapConfirmationInput() {
  return {
    mode: 'validate',
    jobId: 100,
    recapConfirmation: true,
  };
}

describe('duliday_interview_precheck（collection form 唯一路径）', () => {
  it.each([true, false, '能接受', 68])(
    'validates field value %p identically in structured and serialized proposals',
    (value) => {
      const proposals = [{ labelTitle: '应聘信息', value, quote: String(value) }];
      for (const fieldValueProposals of [proposals, JSON.stringify(proposals)]) {
        const result = PRECHECK_INPUT_SCHEMA.safeParse({
          mode: 'validate',
          jobId: 100,
          fieldValueProposals,
        });
        expect(result.success).toBe(typeof value !== 'boolean');
        if (result.success) expect(result.data.fieldValueProposals).toEqual(proposals);
      }
    },
  );

  let currentForm: BookingCollectionForm | null;
  let context: ToolBuildContext;
  const collectionForms = {
    loadOrCreate: jest.fn(async (_scope, contract, _candidatePhone?: string) => {
      currentForm ??= createForm({ jobId: 100, contract });
      currentForm.contractSnapshot ??= { fields: [...contract] };
      return currentForm;
    }),
    refreshContractSnapshot: jest.fn(
      (form: BookingCollectionForm, contract: readonly ContractFieldDef[]) => ({
        ...form,
        contractSnapshot: { fields: [...contract] },
      }),
    ),
    persist: jest.fn(async (_scope, form) => {
      currentForm = form;
    }),
    saveFinalizedProgressFacts: jest.fn().mockResolvedValue(undefined),
    rebindToPhone: jest.fn(async (_scope, form, phone) => ({ ...form, candidateRef: phone })),
  };
  const sponge = {
    fetchJobs: jest.fn(),
    fetchJobCollectionContract: jest.fn(),
    fetchSignupWorkOrders: jest.fn(),
  };
  const ops = { recordEvent: jest.fn().mockResolvedValue(true) };
  const observer = { emit: jest.fn() };
  const longTerm = { getActiveBookings: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    currentForm = null;
    longTerm.getActiveBookings.mockResolvedValue([]);
    context = createToolContext({
      ledger: { brandCatalog: [{ name: '星巴克', aliases: [] }] },
      session: {
        corpId: 'corp-1',
        userId: 'user-1',
        sessionId: 'session-1',
        botUserId: 'wecom-user-A',
      },
      turnInput: { messages: [] },
    });
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB] });
    sponge.fetchJobCollectionContract.mockResolvedValue({ jobId: 100, fields: CONTRACT });
    sponge.fetchSignupWorkOrders.mockResolvedValue({ workOrders: [] });
  });

  async function execute(input: Record<string, unknown>) {
    const built = buildInterviewPrecheckTool(sponge as never, ops as never, {
      collectionForms: collectionForms as never,
      observer,
      longTermService: longTerm as never,
    })(context);
    const normalizedInput = {
      mode:
        input.mode ??
        (input.fieldValueProposals !== undefined || input.recapConfirmation === true
          ? 'validate'
          : 'query'),
      ...input,
    };
    return built.execute!(normalizedInput as never, {
      toolCallId: 'precheck-test',
      context: {},
      messages: [],
      abortSignal: undefined as never,
    }) as Promise<Record<string, any>>;
  }

  it('公开工具 Schema 用显式 mode 区分查询与收资校验', () => {
    expect(Object.keys(PRECHECK_INPUT_SCHEMA.shape)).toEqual([
      'mode',
      'jobId',
      'candidatePhone',
      'requestedDate',
      'requestedPeriod',
      'fieldValueProposals',
      'recapConfirmation',
    ]);
    expect(PRECHECK_DESCRIPTION).not.toContain('candidateClaims');
    expect(PRECHECK_DESCRIPTION).toContain(COLLECTION_TEMPLATE_SEND_INSTRUCTION);
    expect(PRECHECK_DESCRIPTION).toContain('mode="query"');
    expect(PRECHECK_DESCRIPTION).toContain('mode="validate"');
    expect(PRECHECK_DESCRIPTION).not.toContain('先仅传 jobId');
    expect(PRECHECK_INPUT_SCHEMA.safeParse({ mode: 'query', jobId: 100 }).success).toBe(true);
    expect(
      PRECHECK_INPUT_SCHEMA.safeParse({
        mode: 'query',
        jobId: 100,
        requestedDate: '2026-09-10',
      }).success,
    ).toBe(true);
    expect(
      PRECHECK_INPUT_SCHEMA.safeParse({
        mode: 'validate',
        jobId: 100,
        fieldValueProposals: [{ labelTitle: '年龄', value: false, quote: '不是学生' }],
      }).success,
    ).toBe(false);
    expect(
      PRECHECK_INPUT_SCHEMA.safeParse({
        mode: 'validate',
        jobId: 100,
        recapConfirmation: true,
      }).success,
    ).toBe(true);
    expect(PRECHECK_INPUT_SCHEMA.safeParse({ mode: 'validate', jobId: 100 }).success).toBe(false);
    expect(
      PRECHECK_INPUT_SCHEMA.safeParse({
        mode: 'query',
        jobId: 100,
        fieldValueProposals: [{ labelTitle: '年龄', value: '20', quote: '20岁' }],
      }).success,
    ).toBe(false);
    expect(
      PRECHECK_INPUT_SCHEMA.safeParse({
        mode: 'validate',
        jobId: 100,
        recapConfirmation: { candidateQuote: '好的', recapQuote: RECAP_TAIL },
      }).success,
    ).toBe(false);
  });

  it.each(['certificate', 'resume', 'job_posting'] as const)(
    '本轮保存 %s 后预检按图片归属公证电话',
    async (kind) => {
      context.turnInput.messages = [
        { role: 'user', content: [{ type: 'text', text: '[图片 messageId=img-1]' }] },
      ];
      const saver = buildSaveImageDescriptionTool({ updateMessageContent: jest.fn() } as never, [
        'img-1',
      ])(context);
      const description = '材料载明联系电话18271421690';
      const saved = await saver.execute!(
        { messageId: 'img-1', description, kind, fields: [{ key: 'phone', value: '18271421690' }] },
        {} as never,
      );
      expect(saved).toMatchObject({ success: true });
      expect(context.ledger.visual.sheetsByContent.get('[图片消息] ' + description)?.kind).toBe(
        kind,
      );
      const result = await execute({
        jobId: 100,
        fieldValueProposals: [
          { labelTitle: '联系电话', value: '18271421690', quote: '联系电话18271421690' },
        ],
      });
      if (kind === 'job_posting') {
        expect(currentForm?.slots[102]?.value).toBeUndefined();
        expect(result.rejectedAnswers).toEqual(
          expect.arrayContaining([expect.objectContaining({ reason: 'source_text_not_found' })]),
        );
      } else {
        expect(currentForm?.slots[102]?.value?.value).toBe('18271421690');
      }
    },
  );

  it.each(['certificate', 'poster', 'unidentified'] as const)(
    '历史同正文图片从微信窗口到预检依原始消息 ID 公证电话 %s',
    async (visible) => {
      const description = '材料载明联系电话18271421690';
      const saver = buildSaveImageDescriptionTool({ updateMessageContent: jest.fn() } as never, [
        'certificate',
        'poster',
      ])(context);
      for (const id of ['certificate', 'poster'] as const) {
        await saver.execute!(
          {
            messageId: id,
            kind: id === 'poster' ? 'job_posting' : 'certificate',
            description,
            fields: [{ key: 'phone', value: '18271421690' }],
          },
          {} as never,
        );
      }
      context.turnInput.corpusBlocks = normalizeConversationWithCorpus({
        callerKind: CallerKind.WECOM,
        enableVision: false,
        passedMessages: [],
        memoryWindow: [
          {
            role: 'user',
            content: '[图片消息] ' + description,
            messageId: visible === 'unidentified' ? undefined : visible,
          },
          { role: 'assistant', content: '请确认资料' },
          { role: 'user', content: '请看材料' },
        ],
      }).corpusBlocks;
      const result = await execute({
        jobId: 100,
        fieldValueProposals: [
          { labelTitle: '联系电话', value: '18271421690', quote: '联系电话18271421690' },
        ],
      });
      if (visible === 'certificate')
        expect(currentForm?.slots[102]?.value?.value).toBe('18271421690');
      else {
        expect(currentForm?.slots[102]?.value).toBeUndefined();
        expect(result.rejectedAnswers).toEqual(
          expect.arrayContaining([expect.objectContaining({ reason: 'source_text_not_found' })]),
        );
      }
    },
  );

  it.each(['legacy', 'missing', 'degraded'] as const)(
    '仅无原始 ID 的旧简历正文可为缺少结构化材料的电话作证 %s',
    async (source) => {
      const phone = '18271421690';
      const description = '简历：联系电话' + phone;
      if (source === 'degraded') {
        const save = buildSaveImageDescriptionTool({ updateMessageContent: jest.fn() } as never, [
          'photo',
        ])(context);
        await save.execute!({ messageId: 'photo', description }, {} as never);
      }
      context.turnInput.corpusBlocks = normalizeConversationWithCorpus({
        callerKind: CallerKind.WECOM,
        enableVision: false,
        passedMessages: [],
        memoryWindow: [
          {
            role: 'user',
            content: '[图片消息] ' + description,
            messageId: source === 'legacy' ? undefined : 'photo',
          },
        ],
      }).corpusBlocks;
      const result = await execute({
        jobId: 100,
        fieldValueProposals: [{ labelTitle: '联系电话', value: phone, quote: '联系电话' + phone }],
      });
      if (source === 'legacy') expect(currentForm?.slots[102]?.value?.value).toBe(phone);
      else {
        expect(currentForm?.slots[102]?.value).toBeUndefined();
        expect(result.rejectedAnswers).toEqual(
          expect.arrayContaining([expect.objectContaining({ reason: 'source_text_not_found' })]),
        );
      }
    },
  );

  it('候选人本轮要求其他品牌时不写入错误岗位的报名表', async () => {
    const tool = buildSaveImageDescriptionTool(
      { updateMessageContent: jest.fn() } as never,
      ['image'],
    )(context);
    await tool.execute!(
      {
        messageId: 'image',
        description: '星巴克招人',
        kind: 'job_posting',
        fields: [{ key: 'brand', value: '星巴克' }],
      },
      {} as never,
    );
    expect(context.ledger.currentCandidateBrand?.canonicalName).toBe('星巴克');
    expect((await execute({ jobId: 100 })).errorType).toBe('precheck.failed');
    expect(collectionForms.loadOrCreate).not.toHaveBeenCalled();
    expect(context.ledger.jobs.collectionReadyJobId).toBeUndefined();
  });

  it('多人报名显式指定本轮手机号时使用独立 additional 表单并禁止污染主联系人事实', async () => {
    const candidatePhone = '18271421691';
    const text = [
      '第二位候选人',
      '姓名：小李',
      `联系电话：${candidatePhone}`,
      '年龄：19',
      '性别：男',
    ].join('\n');
    context.turnInput.messages = [{ role: 'user', content: text }];
    collectionForms.loadOrCreate.mockImplementationOnce(
      async (_scope, contract, phone?: string, options?: { candidateScope?: 'additional' }) => {
        expect(phone).toBe(candidatePhone);
        expect(options).toEqual({ candidateScope: 'additional' });
        return {
          ...createForm({ candidateRef: candidatePhone, jobId: 100, contract }),
          contractSnapshot: { fields: [...contract] },
          candidateScope: 'additional' as const,
        };
      },
    );

    const result = await execute({
      jobId: 100,
      candidatePhone,
      fieldValueProposals: [
        { labelTitle: '姓名', value: '小李', quote: '姓名：小李' },
        { labelTitle: '联系电话', value: candidatePhone, quote: `联系电话：${candidatePhone}` },
        { labelTitle: '年龄', value: '19', quote: '年龄：19' },
        { labelTitle: '性别', value: '男', quote: '性别：男' },
      ],
    });

    expect(result).toMatchObject({
      candidateScope: 'additional',
      collectionVerdict: 'ready',
      nextAction: 'ready_to_book',
    });
    expect(result._replyInstruction).toContain('只有 booking success=true 后才能处理下一人');
    // badcase x1soque5：第一人报名成功后模型手写第二人核对段、零工具宣称"也预约成功啦"。
    expect(result._replyInstruction).toContain('precheck(candidatePhone=下一人手机号)');
    expect(result._replyInstruction).toContain('禁止自行手写第二人的核对段');
    expect(collectionForms.saveFinalizedProgressFacts).not.toHaveBeenCalled();
  });

  it('无答案时字段全集、展示顺序和模板全部只来自实时岗位契约', async () => {
    const result = await execute({ jobId: 100 });
    expect(result.bookingChecklist.requiredFields).toEqual(['姓名', '联系电话', '年龄', '性别']);
    for (const title of result.bookingChecklist.requiredFields) {
      expect(result.bookingChecklist.templateText).toContain(`${title}：`);
    }
    expect(result._replyInstruction).toContain(COLLECTION_TEMPLATE_SEND_INSTRUCTION);
    expect(collectionForms.persist).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        contractSnapshot: {
          fields: expect.arrayContaining(CONTRACT.map((field) => expect.objectContaining(field))),
        },
      }),
    );
  });

  it('等通知岗位的时间模式说明按面试方式分支：AI 面试不再写"面试官会电话联系"（badcase 2026-10-14）', async () => {
    sponge.fetchJobs.mockResolvedValue({
      jobs: [
        {
          ...JOB,
          interviewProcess: {
            firstInterview: {
              firstInterviewWay: 'AI面试',
              periodicInterviewTimes: [],
              fixedInterviewTimes: [],
            },
          },
        },
      ],
    });
    const result = await execute({ mode: 'query', jobId: 100 });
    expect(result.interview.method).toBe('AI面试');
    expect(result.interview.interviewTimeMode).toBe('wait_notice');
    expect(result.interview.interviewTimeModeNote).toContain('短信');
    expect(result.interview.interviewTimeModeNote).not.toContain('电话联系');

    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB] });
    const phone = await execute({ mode: 'query', jobId: 100 });
    expect(phone.interview.interviewTimeModeNote).toContain('面试官会电话联系');
  });

  it('mode=query 只读取表单与预约信息，不消费当前消息里的报名答案', async () => {
    context.turnInput.messages = [{ role: 'user', content: '我叫兮兮' }];

    const queried = await execute({ mode: 'query', jobId: 100 });

    expect(queried.collectionVerdict).toBe('collecting');
    expect(queried.bookingChecklist.knownFieldMap).toBeUndefined();
    expect(currentForm?.slots[101].state).toBe('empty');
    expect(queried._replyInstruction).toContain('改用 mode=validate');

    const validated = await execute({
      mode: 'validate',
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' }],
    });
    expect(validated.bookingChecklist.knownFieldMap).toEqual(
      expect.objectContaining({ 姓名: '兮兮' }),
    );
  });

  it('首次 validate 同次建立实时契约快照并校验答案，不要求预先 query', async () => {
    collectionForms.loadOrCreate.mockImplementationOnce(async (_scope, contract) =>
      createForm({ jobId: 100, contract }),
    );
    context.turnInput.messages = [{ role: 'user', content: '我叫兮兮' }];

    const result = await execute({
      mode: 'validate',
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' }],
    });

    expect(result.errorType).toBeUndefined();
    expect(result.collectionVerdict).toBe('collecting');
    expect(result.bookingChecklist.knownFieldMap).toEqual(
      expect.objectContaining({ 姓名: '兮兮' }),
    );
    expect(collectionForms.refreshContractSnapshot).toHaveBeenCalled();
    expect(collectionForms.persist).toHaveBeenCalled();
  });

  it('校验时海绵契约已不同于持久快照则拒绝混版', async () => {
    const stored = createForm({ jobId: 100, contract: CONTRACT });
    stored.contractSnapshot = {
      fields: [{ ...CONTRACT[0], labelTitle: '旧版姓名' }, ...CONTRACT.slice(1)],
    };
    collectionForms.loadOrCreate.mockResolvedValueOnce(stored);

    context.turnInput.messages = [{ role: 'user', content: '我叫兮兮' }];
    const result = await execute({
      mode: 'validate',
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' }],
    });

    expect(result.errorType).toBe(TOOL_ERROR_TYPES.PRECHECK_CONTRACT_CHANGED);
    expect(result._replyInstruction).toContain('刷新');
    expect(collectionForms.persist).not.toHaveBeenCalled();
  });

  it('岗位确定后的首次收资同时返回真实 bookableSlots', async () => {
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
    const result = await execute({ mode: 'query', jobId: 100 });
    expect(result.collectionVerdict).toBe('collecting');
    expect(result.bookingChecklist.templateText).toContain('姓名：');
    expect(result.interview.bookableSlots.length).toBeGreaterThan(0);
    expect(context.ledger.jobs.attestedFocusJob?.interviewTimeRanges).toEqual(['10:00-18:00']);
    expect(result.interview.bookableSlots).toEqual(
      expect.arrayContaining([expect.objectContaining({ bookingAllowed: true })]),
    );
    expect(result._replyInstruction).toContain('面试时间');
  });

  it('无法解析的 requestedDate 不落草稿，但不阻断并行收资', async () => {
    const result = await execute({ jobId: 100, requestedDate: 'next week' });
    expect(result.errorType).toBeUndefined();
    expect(result.interview.scheduleDraft).toBeUndefined();
    expect(result.collectionVerdict).toBe('collecting');
    expect(sponge.fetchJobs).toHaveBeenCalled();
  });

  it('jobId 不在会话召回集时先于 Sponge 拦截', async () => {
    context = mergeToolContext(context, {
      archive: { recalledJobIds: [200], isRecalledJobId: (jobId) => jobId === 200 },
    });
    const result = await execute({ mode: 'query', jobId: 100 });
    expect(result.errorType).toBe(TOOL_ERROR_TYPES.PRECHECK_JOB_NOT_PROVIDED);
    expect(result._replyInstruction).toContain('cityNameList');
    expect(result._replyInstruction).toContain('brandAliasList');
    expect(result._replyInstruction).toContain('searchJobName');
    expect(sponge.fetchJobs).not.toHaveBeenCalled();
  });

  it('collecting：只返回当前 empty 槽，filled 槽不会复问', async () => {
    context.turnInput.messages = [{ role: 'user', content: '我叫兮兮' }];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' }],
    });
    expect(result.collectionVerdict).toBe('collecting');
    expect(result.nextAction).toBe('collect_fields');
    expect(result.bookingChecklist.requiredFieldsToCollectNow).toEqual([
      '联系电话',
      '年龄',
      '性别',
    ]);
    expect(result.bookingChecklist.requiredFieldsToCollectNow).not.toContain('姓名');
    expect(collectionForms.saveFinalizedProgressFacts).toHaveBeenCalledWith(
      {
        corpId: 'corp-1',
        userId: 'user-1',
        botUserId: 'wecom-user-A',
        jobId: 100,
        sessionId: 'session-1',
      },
      expect.objectContaining({ slots: expect.any(Object) }),
      expect.any(Array),
      [expect.objectContaining({ labelId: 101 })],
    );
  });

  it('完整自然表达同轮给齐资料和时间：无 recap 并直接 ready_to_book', async () => {
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
    context.turnInput.messages = [
      { role: 'user', content: '我叫兮兮，电话18271421690，我今年25岁，我是女的，明天面试' },
    ];
    const result = await execute({
      jobId: 100,
      requestedDate: '明天',
      fieldValueProposals: [
        { labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' },
        { labelTitle: '联系电话', value: '18271421690', quote: '电话18271421690' },
        { labelTitle: '年龄', value: '25', quote: '我今年25岁' },
        { labelTitle: '性别', value: '女', quote: '我是女的' },
      ],
    });
    expect(result.collectionVerdict).toBe('ready');
    expect(result.nextAction).toBe('ready_to_book');
    // 主联系人 ready_to_book 同样带"下一人先 precheck"纪律（badcase x1soque5 的第二人就是从主联系人之后手写的）
    expect(result._replyInstruction).toContain('precheck(candidatePhone=下一人手机号)');
    expect(result.recap).toBeUndefined();
    expect(currentForm?.lastRecap).toBeUndefined();
    expect(currentForm?.scheduleDraft).toEqual(
      expect.objectContaining({
        requestedDate: getTomorrowDate(),
        selectedInterviewTime: expect.any(String),
      }),
    );
    expect(context.ledger.jobs.collectionReadyJobId).toBe(100);
    // 海绵查得到的岗位登记为工具确权焦点：轮末写 currentFocusJob，守卫据此判假回执。
    expect(context.ledger.jobs.attestedFocusJob).toEqual(
      expect.objectContaining({ jobId: 100, brandName: JOB.basicInfo.brandName }),
    );
  });

  it('岗位失效（海绵查不到）时不登记工具确权焦点', async () => {
    sponge.fetchJobs.mockResolvedValue({ jobs: [] });
    const result = await execute({ jobId: 100 });
    expect(result.errorType).toBe(TOOL_ERROR_TYPES.PRECHECK_JOB_NOT_FOUND);
    expect(context.ledger.jobs.attestedFocusJob).toBeNull();
    expect(context.ledger.jobs.invalidatedJobIds).toEqual([100]);
  });

  /**
   * 生产 trace batch_6ab08de9ce406a6aee94a9cc_1790221554581（2026-09-24）：候选人已约 13:30 面试，
   * 问"我大概2点多到"，precheck 查不到岗位详情就标失效并引导换店，模型说"这家排不上了"，
   * 下一轮又编"招聘名额已经满了"。岗位详情查不到不等于预约失效。
   */
  describe('岗位详情查不到但候选人在该岗位仍有在途预约', () => {
    const futureDate = () => getTomorrowDate();

    beforeEach(() => {
      sponge.fetchJobs.mockResolvedValue({ jobs: [] });
    });

    it('本人仅有同岗位面后工单时，不作为在途预约进入改约分支', async () => {
      context.archive.recentPostInterviewEntries = [{ workOrderId: 4501, jobId: 100 }];
      const result = await execute({ jobId: 100 });
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.PRECHECK_JOB_NOT_FOUND);
      expect(result.workOrderId).toBeUndefined();
      expect(context.ledger.jobs.resolvedWorkOrderId).toBeUndefined();
    });

    it('本轮预约快照同岗位 → booked_job_unverifiable，不标失效、不登记焦点、不引导换店', async () => {
      context.archive.bookingWorkOrders = [
        {
          workOrderId: 467501,
          jobId: 100,
          source: 'active_booking',
          signupSource: 'AI',
          ownedByCandidate: true,
          interviewTime: `${futureDate()} 13:30`,
        },
      ];

      const result = await execute({ jobId: 100, requestedDate: `${futureDate()} 14:30` });

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.PRECHECK_BOOKED_JOB_UNVERIFIABLE);
      expect(result.success).toBe(false);
      expect(result.workOrderId).toBe(467501);
      expect(result.interviewTime).toBe(`${futureDate()} 13:30`);
      expect(result.interviewTimeHuman).toContain('13:30');
      expect(context.ledger.jobs.invalidatedJobIds).toEqual([]);
      expect(context.ledger.jobs.attestedFocusJob).toBeNull();
      expect(longTerm.getActiveBookings).not.toHaveBeenCalled();
      expect(result._replyInstruction).toContain('预约仍然有效');
      expect(result._replyInstruction).toContain('工单 467501');
      expect(result._replyInstruction).toContain('禁止对候选人说排不上、招满、名额已满');
      expect(result._replyInstruction).toContain('禁止调用 duliday_job_list');
      expect(result._replyInstruction).toContain('禁止调用 duliday_interview_booking');
      expect(result._replyInstruction).toContain(
        'request_handoff(reasonCode="modify_appointment")',
      );
      expect(result._replyInstruction).not.toContain('排不上。');
    });

    it('快照两张不同岗位工单、命中第二张 → 同轮改约转人工卡片带第二张工单与岗位', async () => {
      context.archive.bookingWorkOrders = [
        {
          workOrderId: 467500,
          jobId: 200,
          source: 'active_booking',
          signupSource: 'AI',
          ownedByCandidate: true,
          interviewTime: `${futureDate()} 10:00`,
        },
        {
          workOrderId: 467501,
          jobId: 100,
          source: 'active_booking',
          signupSource: 'AI',
          ownedByCandidate: true,
          interviewTime: `${futureDate()} 13:30`,
        },
      ];

      const precheck = await execute({ jobId: 100, requestedDate: `${futureDate()} 15:00` });
      expect(precheck.errorType).toBe(TOOL_ERROR_TYPES.PRECHECK_BOOKED_JOB_UNVERIFIABLE);
      expect(context.ledger.jobs.resolvedWorkOrderId).toBe(467501);
      expect(context.ledger.jobs.resolvedJobId).toBe(100);

      const handoff = buildRequestHandoffTool(
        { dispatch: jest.fn() } as never,
        { getChatHistory: jest.fn().mockResolvedValue([]) } as never,
        { getSessionState: jest.fn().mockResolvedValue(null) } as never,
        longTerm as never,
        { record: jest.fn() } as never,
      )({ ...context, session: { ...context.session, chatId: 'chat-1' } });
      const result = (await handoff.execute!(
        {
          reasonCode: 'modify_appointment',
          reason: '原面试 13:30，候选人想改到 15:00',
        } as never,
        {
          toolCallId: 'handoff-test',
          context: {},
          messages: [],
          abortSignal: undefined as never,
        },
      )) as Record<string, any>;

      expect(result.sideEffect).toEqual(
        expect.objectContaining({ workOrderId: 467501, jobId: 100 }),
      );
    });

    it('只有 active_booking 指针（建单早于 30 分钟查重窗）也命中——不复用查重时间窗', async () => {
      longTerm.getActiveBookings.mockResolvedValue([
        {
          work_order_id: 467501,
          job_id: 100,
          linked_at: new Date(Date.now() - 6 * 60 * 60_000).toISOString(),
          interview_time: `${futureDate()} 13:30:00`,
        },
      ]);

      const result = await execute({ jobId: 100 });

      expect(longTerm.getActiveBookings).toHaveBeenCalledWith('corp-1', 'user-1');
      expect(result.errorType).toBe(TOOL_ERROR_TYPES.PRECHECK_BOOKED_JOB_UNVERIFIABLE);
      expect(result.workOrderId).toBe(467501);
      expect(context.ledger.jobs.invalidatedJobIds).toEqual([]);
    });

    it('快照工单本人校验未通过（ownedByCandidate=false）→ 仍走原 job_not_found 路径', async () => {
      context.archive.bookingWorkOrders = [
        {
          workOrderId: 467501,
          jobId: 100,
          source: 'out_of_band',
          signupSource: 'SUPPLIER',
          ownedByCandidate: false,
          interviewTime: `${futureDate()} 13:30`,
        },
      ];

      const result = await execute({ jobId: 100 });

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.PRECHECK_JOB_NOT_FOUND);
      expect(context.ledger.jobs.invalidatedJobIds).toEqual([100]);
    });

    it.each([
      { pointerId: 467501, expected: TOOL_ERROR_TYPES.PRECHECK_JOB_NOT_FOUND },
      { pointerId: 467502, expected: TOOL_ERROR_TYPES.PRECHECK_BOOKED_JOB_UNVERIFIABLE },
    ])('岗位查不到时按工单号排除代报指针 $pointerId', async ({ pointerId, expected }) => {
      context.archive.bookingWorkOrders = [
        { workOrderId: 467501, jobId: 100, source: 'out_of_band', ownedByCandidate: false },
      ];
      longTerm.getActiveBookings.mockResolvedValue([
        { work_order_id: pointerId, job_id: 100, linked_at: new Date().toISOString() },
      ]);

      const result = await execute({ jobId: 100 });
      expect(result.errorType).toBe(expected);
      expect(result.workOrderId).toBe(pointerId === 467501 ? undefined : pointerId);
    });

    it('别的岗位的预约、面试日已过的预约、存量空 job_id 指针都不算 → 原 job_not_found 路径', async () => {
      context.archive.bookingWorkOrders = [
        { workOrderId: 1, jobId: 200, source: 'active_booking', interviewTime: null },
        { workOrderId: 2, jobId: 100, source: 'active_booking', interviewTime: '2020-01-01 13:30' },
      ];
      longTerm.getActiveBookings.mockResolvedValue([
        { work_order_id: 3, job_id: null, linked_at: new Date().toISOString() },
      ]);

      const result = await execute({ jobId: 100 });

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.PRECHECK_JOB_NOT_FOUND);
      expect(context.ledger.jobs.invalidatedJobIds).toEqual([100]);
    });

    it('多人代报（candidatePhone）不拿当前联系人的预约保护他人的查询', async () => {
      context.archive.bookingWorkOrders = [
        { workOrderId: 467501, jobId: 100, source: 'active_booking', interviewTime: null },
      ];

      const result = await execute({ jobId: 100, candidatePhone: '13800138000' });

      expect(result.errorType).toBe(TOOL_ERROR_TYPES.PRECHECK_JOB_NOT_FOUND);
    });
  });

  it('同岗位在途工单回执带出工单所在面试窗口（窗口内到达不算改约的接地事实）', async () => {
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
    longTerm.getActiveBookings.mockResolvedValue([
      {
        work_order_id: 467501,
        job_id: 100,
        linked_at: new Date(Date.now() - 47_000).toISOString(),
        interview_time: `${getTomorrowDate()} 13:30:00`,
      },
    ]);

    const result = await execute({ jobId: 100 });

    expect(result.nextAction).toBe('already_booked');
    expect(result.duplicateBookingGuard).toMatchObject({
      workOrderId: 467501,
      interviewWindow: '10:00-18:00',
    });
    expect(result._replyInstruction).toContain('所在面试时段 10:00-18:00');
  });

  it('逐行填满模板与自然表达走同一路径：资料授权，无时间则 select_interview_time', async () => {
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
    const filledTemplate = ['姓名：兮兮', '联系电话：18271421690', '年龄：25', '性别：女'].join(
      '\n',
    );
    context.turnInput.messages = [{ role: 'user', content: filledTemplate }];

    const result = await execute({
      jobId: 100,
      fieldValueProposals: [
        { labelTitle: '姓名', value: '兮兮', quote: '姓名：兮兮' },
        { labelTitle: '联系电话', value: '18271421690', quote: '联系电话：18271421690' },
        { labelTitle: '年龄', value: '25', quote: '年龄：25' },
        { labelTitle: '性别', value: '女', quote: '性别：女' },
      ],
    });

    expect(result.collectionVerdict).toBe('ready');
    expect(result.nextAction).toBe('select_interview_time');
    expect(result.interview.availabilityAuthority).toEqual(
      expect.objectContaining({
        timezone: 'Asia/Shanghai',
        authoritativeField: 'bookableSlots',
      }),
    );
    expect(result._replyInstruction).toContain('严禁根据“当天”或当前钟点二次计算');
    expect(result.recap).toBeUndefined();
    expect(currentForm?.lastRecap).toBeUndefined();
    expect(context.ledger.jobs.collectionReadyJobId).toBeUndefined();
  });

  it('多轮里的明确候选人作答同样直接资料授权，不生成 recap', async () => {
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
    context.turnInput.messages = [
      {
        role: 'assistant',
        content: '你先把资料发我，我帮你约：\n姓名：\n联系电话：\n年龄：\n性别：',
      },
      {
        role: 'user',
        content: ['姓名：兮兮', '联系电话：18271421690', '年龄：25', '性别：女'].join('\n'),
      },
      { role: 'assistant', content: '收到你的资料啦，我先核对一下' },
      { role: 'user', content: '对' },
    ];

    const result = await execute({
      jobId: 100,
      fieldValueProposals: [
        { labelTitle: '姓名', value: '兮兮', quote: '姓名：兮兮' },
        { labelTitle: '联系电话', value: '18271421690', quote: '联系电话：18271421690' },
        { labelTitle: '年龄', value: '25', quote: '年龄：25' },
        { labelTitle: '性别', value: '女', quote: '性别：女' },
      ],
    });

    expect(result.nextAction).toBe('select_interview_time');
    expect(result.recap).toBeUndefined();
    expect(currentForm?.lastRecap).toBeUndefined();
  });

  // 生产 chat 6a8d583b：年龄被公证退回，工具只回了 missing=[年龄]、没说为什么，
  // 模型于是回头再问候选人一遍。拒收必须对模型可见，与 unmatchedAnswers 同形。
  it('公证拒收对模型可见：rejectedAnswers 带原因与改法，收资指令点名被退回的字段', async () => {
    const text = '我叫兮兮，我是女的';
    context.turnInput.messages = [{ role: 'user', content: text }];

    const result = await execute({
      jobId: 100,
      fieldValueProposals: [
        { labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' },
        // 候选人这句话里没有电话，模型却提交了一个号码——公证必须退回。
        { labelTitle: '联系电话', value: '18271421690', quote: '我叫兮兮，我是女的' },
      ],
    });

    expect(result.rejectedAnswers).toEqual([
      expect.objectContaining({ labelTitle: '联系电话', reason: 'value_not_in_source_text' }),
    ]);
    expect(result.rejectedAnswers[0].hint).toContain('不要提交自行加工过的值');
    expect(result._replyInstruction).toContain('联系电话');
    expect(result._replyInstruction).toContain('被公证退回');
    // 退回的字段没有入账，仍在待收清单里。
    expect(result.bookingChecklist.missingFields).toContain('联系电话');
  });

  it.each([
    { labelTitle: '年龄', value: '99', quote: '我99岁', constraint: '14–70 的整数' },
    {
      labelTitle: '联系电话',
      value: '12345',
      quote: '我的联系电话是12345',
      constraint: '11 位大陆手机号',
    },
  ])('非法$labelTitle返回可执行的形态约束，而非岗位筛退', async (proposal) => {
    const { constraint, ...fieldValueProposal } = proposal;
    context.turnInput.messages = [{ role: 'user', content: proposal.quote }];
    const result = await execute({ jobId: 100, fieldValueProposals: [fieldValueProposal] });

    expect(result.rejectedAnswers).toContainEqual(
      expect.objectContaining({
        labelTitle: proposal.labelTitle,
        reason: 'invalid_value_shape',
        action: 'retry_submission',
        hint: expect.stringContaining(constraint),
      }),
    );
    expect(result.rejectedAnswers[0].hint).toContain('不代表符合岗位招聘要求');
    expect(result.bookingChecklist.missingFields).toContain(proposal.labelTitle);
    expect(result.nextAction).not.toBe('screening_rejected');
  });

  it('身份闸门拒绝昵称后要求补问真名，禁止原值重投', async () => {
    context.turnInput.messages = [{ role: 'user', content: '我是兮兮' }];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '姓名', value: '兮兮', quote: '我是兮兮' }],
    });

    expect(result.rejectedAnswers).toEqual([
      expect.objectContaining({
        labelTitle: '姓名',
        reason: 'identity_gate_rejected',
        action: 'ask_candidate',
        hint: expect.stringContaining('自动打招呼里的昵称'),
      }),
    ]);
    expect(result._replyInstruction).toContain('禁止原值重投');
    expect(result._replyInstruction).toContain('等待新回复后再提交');
    expect(result._replyInstruction).not.toContain('已有真实答案不要重复询问');
  });

  it('选项型字段词表拒收：回执列全本槽合法选项原文（accepted+rejected），审计落 value_not_in_contract_vocabulary', async () => {
    // 社保族已无确定性适配器（2026-09-08 拆除）：模型作证给契约选项原文，代码只核词表。
    const socialInsuranceField = {
      labelId: 12,
      labelTitle: '社保缴纳情况',
      fieldType: 'SINGLE_OPTION' as const,
      required: true,
      acceptedOptions: [
        { optionCode: '1', optionLabel: '本人缴纳本地社保' },
        { optionCode: '2', optionLabel: '无公司在缴社保流水' },
        { optionCode: '4', optionLabel: '本人缴纳外地社保' },
      ],
      rejectedOptions: [
        { optionCode: '3', optionLabel: '公司缴纳本地社保' },
        { optionCode: '5', optionLabel: '公司缴纳外地社保' },
      ],
    };
    sponge.fetchJobCollectionContract.mockResolvedValue({
      jobId: 100,
      fields: [socialInsuranceField],
    });
    context.turnInput.messages = [{ role: 'user', content: '社保缴纳情况：个人灵活社保' }];

    const result = await execute({
      mode: 'validate',
      jobId: 100,
      fieldValueProposals: [
        {
          labelTitle: '社保缴纳情况',
          value: '个人灵活社保',
          quote: '社保缴纳情况：个人灵活社保',
        },
      ],
    });
    expect(result.rejectedAnswers).toEqual([
      expect.objectContaining({
        labelTitle: '社保缴纳情况',
        reason: 'value_not_in_contract_vocabulary',
        action: 'retry_submission',
      }),
    ]);
    const hint: string = result.rejectedAnswers[0].hint;
    for (const label of [
      '本人缴纳本地社保',
      '无公司在缴社保流水',
      '本人缴纳外地社保',
      '公司缴纳本地社保',
      '公司缴纳外地社保',
    ]) {
      expect(hint).toContain(label);
    }
    expect(hint).toContain('禁止猜选项');
    expect(currentForm?.slots[12]?.state).toBe('empty');
    expect(observer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'collection_form_audit',
        kind: 'proposal_rejected',
        labelId: 12,
        labelTitle: '社保缴纳情况',
        fieldType: 'SINGLE_OPTION',
        reason: 'value_not_in_contract_vocabulary',
      }),
    );
  });

  it('年龄落在岗位弹性带内：资料齐全也不给 ready_to_book，改 age_boundary_handoff 转人工裁量', async () => {
    // screenValue 对 boundary（超上限 ≤3 岁）放行落槽，但海绵报名接口按硬区间必拒（2026-09-08 实测）。
    const agedContract = CONTRACT.map((field) =>
      field.labelId === 103
        ? {
            ...field,
            valueSpec: { kind: 'number' as const, min: 18, max: 35, unit: '岁', genderRanges: [] },
          }
        : field,
    );
    sponge.fetchJobCollectionContract.mockResolvedValue({ jobId: 100, fields: agedContract });
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
    context.turnInput.messages = [
      { role: 'user', content: '我叫兮兮，电话18271421690，我今年36岁，我是女的，明天面试' },
    ];
    const result = await execute({
      jobId: 100,
      requestedDate: '明天',
      fieldValueProposals: [
        { labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' },
        { labelTitle: '联系电话', value: '18271421690', quote: '电话18271421690' },
        { labelTitle: '年龄', value: '36', quote: '我今年36岁' },
        { labelTitle: '性别', value: '女', quote: '我是女的' },
      ],
    });
    expect(currentForm?.slots[103]?.state).toBe('filled');
    expect(result.collectionVerdict).toBe('ready');
    expect(result.nextAction).toBe('age_boundary_handoff');
    expect(result._replyInstruction).toContain('identity_age_exception');
    expect(result._replyInstruction).toContain('禁止调用 duliday_interview_booking');
    expect(context.ledger.jobs.collectionReadyJobId).toBeUndefined();
  });

  // 2026-10-19 BadCase [13]（飞书 wfw08nu5，trace batch_6aca144ace406a6aeee2726c_1791629394395）：面试窗口为纯日期，
  // 全部 slot requiresManualConfirmation，旧 nextAction 仍是 select_interview_time——回执既禁 booking 又不指示转人工，
  // 模型自行承诺"我会在截止前帮你提交初筛，留意来电"，候选人没报上名也没人跟进，两天后真人手动回"门店招满"。
  describe('面试窗口全部只标日期（无可自助提交时段）', () => {
    const filledProposals = [
      { labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' },
      { labelTitle: '联系电话', value: '18271421690', quote: '电话18271421690' },
      { labelTitle: '年龄', value: '25', quote: '我今年25岁' },
      { labelTitle: '性别', value: '女', quote: '我是女的' },
    ];

    it('所有固定场次都已结束时，空时段也直接转人工', async () => {
      sponge.fetchJobs.mockResolvedValue({
        jobs: [
          {
            ...JOB,
            interviewProcess: {
              firstInterview: {
                firstInterviewWay: '线下面试',
                periodicInterviewTimes: [],
                fixedInterviewTimes: [
                  {
                    interviewDate: '2020-01-01',
                    interviewTimes: [{ interviewStartTime: '09:00', interviewEndTime: '10:00' }],
                  },
                ],
              },
            },
          },
        ],
      });
      context.turnInput.messages = [
        { role: 'user', content: '我叫兮兮，电话18271421690，我今年25岁，我是女的' },
      ];
      const result = await execute({ jobId: 100, fieldValueProposals: filledProposals });
      expect(result.interview.bookableSlots ?? []).toEqual([]);
      expect(result.nextAction).toBe('interview_time_manual_handoff');
      expect(result._replyInstruction).toContain('reasonCode=interview_slot_coordination');
    });

    it('外部预填资料先确认复述，确认后才允许人工协调日期型面试', async () => {
      sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_DATE_ONLY_WINDOWS] });
      currentForm = filledForm();
      const pending = await execute({ jobId: 100, mode: 'query' });
      expect(pending.nextAction).toBe('confirm_collection');
      expect(pending.recap.candidateMessage).toContain('姓名：兮兮');
      expect(pending._replyInstruction).toContain('禁止展示为可选时间');
      expect(pending._replyInstruction).not.toContain('允许一轮确认资料并选时间');
      expect(context.ledger.jobs.attestedFocusJob?.interviewTimeRanges).toBeUndefined();
      expect(
        pending.interview.bookableSlots.every(
          (slot: { bookingAllowed: boolean }) => !slot.bookingAllowed,
        ),
      ).toBe(true);
      expect(context.ledger.jobs.collectionReadyJobId).toBeUndefined();

      context.turnInput.messages = recapDialogue('没问题');
      const confirmed = await execute(recapConfirmationInput());
      expect(currentForm?.lastRecap?.affirmed).toBe(true);
      expect(confirmed.nextAction).toBe('interview_time_manual_handoff');
      expect(context.ledger.jobs.collectionReadyJobId).toBeUndefined();
    });

    it('资料收齐后不给 select_interview_time，改 interview_time_manual_handoff 并要求 request_handoff(interview_slot_coordination)', async () => {
      sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_DATE_ONLY_WINDOWS] });
      context.turnInput.messages = [
        { role: 'user', content: '我叫兮兮，电话18271421690，我今年25岁，我是女的' },
      ];
      const result = await execute({ jobId: 100, fieldValueProposals: filledProposals });

      expect(result.collectionVerdict).toBe('ready');
      expect(result.nextAction).toBe('interview_time_manual_handoff');
      expect(result._replyInstruction).toContain('禁止调用 duliday_interview_booking');
      expect(result._replyInstruction).toContain('reasonCode=interview_slot_coordination');
      expect(result._replyInstruction).toContain('不要承诺"我会在截止前帮你提交');
      // 没有 booking 凭据：同轮 booking 会被 collectionReadyJobId 闸拒绝
      expect(context.ledger.jobs.collectionReadyJobId).toBeUndefined();
      expect(ops.recordEvent).not.toHaveBeenCalled();
      // 工具结果里没有任何可挑的时间：扁平选项为空，slot 全部不可约
      expect(result.interview.upcomingTimeOptions).toBeUndefined();
      expect(result.interview.nearestBookableSlot).toBeUndefined();
      expect(result.interview.bookableSlots.length).toBeGreaterThan(0);
      expect(
        result.interview.bookableSlots.every(
          (slot: { bookingAllowed: boolean; requiresManualConfirmation?: boolean }) =>
            !slot.bookingAllowed && slot.requiresManualConfirmation === true,
        ),
      ).toBe(true);
    });

    it('资料未齐时照常 collect_fields，但不再给候选人列"可约时间"选项', async () => {
      sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_DATE_ONLY_WINDOWS] });
      const result = await execute({ jobId: 100, mode: 'query' });

      expect(result.nextAction).toBe('collect_fields');
      expect(result.interview.upcomingTimeOptions).toBeUndefined();
      expect(
        result.interview.bookableSlots.every(
          (slot: { bookingAllowed: boolean }) => !slot.bookingAllowed,
        ),
      ).toBe(true);
    });

    it('有真实可约窗口的岗位不受影响：仍走 select_interview_time / ready_to_book', async () => {
      sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
      context.turnInput.messages = [
        { role: 'user', content: '我叫兮兮，电话18271421690，我今年25岁，我是女的' },
      ];
      const result = await execute({ jobId: 100, fieldValueProposals: filledProposals });
      expect(result.nextAction).toBe('select_interview_time');
      expect(result.interview.upcomingTimeOptions?.length).toBeGreaterThan(0);
    });
  });

  // 生产 batch …_1789456796864：体重 76 被筛退，候选人改口「实际65」后模型提交 correct，
  // 改口在公证之前被 disqualified 棘轮挡回；回执里什么都没有，模型只能猜"系统不信任"，
  // 上一轮还向候选人许了"说下真实体重我帮你更新"这种状态机永远兑现不了的话。
  it('本人主动询问办证后能否重新报名时，保留原判并中性澄清；明确愿意后才重开', async () => {
    const health = {
      labelId: 105,
      labelTitle: '有无本地健康证',
      fieldType: 'SINGLE_OPTION' as const,
      required: true,
      acceptedOptions: [{ optionCode: 'accept', optionLabel: '无本地有效健康证，接受办理' }],
      rejectedOptions: [{ optionCode: 'decline', optionLabel: '无本地有效健康证，不接受办理' }],
    };
    const contract = [...CONTRACT, health];
    sponge.fetchJobCollectionContract.mockResolvedValue({ jobId: 100, fields: contract });
    currentForm = createForm({ jobId: 100, contract });
    currentForm.slots[105] = {
      labelId: 105,
      state: 'disqualified',
      askCount: 1,
      value: {
        value: health.rejectedOptions[0].optionLabel,
        optionCodes: ['decline'],
        sourceText: '我不办健康证',
        producer: 'candidate_quote',
      },
    };
    const correction = async (quote: string, followup?: string) => {
      context.turnInput.messages = [
        { role: 'assistant', content: '你现在愿意办理吗？' },
        { role: 'user', content: quote },
      ];
      if (followup) context.turnInput.messages.push({ role: 'user', content: followup });
      return execute({
        jobId: 100,
        fieldValueProposals: [
          {
            labelTitle: health.labelTitle,
            value: health.acceptedOptions[0].optionLabel,
            quote,
            operation: 'correct',
          },
        ],
      });
    };
    const pending = await correction('那接受办理呢可以吗');
    expect(pending.rejectedAnswers[0].action).toBe('ask_candidate');
    expect(pending._replyInstruction).toContain('中性询问');
    expect(pending.rejection.candidateMessage).toContain('按你现在的实际意愿重新核实');
    expect(currentForm.slots[105].state).toBe('disqualified');
    const updated = await correction('我愿意办理', '那就这家');
    expect(updated.nextAction).toBe('collect_fields');
    expect(currentForm.slots[105].state).toBe('filled');
  });

  it('筛退槽位的改口被挡回：rejectedAnswers 以 action=drop 回显、审计落 proposal_ignored、指令禁止重投与邀请重报', async () => {
    const agedContract = CONTRACT.map((field) =>
      field.labelId === 103
        ? {
            ...field,
            valueSpec: { kind: 'number' as const, min: 18, max: 35, unit: '岁', genderRanges: [] },
          }
        : field,
    );
    sponge.fetchJobCollectionContract.mockResolvedValue({ jobId: 100, fields: agedContract });
    context.turnInput.messages = [{ role: 'user', content: '我今年45岁' }];
    const first = await execute({
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '年龄', value: '45', quote: '我今年45岁' }],
    });
    expect(first.nextAction).toBe('screening_rejected');
    expect(currentForm?.slots[103]?.state).toBe('disqualified');

    context.turnInput.messages = [
      { role: 'user', content: '我今年45岁' },
      { role: 'assistant', content: '这个岗位年龄要求 18-35 岁，你这边暂时对不上' },
      { role: 'user', content: '实际30' },
    ];
    const second = await execute({
      jobId: 100,
      fieldValueProposals: [
        { labelTitle: '年龄', value: '30', quote: '实际30', operation: 'correct' },
      ],
    });

    expect(second.nextAction).toBe('screening_rejected');
    expect(currentForm?.slots[103]?.state).toBe('disqualified');
    expect(currentForm?.slots[103]?.value?.value).toBe('45');
    expect(second.rejectedAnswers).toEqual([
      expect.objectContaining({
        labelTitle: '年龄',
        reason: 'slot_disqualified',
        action: 'drop',
        hint: expect.stringContaining('本岗终态'),
      }),
    ]);
    expect(second._replyInstruction).toContain('年龄 的改口未入账');
    expect(second._replyInstruction).toContain('不要邀请候选人重报数值');
    expect(observer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'collection_form_audit',
        kind: 'proposal_ignored',
        labelId: 103,
        labelTitle: '年龄',
        reason: 'slot_disqualified',
      }),
    );
  });

  it('没有拒收时不返回 rejectedAnswers，收资指令保持原样', async () => {
    context.turnInput.messages = [{ role: 'user', content: '我叫兮兮' }];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' }],
    });

    expect(result.rejectedAnswers).toBeUndefined();
    expect(result._replyInstruction).not.toContain('被公证退回');
  });

  // 生产 chat 6a9117face406a6aee7f99c9：候选人打字填「上传简历」，通用提示「核对后重投」
  // 引导模型同轮重投，两次拒收一轮烧光「读不懂两次」配额，候选人只作答一次即转人工。
  it('FILE 字段文字作答：拒收提示改为让候选人发文件；同轮重投不熔断，下一轮仍失败才转人工', async () => {
    const fileContract = [
      ...CONTRACT,
      {
        labelId: 149,
        labelTitle: '上传简历',
        fieldType: 'FILE' as const,
        required: true,
        acceptedOptions: [],
        rejectedOptions: [],
      },
    ];
    sponge.fetchJobCollectionContract.mockResolvedValue({ jobId: 100, fields: fileContract });
    context.session.turnId = 'batch-turn-1';
    const text = '上传简历：之前在宿迁开挖掘机，后来在苏州当司机';
    context.turnInput.messages = [{ role: 'user', content: text }];

    const fileProposal = {
      labelTitle: '上传简历',
      value: '之前在宿迁开挖掘机，后来在苏州当司机',
      quote: text,
    };
    const first = await execute({
      mode: 'validate',
      jobId: 100,
      fieldValueProposals: [fileProposal],
    });
    expect(first.rejectedAnswers).toEqual([
      expect.objectContaining({ labelTitle: '上传简历', reason: 'invalid_value_shape' }),
    ]);
    expect(first.rejectedAnswers[0].hint).toContain('直接把简历文件或简历截图/照片发过来');
    expect(first.rejectedAnswers[0].hint).not.toContain('手机号非 11 位');
    expect(first.nextAction).toBe('collect_fields');

    // 模型收到拒收回执后同轮原样重投：不得把「读不懂两次」的配额一轮烧光。
    const sameTurnRetry = await execute({
      mode: 'validate',
      jobId: 100,
      fieldValueProposals: [fileProposal],
    });
    expect(sameTurnRetry.nextAction).toBe('collect_fields');

    // 同一句话滞留在证据窗里被下一轮重新解析，也不得再烧一次配额：
    // 熔断配额按**作答内容**记，不按轮数记（生产 chat 6a94e92d… 籍贯「南京」案）。
    context.session.turnId = 'batch-turn-2';
    const sameTextNextTurn = await execute({
      mode: 'validate',
      jobId: 100,
      fieldValueProposals: [fileProposal],
    });
    expect(sameTextNextTurn.nextAction).toBe('collect_fields');

    // 候选人**换了一句**仍以文字作答（发文件引导已明确给过）→ 这才转人工。
    context.session.turnId = 'batch-turn-3';
    context.turnInput.messages = [{ role: 'user', content: '上传简历：我还开过叉车' }];
    const nextTurn = await execute({
      mode: 'validate',
      jobId: 100,
      fieldValueProposals: [
        {
          labelTitle: '上传简历',
          value: '我还开过叉车',
          quote: '上传简历：我还开过叉车',
        },
      ],
    });
    expect(nextTurn.nextAction).toBe('handoff');
  });

  it('ask_limit_exhausted 后候选人补齐对应字段，解除 handoff 并进入选时间', async () => {
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
    sponge.fetchJobCollectionContract.mockResolvedValue({
      jobId: 100,
      fields: PROFESSIONAL_CONTRACT,
    });
    currentForm = createForm({ jobId: 100, contract: PROFESSIONAL_CONTRACT });
    currentForm.slots[213].askCount = 2;
    currentForm.slots[213].lastAskCountedTurnId = 'previous-turn';
    currentForm.escalatedReason = 'ask_limit_exhausted: 213';
    context.session.turnId = 'candidate-filled-professional';
    context.turnInput.messages = [
      { role: 'assistant', content: '你什么专业？没有就是无' },
      { role: 'user', content: '专业：无' },
    ];

    const result = await execute({
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '专业', value: '无', quote: '专业：无' }],
    });

    expect(result.collectionVerdict).toBe('ready');
    expect(result.nextAction).toBe('select_interview_time');
    expect(currentForm?.slots[213].state).toBe('filled');
    expect(currentForm?.slots[213].askCount).toBe(2);
    expect(currentForm?.escalatedReason).toBeUndefined();
    expect(result.recap).toBeUndefined();
  });

  it('archive 外部预填的 ready 表单进入 confirm_collection', async () => {
    currentForm = filledForm();
    currentForm.lastRecap = undefined;
    const result = await execute({ jobId: 100 });
    expect(result.collectionVerdict).toBe('ready');
    expect(result.nextAction).toBe('confirm_collection');
    expect(result.recap.candidateMessage).toContain('姓名：兮兮');
    expect(context.ledger.jobs.collectionReadyJobId).toBeUndefined();
  });

  it.each(['没问题', '好的', '确认', '没问题，麻烦老师了', '可以的，麻烦了'])(
    '明确确认“%s”均以同形态 recapConfirmation 绑定真实相邻 recap 后一次放行',
    async (candidateQuote) => {
      currentForm = filledForm();
      context.turnInput.messages = recapDialogue(candidateQuote);
      const input = recapConfirmationInput();
      expect(input.recapConfirmation).toBe(true);

      const result = await execute(input);

      expect(result.nextAction).toBe('ready_to_book');
      expect(currentForm?.lastRecap?.affirmed).toBe(true);
      expect(context.ledger.jobs.collectionReadyJobId).toBe(100);
    },
  );

  it('外部预填 recap 与选择时间可在同一候选人轮完成', async () => {
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
    currentForm = filledForm();
    const candidateQuote = '没问题，明天可以面试';
    context.turnInput.messages = recapDialogue(candidateQuote);

    const result = await execute({
      ...recapConfirmationInput(),
      requestedDate: '明天',
    });

    expect(currentForm?.lastRecap?.affirmed).toBe(true);
    expect(currentForm?.scheduleDraft).toEqual(
      expect.objectContaining({
        requestedDate: getTomorrowDate(),
        selectedInterviewTime: expect.any(String),
      }),
    );
    expect(result.nextAction).toBe('ready_to_book');
    expect(context.ledger.jobs.collectionReadyJobId).toBe(100);
  });

  it('候选人纠正最后一个外部预填值后重新派生为无 recap，无时间则只选时间', async () => {
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
    sponge.fetchJobCollectionContract.mockResolvedValue({
      jobId: 100,
      fields: PROFESSIONAL_CONTRACT,
    });
    currentForm = createForm({ jobId: 100, contract: PROFESSIONAL_CONTRACT });
    currentForm.slots[213] = {
      labelId: 213,
      state: 'filled',
      askCount: 0,
      value: { value: '市场营销', sourceText: '档案：市场营销', producer: 'archive' },
    };
    currentForm.lastRecap = { labelIds: [213] };
    const text = '专业不是市场营销，是计算机';
    context.turnInput.messages = [{ role: 'user', content: text }];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [
        { labelTitle: '专业', value: '计算机', quote: text, operation: 'correct' },
      ],
    });
    expect(currentForm?.slots[213].value).toEqual(
      expect.objectContaining({ value: '计算机', producer: 'model' }),
    );
    expect(currentForm?.lastRecap).toBeUndefined();
    expect(result.nextAction).toBe('select_interview_time');
  });

  it('未提交 recapConfirmation 时，短答也不能旁路 recap notary', async () => {
    currentForm = filledForm();
    context.turnInput.messages = recapDialogue('好的');
    const result = await execute({ jobId: 100 });
    expect(result.nextAction).toBe('confirm_collection');
    expect(currentForm?.lastRecap?.affirmed).not.toBe(true);
    expect(context.ledger.jobs.collectionReadyJobId).toBeUndefined();
  });

  it('lastRecap 已落账但当前 KV 从未真实送达时补回官方 candidateMessage', async () => {
    currentForm = filledForm();
    context.turnInput.messages = [{ role: 'user', content: '我看一下' }];

    const result = await execute({ jobId: 100 });

    expect(result.nextAction).toBe('confirm_collection');
    expect(result.recap.candidateMessage).toContain('姓名：兮兮');
    expect(result.recap.candidateMessage).toContain('联系电话：18271421690');
    expect(result._replyInstruction).toContain('发送 recap.candidateMessage');
  });

  it('先确认复述、下一轮再选面试日期时仍放行 booking', async () => {
    currentForm = filledForm();
    context.turnInput.messages = recapDialogue('没问题');
    const confirmed = await execute(recapConfirmationInput());
    expect(confirmed.nextAction).toBe('ready_to_book');
    expect(currentForm?.lastRecap?.affirmed).toBe(true);

    // 模拟新回合：ledger 是轮内态，但 Redis 表单保留上轮的复述确认。
    context.ledger.markCollectionReady(undefined);
    context.turnInput.messages = [{ role: 'user', content: '明天10点' }];
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });

    const dated = await execute({ jobId: 100, requestedDate: '明天' });
    expect(dated.nextAction).toBe('ready_to_book');
    expect(dated.interview.requestedDate).toEqual(
      expect.objectContaining({ value: getTomorrowDate(), status: 'available' }),
    );
    expect(context.ledger.jobs.collectionReadyJobId).toBe(100);
  });

  it('隔轮追认：复述后插入简短追问轮，候选人再确认仍可入账（死锁回归）', async () => {
    // 生产 chat 6a951ac7ce406a6aeea1338c 形态：紧邻 assistant 组只有简短追问、
    // 不含「标签：值」行；快照未变时在案复述仍是有效锚点，「没」这类语境化短答可入账。
    currentForm = filledForm();
    context.turnInput.messages = [
      ...recapDialogue('稍等'),
      { role: 'assistant', content: '好嘞，确认下没问题我就帮你提交' },
      { role: 'user', content: '没' },
    ];
    const result = await execute(recapConfirmationInput());
    expect(result.nextAction).toBe('ready_to_book');
    expect(currentForm?.lastRecap?.affirmed).toBe(true);
    expect(context.ledger.jobs.collectionReadyJobId).toBe(100);
  });

  it('recapConfirmation 找不到真实送达的当前快照时给模型回执并落审计', async () => {
    currentForm = filledForm();
    context.turnInput.messages = [{ role: 'user', content: '好的' }];
    const result = await execute(recapConfirmationInput());
    expect(result.nextAction).toBe('confirm_collection');
    expect(result.rejectedRecapConfirmation).toEqual({
      reason: 'recap_snapshot_mismatch',
      hint: expect.stringContaining('官方文本'),
    });
    expect(result._replyInstruction).toContain('rejectedRecapConfirmation');
    expect(observer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'collection_form_audit',
        kind: 'recap_confirmation_rejected',
        reason: 'recap_snapshot_mismatch',
        channel: 'recap_confirmation',
      }),
    );
  });

  it('复述被改写送达时判快照失配，并返回官方文案供照发重投', async () => {
    // 生产 chat 6a951cadce406a6aeed925e7 形态：模型没照发官方复述，标签被改写，
    // 教科书式「好的」也无法入账；回执给出官方文案让模型重发走出死锁。
    currentForm = filledForm();
    context.turnInput.messages = [
      {
        role: 'assistant',
        content: '资料确认下：\n名字 兮兮\n电话 18271421690\n确认无误我就帮你提交了',
      },
      { role: 'user', content: '好的' },
    ];
    const result = await execute(recapConfirmationInput());
    expect(result.nextAction).toBe('confirm_collection');
    expect(result.rejectedRecapConfirmation.reason).toBe('recap_snapshot_mismatch');
    expect(result.recap.candidateMessage).toContain('姓名：兮兮');
    expect(result._replyInstruction).toContain('照发');
    expect(currentForm?.lastRecap?.affirmed).not.toBe(true);
  });

  it('确认词与纠错混排（对的，但是电话错了）不判确认，停在 confirm_collection', async () => {
    currentForm = filledForm();
    context.turnInput.messages = [{ role: 'user', content: '对的，但是电话错了' }];
    const result = await execute({ jobId: 100 });
    expect(result.nextAction).toBe('confirm_collection');
  });

  it('候选人纠正复述里的年龄时只重开并改写该槽，其它槽保持 filled', async () => {
    currentForm = filledForm();
    context.turnInput.messages = [{ role: 'user', content: '年龄不是25，是26' }];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [
        {
          labelTitle: '年龄',
          value: '26',
          quote: '年龄不是25，是26',
          operation: 'correct',
        },
      ],
    });
    expect(result.nextAction).toBe('confirm_collection');
    expect(currentForm?.slots[103].value?.value).toBe('26');
    expect(currentForm?.slots[101].value?.value).toBe('兮兮');
    expect(result.recap.candidateMessage).toContain('年龄：26');
  });

  it('同值 correct 是 no-op，不作废 lastRecap 也不重复发送整张复述', async () => {
    currentForm = filledForm();
    context.turnInput.messages = recapDialogue('年龄还是 25');

    const result = await execute({
      jobId: 100,
      fieldValueProposals: [
        {
          labelTitle: '年龄',
          value: ' ２５ ',
          quote: '年龄还是 25',
          operation: 'correct',
        },
      ],
    });

    expect(result.nextAction).toBe('confirm_collection');
    expect(currentForm?.slots[103].value?.value).toBe('25');
    expect(currentForm?.lastRecap).toEqual({ labelIds: [101, 102, 103, 104] });
    expect(result.recap.candidateMessage).toBeUndefined();
    expect(result.recap.instruction).toContain('不要重发整张收资表');
  });

  it('clear 经 recap 精确重开一格，其它已填槽不受影响', async () => {
    currentForm = filledForm();
    context.turnInput.messages = [{ role: 'user', content: '联系电话先清掉，我重新发' }];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [
        {
          labelTitle: '联系电话',
          value: null,
          quote: '联系电话先清掉',
          operation: 'clear',
        },
      ],
    });
    expect(result.nextAction).toBe('collect_fields');
    expect(currentForm?.slots[102].state).toBe('empty');
    expect(currentForm?.slots[101].value?.value).toBe('兮兮');
    expect(result.bookingChecklist.requiredFieldsToCollectNow).toEqual(['联系电话']);
  });

  it('契约外 fieldValueProposals 标题不改槽位与清单，并通过既有 collection_form_audit 落审计', async () => {
    context.turnInput.messages = [{ role: 'user', content: '我是社会人士' }];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '身份', value: '社会人士', quote: '我是社会人士' }],
    });
    expect(result.bookingChecklist.requiredFields).toEqual(['姓名', '联系电话', '年龄', '性别']);
    expect(
      Object.keys(currentForm?.slots ?? {})
        .map(Number)
        .sort(),
    ).toEqual([101, 102, 103, 104]);
    expect(observer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'collection_form_audit',
        kind: 'proposal_rejected',
        reason: 'label_title_not_found',
        channel: 'form_answer',
      }),
    );
  });

  it('接受候选人分条补充的社会身份，继续收集本岗剩余资料', async () => {
    const field = {
      labelId: 105,
      labelTitle: '社会身份',
      fieldType: 'SINGLE_OPTION',
      required: true,
      acceptedOptions: [{ optionCode: 'SOCIAL', optionLabel: '社会人士' }],
      rejectedOptions: [{ optionCode: 'STUDENT', optionLabel: '学生' }],
    };
    sponge.fetchJobCollectionContract.mockResolvedValue({
      jobId: 100,
      fields: [...CONTRACT, field],
    });
    context.turnInput.messages = [
      { role: 'assistant', content: '你是学生还是社会人士？' },
      { role: 'user', content: '嗯' },
      { role: 'user', content: '社会人士' },
    ];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '社会身份', value: '社会人士', quote: '社会人士' }],
    });
    expect(result.nextAction).toBe('collect_fields');
    expect(currentForm?.slots[105]).toMatchObject({
      state: 'filled',
      value: { value: '社会人士' },
    });
    expect(result.bookingChecklist.requiredFieldsToCollectNow).not.toContain('社会身份');
  });

  it('把拒收字段的审计归到实际发起预检的工具调用', async () => {
    const request = new RequestContextService();
    const tracer = new AgentTracerService(request, observer);
    const name = 'duliday_interview_precheck';
    context.turnInput.messages = [{ role: 'user', content: '我是社会人士' }];
    const precheck = buildInterviewPrecheckTool(sponge as never, ops as never, {
      collectionForms: collectionForms as never,
      observer: tracer,
      longTermService: longTerm as never,
    })(context);
    const tools = wrapToolsWithTiming({ [name]: precheck }, new Map(), tracer);
    await request.run({ traceId: 'turn-precheck' }, () =>
      tools[name].execute!(
        {
          mode: 'validate',
          jobId: 100,
          fieldValueProposals: [
            { labelTitle: '不存在的标签', value: '社会人士', quote: '我是社会人士' },
          ],
        },
        { toolCallId: 'verify-form', messages: [], context: {} },
      ),
    );
    expect(observer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: 'turn-precheck',
        toolCallId: 'verify-form',
        type: 'collection_form_audit',
        kind: 'proposal_rejected',
        reason: 'label_title_not_found',
      }),
    );
  });

  it('disqualified：契约 rejectedOption 生产接线到中性拒绝话术', async () => {
    const studentField = {
      labelId: 105,
      labelTitle: '是否学生',
      fieldType: 'SINGLE_OPTION' as const,
      required: true,
      acceptedOptions: [{ optionCode: 'SOCIAL', optionLabel: '社会人士' }],
      rejectedOptions: [{ optionCode: 'STUDENT', optionLabel: '学生' }],
      disclosure: 'RESTRICTED' as const,
    };
    sponge.fetchJobCollectionContract.mockResolvedValue({ jobId: 100, fields: [studentField] });
    context.turnInput.messages = [{ role: 'user', content: '我是学生' }];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '是否学生', value: '学生', quote: '我是学生' }],
    });
    expect(result.collectionVerdict).toBe('disqualified');
    expect(result.nextAction).toBe('screening_rejected');
    expect(result.rejection.forbiddenActions.join(' ')).toContain('绝不披露真实不合格原因');
  });

  it('空契约视为数据异常并接线到 escalated/handoff', async () => {
    sponge.fetchJobCollectionContract.mockResolvedValue({ jobId: 100, fields: [] });
    const result = await execute({ jobId: 100 });
    expect(result.collectionVerdict).toBe('escalated');
    expect(result.nextAction).toBe('handoff');
  });

  it('audit 459023：工期真实筛退、公开说明要求，已验证的班次与原话可供同轮查岗复用', async () => {
    const fields = [DURATION_FIELD, WEEKEND_FIELD, AVAILABILITY_FIELD];
    sponge.fetchJobCollectionContract.mockResolvedValue({ jobId: 100, fields });
    const answers = [
      {
        labelTitle: DURATION_FIELD.labelTitle,
        value: '只能做0-3个月',
        quote: '要求做到年后：只能做0-3个月',
      },
      {
        labelTitle: WEEKEND_FIELD.labelTitle,
        value: '周末两天都在接受门店排班',
        quote: '周末两天是否在岗：（周末两天都在接受门店排班',
      },
      {
        labelTitle: AVAILABILITY_FIELD.labelTitle,
        value: '07:00-16:00',
        quote: '每天可工作时间段：（07:00-16:00',
      },
    ];
    const message = [
      answers[0].quote,
      answers[1].quote,
      '居住地址：江宁区淳化街道',
      answers[2].quote,
    ].join('\n');
    context.turnInput.messages = [{ role: 'user', content: message }];
    const result = await execute({ mode: 'validate', jobId: 100, fieldValueProposals: answers });
    expect(result.nextAction).toBe('screening_rejected');
    expect(currentForm?.slots[797]).toMatchObject({
      state: 'disqualified',
      value: { value: '只能做0-3个月', optionCodes: ['50224'], sourceText: answers[0].quote },
    });
    expect(result.rejection.candidateMessage).toContain('可以做到年后、可以做6个月以上');
    expect(result.rejection.forbiddenActions.join(' ')).not.toContain('绝不披露真实不合格原因');
    expect(result.verifiedWorkAnswers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ labelId: 741, value: '07:00-16:00', quote: answers[2].quote }),
        expect.objectContaining({ labelId: 798, value: '周末两天都在接受门店排班' }),
      ]),
    );
    expect(context.ledger.jobs.collectionAnswers).toEqual(result.verifiedWorkAnswers);
    expect(context.ledger.jobs.scheduleConstraint).toBeUndefined();
    expect(observer.emit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'slot_disqualified', labelId: 797 }),
    );

    // 下一轮只查询持久表单，候选人不用再次提供答案或粘贴原话。
    context = createToolContext({
      session: context.session,
      turnInput: { messages: [{ role: 'user', content: '帮我看看其他岗位' }] },
    });
    expect(context.ledger.jobs.collectionAnswers).toEqual([]);
    const nextTurn = await execute({ mode: 'query', jobId: 100 });
    expect(nextTurn.verifiedWorkAnswers).toEqual(result.verifiedWorkAnswers);
    expect(context.ledger.jobs.collectionAnswers).toEqual(result.verifiedWorkAnswers);
    expect(nextTurn.bookingChecklist.knownFieldMap).toMatchObject({
      每天可工作时间段: '07:00-16:00',
    });
    expect(nextTurn.bookingChecklist.missingFields ?? []).not.toContain('每天可工作时间段');
    expect(context.ledger.jobs.scheduleConstraint).toBeUndefined();
  });

  it('submitted：已有 workOrderId 时停止重复办理', async () => {
    currentForm = markSubmitted(filledForm(), 9001);
    const result = await execute({ jobId: 100 });
    expect(result.collectionVerdict).toBe('submitted');
    expect(result.nextAction).toBe('already_submitted');
  });

  it('误投 fieldValueProposals 的「面试时间」条目转运为 requestedDate 参加可约性校验', async () => {
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
    context.turnInput.messages = [{ role: 'user', content: '我明天有空' }];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '面试时间', value: '明天', quote: '我明天有空' }],
    });
    expect(result.success).toBe(true);
    expect(result.interview.requestedDate).toEqual(
      expect.objectContaining({ value: getTomorrowDate(), status: 'available' }),
    );
    // 转运成功的条目不算定位失败，也不再进收资核落定位失败审计。
    expect(result.unmatchedAnswers).toBeUndefined();
    expect(observer.emit).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'proposal_rejected', reason: 'label_title_not_found' }),
    );
  });

  it('「面试时间」值解析失败不升级为日期报错，走 unmatchedAnswers 反馈', async () => {
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
    context.turnInput.messages = [{ role: 'user', content: '过几天再说吧' }];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [{ labelTitle: '面试时间', value: '过几天', quote: '过几天再说吧' }],
    });
    expect(result.success).toBe(true);
    expect(result.errorType).toBeUndefined();
    expect(result.interview.requestedDate).toBeUndefined();
    expect(result.unmatchedAnswers).toEqual([
      { labelTitle: '面试时间', hint: expect.stringContaining('requestedDate') },
    ]);
  });

  it('显式 requestedDate 参数优先，误投条目只走 unmatchedAnswers', async () => {
    sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_WINDOWS] });
    context.turnInput.messages = [{ role: 'user', content: '明天或者后天都行' }];
    const result = await execute({
      jobId: 100,
      requestedDate: '明天',
      fieldValueProposals: [{ labelTitle: '面试日期', value: '后天', quote: '后天都行' }],
    });
    expect(result.success).toBe(true);
    expect(result.interview.requestedDate.value).toBe(getTomorrowDate());
    expect(result.unmatchedAnswers).toEqual([
      { labelTitle: '面试日期', hint: expect.stringContaining('requestedDate 参数为准') },
    ]);
  });

  it('unmatchedAnswers 覆盖定位失败与主干撞车弃权，契约内标题正常入槽不受影响', async () => {
    const trunkCollisionContract = [
      ...CONTRACT,
      {
        labelId: 105,
        labelTitle: '体重（kg）',
        fieldType: 'TEXT' as const,
        required: true,
        acceptedOptions: [],
        rejectedOptions: [],
      },
      {
        labelId: 106,
        labelTitle: '体重（斤）',
        fieldType: 'TEXT' as const,
        required: true,
        acceptedOptions: [],
        rejectedOptions: [],
      },
    ];
    sponge.fetchJobCollectionContract.mockResolvedValue({
      jobId: 100,
      fields: trunkCollisionContract,
    });
    context.turnInput.messages = [{ role: 'user', content: '我叫兮兮，有健康证' }];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [
        { labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' },
        { labelTitle: '健康证', value: '有', quote: '有健康证' },
        { labelTitle: '体重', value: '60', quote: '体重60' },
      ],
    });
    expect(result.unmatchedAnswers).toEqual([
      { labelTitle: '健康证', hint: expect.stringContaining('不在本岗契约') },
      { labelTitle: '体重', hint: expect.stringContaining('命中多个字段') },
    ]);
    expect(currentForm?.slots[101].value?.value).toBe('兮兮');
  });

  it('动态标签全部命中契约时不产生 unmatchedAnswers，路径与改造前一致', async () => {
    context.turnInput.messages = [{ role: 'user', content: '我叫兮兮，电话18271421690' }];
    const result = await execute({
      jobId: 100,
      fieldValueProposals: [
        { labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' },
        { labelTitle: '联系电话', value: '18271421690', quote: '电话18271421690' },
      ],
    });
    expect(result.unmatchedAnswers).toBeUndefined();
    expect(currentForm?.slots[101].value?.value).toBe('兮兮');
    expect(currentForm?.slots[102].value?.value).toBe('18271421690');
  });

  it('岗位自由文本年龄要求不再作为第二判据源', async () => {
    currentForm = filledForm();
    context.turnInput.messages = recapDialogue('确认');
    const result = await execute(recapConfirmationInput());
    expect(JOB.hiringRequirement.basicPersonalRequirements.maxAge).toBe(20);
    expect(currentForm?.slots[103].value?.value).toBe('25');
    expect(result.nextAction).toBe('ready_to_book');
  });

  describe('同日多窗口岗位的窗口内时刻映射（badcase chat 6a9679e2ce406a6aee6ef96b）', () => {
    const tomorrow = getTomorrowDate();

    // 全部候选人自答（无外部预填）：不触发 recap，聚焦时间闸门。
    function authorizedForm(): BookingCollectionForm {
      const form = filledForm();
      for (const slot of Object.values(form.slots)) {
        if (slot.value) slot.value = { ...slot.value, producer: 'candidate_quote' };
      }
      return form;
    }

    beforeEach(() => {
      sponge.fetchJobs.mockResolvedValue({ jobs: [JOB_WITH_TWO_WINDOWS] });
    });

    it('requestedDate 带窗口内时刻时映射到所在窗口，放行 ready_to_book', async () => {
      currentForm = authorizedForm();
      context.turnInput.messages = [{ role: 'user', content: '明天下午三点也可以' }];
      const result = await execute({ jobId: 100, requestedDate: `${tomorrow} 15:00:00` });
      expect(result.nextAction).toBe('ready_to_book');
      expect(currentForm?.scheduleDraft).toEqual(
        expect.objectContaining({
          requestedDate: tomorrow,
          selectedInterviewTime: `${tomorrow} 13:00:00`,
        }),
      );
      expect(context.ledger.jobs.collectionReadyJobId).toBe(100);
    });

    it('不带秒的窗口内时刻同样命中', async () => {
      currentForm = authorizedForm();
      context.turnInput.messages = [{ role: 'user', content: '明天上午十点半' }];
      const result = await execute({ jobId: 100, requestedDate: `${tomorrow} 10:30` });
      expect(result.nextAction).toBe('ready_to_book');
      expect(currentForm?.scheduleDraft?.selectedInterviewTime).toBe(`${tomorrow} 10:00:00`);
    });

    it.each([
      ['10:00', true],
      ['10:01', false],
      ['10:00:59', false],
    ] as const)('固定时刻请求 %s 与实时槽位逐分核对', async (time, matches) => {
      const fixedJob = {
        ...JOB_WITH_TWO_WINDOWS,
        interviewProcess: {
          firstInterview: {
            ...JOB_WITH_TWO_WINDOWS.interviewProcess.firstInterview,
            periodicInterviewTimes:
              JOB_WITH_TWO_WINDOWS.interviewProcess.firstInterview.periodicInterviewTimes.map(
                (day) => ({
                  ...day,
                  interviewTimes: [
                    { interviewStartTime: '10:00', interviewEndTime: '10:00' },
                    { interviewStartTime: '14:00', interviewEndTime: '14:00' },
                  ],
                }),
              ),
          },
        },
      };
      sponge.fetchJobs.mockResolvedValue({ jobs: [fixedJob] });
      currentForm = authorizedForm();
      context.turnInput.messages = [{ role: 'user', content: '我选明天' + time }];
      await execute({ jobId: 100, requestedDate: tomorrow + ' ' + time });
      expect(currentForm?.scheduleDraft?.selectedInterviewTime).toBe(
        matches ? tomorrow + ' 10:00:00' : undefined,
      );
    });

    it('已选时段跨资料核对轮保留，候选人确认资料后直接可预约', async () => {
      currentForm = filledForm();
      currentForm.lastRecap = undefined;
      context.turnInput.messages = [{ role: 'user', content: '选明天14:00' }];
      const first = await execute({ jobId: 100, requestedDate: `${tomorrow} 14:00` });
      expect(first.nextAction).toBe('confirm_collection');
      expect(currentForm?.scheduleDraft?.selectedInterviewTime).toBe(`${tomorrow} 13:00:00`);
      context.turnInput.messages = recapDialogue('确认');
      const confirmed = await execute(recapConfirmationInput());
      expect(confirmed.nextAction).toBe('ready_to_book');
      expect(currentForm?.scheduleDraft?.selectedInterviewTime).toBe(`${tomorrow} 13:00:00`);
      expect(context.ledger.jobs.collectionReadyJobId).toBe(100);
    });

    it('窗口外时刻不映射，维持 select_interview_time', async () => {
      currentForm = authorizedForm();
      context.turnInput.messages = [{ role: 'user', content: '明天中午12点行吗' }];
      const result = await execute({ jobId: 100, requestedDate: `${tomorrow} 12:00:00` });
      expect(result.nextAction).toBe('select_interview_time');
      expect(currentForm?.scheduleDraft?.selectedInterviewTime).toBeUndefined();
    });

    it('只给日期时多窗口不自动落时间（既有行为不回归）', async () => {
      currentForm = authorizedForm();
      context.turnInput.messages = [{ role: 'user', content: '明天可以' }];
      const result = await execute({ jobId: 100, requestedDate: tomorrow });
      expect(result.nextAction).toBe('select_interview_time');
      expect(currentForm?.scheduleDraft?.selectedInterviewTime).toBeUndefined();
    });
  });
  /**
   * 生产 batch …_1789111221226（2026-09-11）：同一候选人同时跟两个托管账号聊，另一账号 47 秒前
   * 已建单（工单 464336），本账号 precheck 仍给 ready_to_book，booking 才被候选人级查重打回。
   * precheck 必须先于 booking 亮出在途工单，让模型如实说"已约上"。
   */
  describe('候选人级在途工单查重（与 booking already_booked 同一判据）', () => {
    const recentBooking = (extra: Record<string, unknown> = {}) => ({
      work_order_id: 464336,
      job_id: 100,
      linked_at: new Date(Date.now() - 47_000).toISOString(),
      ...extra,
    });

    function readyToBookSetup() {
      currentForm = filledForm();
      context.turnInput.messages = recapDialogue('没问题');
      return recapConfirmationInput();
    }

    it.each([
      { pointerId: 464336, action: 'ready_to_book' },
      { pointerId: 464337, action: 'already_booked' },
    ])('同岗位指针 $pointerId 仅在快照未判该工单为他人时命中', async ({ pointerId, action }) => {
      context.archive.bookingWorkOrders = [
        { workOrderId: 464336, jobId: 100, source: 'out_of_band', ownedByCandidate: false },
      ];
      longTerm.getActiveBookings.mockResolvedValue([recentBooking({ work_order_id: pointerId })]);

      const result = await execute(readyToBookSetup());
      expect(result.nextAction).toBe(action);
      expect(result.duplicateBookingGuard?.workOrderId).toBe(
        action === 'already_booked' ? pointerId : undefined,
      );
    });

    it('资料已授权但候选人名下 30 分钟内已有同岗位工单 → already_booked，不发 ready_to_book 凭据', async () => {
      longTerm.getActiveBookings.mockResolvedValue([
        recentBooking({ interview_time: '2026-09-14 13:30:00' }),
      ]);

      const result = await execute(readyToBookSetup());

      expect(longTerm.getActiveBookings).toHaveBeenCalledWith('corp-1', 'user-1');
      expect(result.collectionVerdict).toBe('ready');
      expect(result.nextAction).toBe('already_booked');
      expect(result.duplicateBookingGuard).toEqual({
        workOrderId: 464336,
        matchedBy: 'job',
        crossAccount: false,
        interviewTime: '2026-09-14 13:30:00',
        interviewTimeHuman: '9月14日（周一）13:30',
        note: expect.stringContaining('严禁再次 booking'),
      });
      expect(context.ledger.jobs.collectionReadyJobId).toBeUndefined();
      expect(ops.recordEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ eventName: 'precheck.passed' }),
      );
      expect(result._replyInstruction).toContain('工单 464336');
      expect(result._replyInstruction).toContain('9月14日（周一）13:30');
      expect(result._replyInstruction).toContain('已经约上');
      expect(result._replyInstruction).toContain('禁止调用 duliday_interview_booking');
      expect(result._replyInstruction).toContain(
        '禁止把已有预约描述为系统故障、提交失败或尚待再次提交',
      );
      expect(result._replyInstruction).toContain('workOrderId=464336');
    });

    it('duplicateBookingGuard 与出站守卫读取的字段成对（契约配对）', async () => {
      longTerm.getActiveBookings.mockResolvedValue([
        recentBooking({ interview_time: '2026-09-14 13:30:00' }),
      ]);
      const result = await execute(readyToBookSetup());
      const precheckCall = [
        { toolName: 'duliday_interview_precheck', args: {}, status: 'ok', result },
      ] as never[];

      // 形态 F：未改约却确认了另一个钟点 → 守卫按 interviewTime 对账
      const changed = detectBookingReceiptMismatch('你说的15:30这个时间没问题', precheckCall);
      expect(changed?.ruleId).toBe('interview_time_change_unconfirmed');
      expect(changed?.label).toContain('464336');
      // 复述工单既有钟点是如实陈述
      expect(
        detectBookingReceiptMismatch(
          '你后台已经登记好了，预约是周一13:30，这个时间没问题',
          precheckCall,
        ),
      ).toBeNull();
      // 完成时态是对既有工单的合法复述
      expect(
        detectBookingDoneClaimWithoutSubmission('之前已经帮你约好了，周一直接到店', precheckCall),
      ).toBeNull();
      // 对照：没有在途工单的 precheck 不豁免
      expect(
        detectBookingDoneClaimWithoutSubmission('之前已经帮你约好了，周一直接到店', [
          { toolName: 'duliday_interview_precheck', args: {}, status: 'ok', result: {} },
        ] as never[])?.ruleId,
      ).toBe('booking_done_claim_without_submission');
    });

    it('本轮预约快照里同品牌在途工单 → already_booked（matchedBy=brand），不查跨账号', async () => {
      context.archive.bookingWorkOrders = [
        {
          workOrderId: 777001,
          jobId: 900,
          source: 'out_of_band',
          signupSource: 'SUPPLIER',
          ownedByCandidate: true,
          brandName: JOB.basicInfo.brandName,
          interviewTime: '2026-09-14 13:30',
        },
      ];

      const result = await execute(readyToBookSetup());

      expect(result.nextAction).toBe('already_booked');
      expect(result.duplicateBookingGuard).toMatchObject({
        workOrderId: 777001,
        matchedBy: 'brand',
        crossAccount: false,
      });
      expect(result._replyInstruction).toContain('该品牌');
      expect(sponge.fetchSignupWorkOrders).not.toHaveBeenCalled();
    });

    it('快照与指针都没有时再查一次 onlyCurrentAccount=false：别的账号同岗位在途 → 如实告知并转 duplicate_signup', async () => {
      context.session.botImId = 'bot-A';
      sponge.fetchSignupWorkOrders.mockResolvedValue({
        workOrders: [
          {
            workOrderId: 888001,
            jobId: 100,
            brandName: JOB.basicInfo.brandName,
            currentStatus: '约面待确认',
            signUpTime: new Date().toISOString().replace('T', ' ').slice(0, 19),
            signupSource: 'AI',
          },
        ],
      });

      const result = await execute(readyToBookSetup());

      expect(sponge.fetchSignupWorkOrders).toHaveBeenCalledWith(
        expect.objectContaining({ onlyCurrentAccount: false }),
        expect.objectContaining({ botImId: 'bot-A' }),
        { timeoutMs: 3000, allowDefaultToken: false },
      );
      expect(result.nextAction).toBe('handoff');
      expect(result.duplicateBookingGuard).toMatchObject({ matchedBy: 'job', crossAccount: true });
      expect(result.duplicateBookingGuard).not.toHaveProperty('workOrderId');
      expect(result.duplicateBookingGuard).not.toHaveProperty('interviewTime');
      expect(result._replyInstruction).toContain('核实归属');
      const calls = [{ toolName: 'duliday_interview_precheck', args: {}, status: 'ok', result }] as never[];
      expect(buildPreHandoffReceipt(calls)?.text).toContain('核实报名归属');
      expect(detectBookingDoneClaimWithoutSubmission('之前已经帮你约好了，周一直接到店', calls, { activeBookings: [] })?.ruleId).toBe('booking_done_claim_no_work_order');
      expect(context.ledger.jobs.confirmedBookingJobIds).toEqual([]);
      expect(context.ledger.jobs.resolvedWorkOrderId).toBeUndefined();
      expect(result._replyInstruction).toContain('reasonCode="duplicate_signup"');
    });

    it('跨账号查重查询失败按无命中放行（海绵提交侧仍会兜底拒绝）', async () => {
      context.session.botImId = 'bot-A';
      sponge.fetchSignupWorkOrders.mockRejectedValue(new Error('timeout'));

      const result = await execute(readyToBookSetup());

      expect(result.nextAction).not.toBe('already_booked');
      expect(result.duplicateBookingGuard).toBeUndefined();
    });

    it('存量行没记面试时间：回执不带 interviewTime，指令要求不要编造时间', async () => {
      longTerm.getActiveBookings.mockResolvedValue([recentBooking({ work_order_id: 400001 })]);

      const result = await execute(readyToBookSetup());

      expect(result.nextAction).toBe('already_booked');
      expect(result.duplicateBookingGuard).toEqual({
        workOrderId: 400001,
        matchedBy: 'job',
        crossAccount: false,
        note: expect.any(String),
      });
      expect(result._replyInstruction).toContain('不要编造时间');
      expect(result._replyInstruction).not.toContain('面试时间 ');
    });

    it.each([
      [
        '超出 30 分钟窗口',
        recentBooking({ linked_at: new Date(Date.now() - 31 * 60_000).toISOString() }),
      ],
      ['不同岗位', recentBooking({ job_id: 101 })],
    ])('%s 的在途工单不触发查重，照常 ready_to_book', async (_label, entry) => {
      longTerm.getActiveBookings.mockResolvedValue([entry]);

      const result = await execute(readyToBookSetup());

      expect(result.nextAction).toBe('ready_to_book');
      expect(result.duplicateBookingGuard).toBeUndefined();
      expect(context.ledger.jobs.collectionReadyJobId).toBe(100);
    });

    it('收资中的表单同样被在途工单截住：不再向候选人收资', async () => {
      longTerm.getActiveBookings.mockResolvedValue([recentBooking()]);

      const result = await execute({ mode: 'query', jobId: 100 });

      expect(result.collectionVerdict).toBe('collecting');
      expect(result.nextAction).toBe('already_booked');
      expect(result._replyInstruction).toContain('也不要再收资');
    });

    it('本表单自身已提交仍优先 already_submitted', async () => {
      longTerm.getActiveBookings.mockResolvedValue([recentBooking()]);
      currentForm = markSubmitted(filledForm(), 9001);

      const result = await execute({ jobId: 100 });

      expect(result.nextAction).toBe('already_submitted');
      expect(result._replyInstruction).toContain('工单 9001');
    });

    it('追加候选人（代报）表单不查候选人级在途工单——与 booking 同口径豁免', async () => {
      longTerm.getActiveBookings.mockResolvedValue([recentBooking()]);
      const input = readyToBookSetup();
      currentForm = { ...currentForm!, candidateScope: 'additional', candidateRef: '18271421690' };

      const result = await execute(input);

      expect(longTerm.getActiveBookings).not.toHaveBeenCalled();
      expect(result.candidateScope).toBe('additional');
      expect(result.nextAction).toBe('ready_to_book');
      expect(result.duplicateBookingGuard).toBeUndefined();
    });

    it('未注入 LongTermService 时跳过查重', async () => {
      longTerm.getActiveBookings.mockResolvedValue([recentBooking()]);
      const input = readyToBookSetup();
      const built = buildInterviewPrecheckTool(sponge as never, ops as never, {
        collectionForms: collectionForms as never,
        observer,
      })(context);

      const result = (await built.execute!(input as never, {
        toolCallId: 'precheck-test',
        context: {},
        messages: [],
        abortSignal: undefined as never,
      })) as Record<string, unknown>;

      expect(longTerm.getActiveBookings).not.toHaveBeenCalled();
      expect(result.nextAction).toBe('ready_to_book');
    });
  });
});

describe('窗口制岗位可约时刻口径（badcase 8x91d33j / kx7173ak）', () => {
  it('可约窗口 slot 带 interviewTimeFlexible 与窗口内任意时刻提示', () => {
    const slots = buildBookableSlots({
      windows: [{ weekday: '每周一', startTime: '13:30', endTime: '16:30' } as never],
      horizonDays: 7,
      now: new Date('2026-11-16T09:00:00+08:00'),
    });
    const bookable = slots.find((s) => s.bookingAllowed);
    expect(bookable?.interviewTimeFlexible).toBe(true);
    expect(bookable?.interviewTimeHint).toContain('窗口内任意时刻都可预约');
    expect(bookable?.interviewTimeHint).toContain('不要改写成窗口起点');
    // 默认提交时刻仍是窗口起点（候选人没说时刻时用）
    expect(bookable?.interviewTime).toContain('13:30:00');
  });

  it('只标日期的窗口不给灵活提示（bookingAllowed=false）', () => {
    const slots = buildBookableSlots({
      windows: [{ weekday: '每周二' } as never],
      horizonDays: 7,
      now: new Date('2026-11-16T09:00:00+08:00'),
    });
    expect(slots).toHaveLength(1);
    expect(slots.every((s) => s.interviewTimeFlexible === undefined)).toBe(true);
  });
});
