import {
  reconcileScheduleDraft,
  type LiveBookableInterviewSlot,
} from '@resolution/collection/form-writes';
import { createForm, type ContractFieldDef } from '@resolution/collection/form.types';

const FIELD: ContractFieldDef = {
  labelId: 1,
  labelTitle: '姓名',
  fieldType: 'TEXT',
  required: true,
  acceptedOptions: [],
  rejectedOptions: [],
};
const SLOT_A = '2026-09-01 10:00-11:00';
const SLOT_B = '2026-09-01 14:00-15:00';
const SLOT_C = '2026-09-02 10:00-11:00';

const liveSlots = [
  { date: '2026-09-01', interviewTime: SLOT_A, bookingAllowed: true },
  { date: '2026-09-01', interviewTime: SLOT_B, bookingAllowed: true },
  { date: '2026-09-02', interviewTime: SLOT_C, bookingAllowed: true },
];

describe('reconcileScheduleDraft', () => {
  it.each([
    ['明天下午', undefined],
    ['好的，明天下午有空', undefined],
    ['明天上午', SLOT_C],
  ])('唯一上午的场次核对候选人声明 %s', (sourceText, expected) => {
    const input = {
      waitNotice: false,
      liveSlots,
      candidateTexts: [sourceText!],
      requestedDate: '2026-09-02',
      sourceText,
    };
    expect(
      reconcileScheduleDraft(createForm({ jobId: 100, contract: [FIELD] }), input).scheduleDraft
        ?.selectedInterviewTime,
    ).toBe(expected);
  });
  it('重提同一日期并改半天时清除旧上午预约，等可用下午场次', () => {
    const form = createForm({ jobId: 100, contract: [FIELD] });
    form.scheduleDraft = {
      requestedDate: '2026-09-02',
      selectedInterviewTime: SLOT_C,
      sourceText: '明天上午',
    };
    const sourceText = '改下午';
    const draft = reconcileScheduleDraft(form, {
      waitNotice: false,
      liveSlots,
      requestedDate: '2026-09-02',
      sourceText,
      candidateTexts: [sourceText],
    }).scheduleDraft;
    expect(draft).toEqual({ requestedDate: '2026-09-02', sourceText });
  });

  it('同一在途窗口跨分钟时刷新默认时刻，保留候选人选窗的真实出处', () => {
    const form = createForm({ jobId: 100, contract: [FIELD] });
    form.scheduleDraft = {
      requestedDate: '2026-09-02',
      selectedInterviewTime: '2026-09-02 13:00:00',
      sourceText: '两号可以',
    };
    const liveSlots = [
      {
        date: '2026-09-02',
        startTime: '10:00',
        endTime: '17:00',
        interviewTime: '2026-09-02 13:01:00',
        interviewTimeFlexible: true,
        bookingAllowed: true,
      },
    ];
    expect(
      reconcileScheduleDraft(form, { waitNotice: false, liveSlots, candidateTexts: [] })
        .scheduleDraft,
    ).toEqual({ ...form.scheduleDraft, selectedInterviewTime: '2026-09-02 13:01:00' });
  });

  it('只从可回查的候选人原话建立草稿，精确 slot 必须实时可约', () => {
    const form = reconcileScheduleDraft(createForm({ jobId: 100, contract: [FIELD] }), {
      waitNotice: false,
      liveSlots,
      candidateTexts: ['我选9月1日上午10点'],
      requestedDate: '2026-09-01',
      selectedInterviewTime: SLOT_A,
      sourceText: '我选9月1日上午10点',
    });
    expect(form.scheduleDraft).toEqual({
      requestedDate: '2026-09-01',
      selectedInterviewTime: SLOT_A,
      sourceText: '我选9月1日上午10点',
    });
  });

  it('日期只命中一个时段时自动选中，同日多时段只保留日期', () => {
    const unique = reconcileScheduleDraft(createForm({ jobId: 100, contract: [FIELD] }), {
      waitNotice: false,
      liveSlots,
      candidateTexts: ['9月2日可以'],
      requestedDate: '2026-09-02',
      sourceText: '9月2日可以',
    });
    expect(unique.scheduleDraft?.selectedInterviewTime).toBe(SLOT_C);

    const ambiguous = reconcileScheduleDraft(createForm({ jobId: 100, contract: [FIELD] }), {
      waitNotice: false,
      liveSlots,
      candidateTexts: ['9月1日可以'],
      requestedDate: '2026-09-01',
      sourceText: '9月1日可以',
    });
    expect(ambiguous.scheduleDraft).toEqual({
      requestedDate: '2026-09-01',
      sourceText: '9月1日可以',
    });
  });

  it('模糊或伪造出处不写入，不会因资料仍缺失而丢掉已有有效选择', () => {
    const initial = reconcileScheduleDraft(createForm({ jobId: 100, contract: [FIELD] }), {
      waitNotice: false,
      liveSlots,
      candidateTexts: ['9月2日可以'],
      requestedDate: '2026-09-02',
      sourceText: '9月2日可以',
    });
    const persisted = reconcileScheduleDraft(initial, {
      waitNotice: false,
      liveSlots,
      candidateTexts: ['我叫兮兮'],
      requestedDate: '2026-09-01',
      sourceText: '模型自己编的时间',
    });
    expect(persisted.scheduleDraft).toEqual(initial.scheduleDraft);
  });

  it('重复给同一天承接已选 slot 和出处，改了日期重新选时', () => {
    const form = createForm({ jobId: 100, contract: [FIELD] });
    form.scheduleDraft = {
      requestedDate: '2026-09-01',
      selectedInterviewTime: SLOT_B,
      sourceText: '一号下午两点',
    };
    const input = {
      waitNotice: false,
      liveSlots,
      candidateTexts: ['日期确认'],
      sourceText: '日期确认',
    };
    expect(
      reconcileScheduleDraft(form, { ...input, requestedDate: '2026-09-01' }).scheduleDraft,
    ).toEqual(form.scheduleDraft);
    expect(
      reconcileScheduleDraft(form, { ...input, requestedDate: '2026-09-02' }).scheduleDraft
        ?.selectedInterviewTime,
    ).toBe(SLOT_C);
  });

  it('已选 slot 失效时只清 selectedInterviewTime，保留日期与已收资料', () => {
    const form = createForm({ jobId: 100, contract: [FIELD] });
    form.slots[1] = {
      labelId: 1,
      state: 'filled',
      askCount: 0,
      value: { value: '兮兮', sourceText: '我叫兮兮', producer: 'candidate_quote' },
    };
    form.scheduleDraft = {
      requestedDate: '2026-09-01',
      selectedInterviewTime: SLOT_A,
      sourceText: '我9月1日10点可以',
    };
    const refreshed = reconcileScheduleDraft(form, {
      waitNotice: false,
      liveSlots: liveSlots.filter((slot) => slot.interviewTime !== SLOT_A),
      candidateTexts: [],
    });
    expect(refreshed.scheduleDraft).toEqual({
      requestedDate: '2026-09-01',
      sourceText: '我9月1日10点可以',
    });
    expect(refreshed.slots[1].value?.value).toBe('兮兮');
  });

  it('wait_notice 清除草稿；新 jobId 创建的表单不继承旧岗位时间', () => {
    const oldForm = createForm({ jobId: 100, contract: [FIELD] });
    oldForm.scheduleDraft = {
      requestedDate: '2026-09-01',
      selectedInterviewTime: SLOT_A,
      sourceText: '我9月1日10点可以',
    };
    expect(
      reconcileScheduleDraft(oldForm, {
        waitNotice: true,
        liveSlots,
        candidateTexts: [],
      }).scheduleDraft,
    ).toBeUndefined();
    expect(createForm({ jobId: 200, contract: [FIELD] }).scheduleDraft).toBeUndefined();
  });

  it('灵活长窗口仅在有明确窗口内钟点时放行下午锚点，只说半天或无效钟点不落上午默认时刻', () => {
    const flexibleSlots = [
      {
        date: '2026-09-01',
        interviewTime: '2026-09-01 10:00:00',
        startTime: '10:00',
        endTime: '18:00',
        interviewTimeFlexible: true,
        bookingAllowed: true,
      },
    ];
    expect(
      reconcileScheduleDraft(createForm({ jobId: 100, contract: [FIELD] }), {
        waitNotice: false,
        liveSlots: flexibleSlots,
        candidateTexts: ['明天下午2点'],
        requestedDate: '2026-09-01',
        requestedPeriod: 'afternoon',
        selectedInterviewTime: '2026-09-01 10:00:00',
        hasExplicitClockRequest: true,
        sourceText: '明天下午2点',
      }).scheduleDraft,
    ).toEqual({
      requestedDate: '2026-09-01',
      requestedPeriod: 'afternoon',
      selectedInterviewTime: '2026-09-01 10:00:00',
      sourceText: '明天下午2点',
    });
    expect(
      reconcileScheduleDraft(createForm({ jobId: 100, contract: [FIELD] }), {
        waitNotice: false,
        liveSlots: flexibleSlots,
        candidateTexts: ['明天下午可以'],
        requestedDate: '2026-09-01',
        requestedPeriod: 'afternoon',
        sourceText: '明天下午可以',
      }).scheduleDraft,
    ).toEqual({
      requestedDate: '2026-09-01',
      requestedPeriod: 'afternoon',
      sourceText: '明天下午可以',
    });
    expect(
      reconcileScheduleDraft(createForm({ jobId: 100, contract: [FIELD] }), {
        waitNotice: false,
        liveSlots: flexibleSlots,
        candidateTexts: ['明天上午9点'],
        requestedDate: '2026-09-01',
        hasExplicitClockRequest: true,
        sourceText: '明天上午9点',
      }).scheduleDraft,
    ).toEqual({ requestedDate: '2026-09-01', sourceText: '明天上午9点' });

    const fixedForm = createForm({ jobId: 100, contract: [FIELD] });
    fixedForm.scheduleDraft = {
      requestedDate: '2026-09-01',
      selectedInterviewTime: SLOT_A,
      sourceText: '选9月1日10点',
    };
    expect(
      reconcileScheduleDraft(fixedForm, {
        waitNotice: false,
        liveSlots,
        candidateTexts: ['改到14:01'],
        requestedDate: '2026-09-01',
        hasExplicitClockRequest: true,
        sourceText: '改到14:01',
      }).scheduleDraft?.selectedInterviewTime,
    ).toBeUndefined();
  });

  it.each([
    ['10:00', '18:00', '2026-09-01 10:30'],
    ['09:00', '11:30', undefined],
  ])('已选下午，窗口 %s-%s 推进后复核整个时段', (startTime, endTime, expected) => {
    const form = createForm({ jobId: 100, contract: [FIELD] });
    form.scheduleDraft = {
      requestedDate: '2026-09-01',
      requestedPeriod: 'afternoon',
      selectedInterviewTime: '2026-09-01 10:00',
      sourceText: '明天下午',
    };
    const next = reconcileScheduleDraft(form, {
      waitNotice: false,
      candidateTexts: ['我叫张三'],
      liveSlots: [
        {
          date: '2026-09-01',
          interviewTime: '2026-09-01 10:30',
          bookingAllowed: true,
          interviewTimeFlexible: true,
          startTime,
          endTime,
        },
      ],
    });
    expect(next.scheduleDraft).toEqual({
      requestedDate: '2026-09-01',
      requestedPeriod: 'afternoon',
      sourceText: '明天下午',
      ...(expected ? { selectedInterviewTime: expected } : {}),
    });
  });

  it('进行中窗口跨中午推进后与已保存 requestedPeriod 冲突时，清除 selectedInterviewTime 要求重新选时', () => {
    const crossedNoonSlots: LiveBookableInterviewSlot[] = [
      {
        date: '2026-09-01',
        interviewTime: '2026-09-01 12:01',
        bookingAllowed: true,
        interviewTimeFlexible: true,
        startTime: '10:00',
        endTime: '18:00',
      },
    ];
    const form = createForm({ jobId: 100, contract: [FIELD] });
    form.scheduleDraft = {
      requestedDate: '2026-09-01',
      requestedPeriod: 'morning',
      selectedInterviewTime: '2026-09-01 11:59',
      sourceText: '今天上午',
    };
    const refreshed = reconcileScheduleDraft(form, {
      waitNotice: false,
      liveSlots: crossedNoonSlots,
      candidateTexts: ['我叫张三'],
    });
    expect(refreshed.scheduleDraft).toEqual({
      requestedDate: '2026-09-01',
      requestedPeriod: 'morning',
      sourceText: '今天上午',
    });

    const stillMorningSlots: LiveBookableInterviewSlot[] = [
      {
        date: '2026-09-01',
        interviewTime: '2026-09-01 11:15',
        bookingAllowed: true,
        interviewTimeFlexible: true,
        startTime: '10:00',
        endTime: '18:00',
      },
    ];
    form.scheduleDraft = {
      requestedDate: '2026-09-01',
      requestedPeriod: 'morning',
      selectedInterviewTime: '2026-09-01 10:30',
      sourceText: '今天上午',
    };
    const advanced = reconcileScheduleDraft(form, {
      waitNotice: false,
      liveSlots: stillMorningSlots,
      candidateTexts: ['我叫张三'],
    });
    expect(advanced.scheduleDraft?.selectedInterviewTime).toBe('2026-09-01 11:15');
  });

  it('同日明确钟点改约（如改成明天15:00）覆盖旧半天偏好，不再沿用旧 morning 导致合法新选时被清空', () => {
    const form = createForm({ jobId: 100, contract: [FIELD] });
    form.scheduleDraft = {
      requestedDate: '2026-09-01',
      requestedPeriod: 'morning',
      selectedInterviewTime: SLOT_A,
      sourceText: '9月1日上午',
    };
    const updated = reconcileScheduleDraft(form, {
      waitNotice: false,
      liveSlots,
      candidateTexts: ['改成明天15:00'],
      requestedDate: '2026-09-01',
      selectedInterviewTime: SLOT_B,
      hasExplicitClockRequest: true,
      sourceText: '改成明天15:00',
    });
    expect(updated.scheduleDraft).toEqual({
      requestedDate: '2026-09-01',
      selectedInterviewTime: SLOT_B,
      sourceText: '改成明天15:00',
    });
  });
});
