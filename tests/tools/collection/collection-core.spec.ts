import {
  askedLabelIdsBeforeLatestUser,
  deriveCollectionAction,
  hasRestrictedAnswerThisTurn,
  runCollectionCore,
} from '@tools/collection/collection-core';
import { createForm, type ContractFieldDef } from '@resolution/collection';
import { selectArchiveFacts } from '@tools/collection/proposal-intake';

const NAME: ContractFieldDef = {
  labelId: 769,
  labelTitle: '姓名',
  fieldType: 'TEXT',
  required: true,
  acceptedOptions: [],
  rejectedOptions: [],
  systemField: 'name',
};
const AGE: ContractFieldDef = {
  labelId: 687,
  labelTitle: '年龄',
  fieldType: 'TEXT',
  required: true,
  acceptedOptions: [],
  rejectedOptions: [],
  systemField: 'age',
  valueSpec: { kind: 'number', min: 20, max: 50, unit: '岁', genderRanges: [] },
};
const HEALTH: ContractFieldDef = {
  labelId: 13,
  labelTitle: '有无本地健康证',
  fieldType: 'SINGLE_OPTION',
  required: true,
  acceptedOptions: [
    { optionCode: '1', optionLabel: '有本地有效健康证' },
    { optionCode: '2', optionLabel: '无本地有效健康证，接受办理' },
  ],
  rejectedOptions: [{ optionCode: '3', optionLabel: '无本地有效健康证，不接受办理' }],
};
const HOMETOWN: ContractFieldDef = {
  labelId: 3,
  labelTitle: '籍贯',
  fieldType: 'SINGLE_OPTION',
  required: true,
  disclosure: 'RESTRICTED',
  acceptedOptions: [{ optionCode: '310000', optionLabel: '上海市' }],
  rejectedOptions: [{ optionCode: '120000', optionLabel: '天津市' }],
};
const PROFESSIONAL: ContractFieldDef = {
  labelId: 213,
  labelTitle: '专业',
  fieldType: 'TEXT',
  required: true,
  acceptedOptions: [],
  rejectedOptions: [],
};

const CONTRACT = [NAME, AGE, HEALTH];

function run(text: string, overrides: Partial<Parameters<typeof runCollectionCore>[0]> = {}) {
  return runCollectionCore({
    form: createForm({ jobId: 528962, contract: CONTRACT }),
    contract: CONTRACT,
    candidateTexts: [text],
    messages: [{ role: 'user', content: text }],
    ...overrides,
  });
}

describe('deriveCollectionAction · nextAction 唯一派生点', () => {
  it('本人更正办证意愿只产生一次独立重开审计，重试同一新值不再重开', () => {
    const rejected = '没有健康证，不接受办理';
    const accepted = '没有健康证，可以办';
    const first = run(rejected, {
      fieldValueProposals: [
        {
          labelTitle: HEALTH.labelTitle,
          value: HEALTH.rejectedOptions[0].optionLabel,
          quote: rejected,
        },
      ],
    });
    expect(first.verdict).toBe('disqualified');
    const correction = {
      labelTitle: HEALTH.labelTitle,
      value: HEALTH.acceptedOptions[1].optionLabel,
      quote: accepted,
      operation: 'correct' as const,
    };
    const second = run(accepted, { form: first.form, fieldValueProposals: [correction] });
    expect(second.audits.filter((a) => a.kind === 'slot_reopened_by_candidate')).toHaveLength(1);
    expect(second.form.slots[HEALTH.labelId].value?.optionCodes).toEqual(['2']);
    const retry = run(accepted, { form: second.form, fieldValueProposals: [correction] });
    expect(retry.audits.filter((a) => a.kind === 'slot_reopened_by_candidate')).toHaveLength(0);
  });
  it('五个 verdict 各自对应一个 Agent 动作，语义与既有契约同名', () => {
    expect(deriveCollectionAction('collecting')).toBe('collect_fields');
    expect(deriveCollectionAction('ready')).toBe('ready_to_book');
    expect(deriveCollectionAction('disqualified')).toBe('screening_rejected');
    expect(deriveCollectionAction('escalated')).toBe('handoff');
    expect(deriveCollectionAction('submitted')).toBe('already_submitted');
  });
});

describe('runCollectionCore · 先写后问', () => {
  it('本轮答的字段当轮入槽，不出现在待问清单里（答后复问的机械成因根治）', () => {
    const result = run('我叫兮兮，今年26岁');
    expect(result.template.knownFieldMap['年龄']).toBe('26');
    expect(result.template.missingFields).not.toContain('年龄');
    expect(result.askableFields).not.toContain('年龄');
  });

  it('缺的字段进 missingFields 并可问', () => {
    const result = run('我今年26岁');
    expect(result.template.missingFields).toEqual(['姓名', '有无本地健康证']);
    expect(result.askableFields).toEqual(['姓名', '有无本地健康证']);
    expect(result.action).toBe('collect_fields');
  });

  it('多行回填中一个意愿问题不能被代填为拒绝，也不丢失其他行已确认的信息', () => {
    const work: ContractFieldDef = {
      labelId: 110,
      labelTitle: '工作内容接受度',
      fieldType: 'SINGLE_OPTION',
      required: true,
      acceptedOptions: [{ optionCode: 'Y', optionLabel: '能接受' }],
      rejectedOptions: [{ optionCode: 'N', optionLabel: '不能接受' }],
    };
    const contract = [AGE, HEALTH, work];
    const text = '年龄：26岁\n有无本地健康证：没有健康证，可以办\n工作内容接受度：能接受？';
    const result = run(text, {
      form: createForm({ jobId: 528962, contract }),
      contract,
      fieldValueProposals: [
        { labelTitle: AGE.labelTitle, value: '26', quote: '年龄：26岁' },
        {
          labelTitle: HEALTH.labelTitle,
          value: HEALTH.acceptedOptions[1].optionLabel,
          quote: '没有健康证，可以办',
        },
        {
          labelTitle: work.labelTitle,
          value: work.rejectedOptions[0].optionLabel,
          quote: '能接受？',
        },
      ],
    });
    expect(result.form.slots[AGE.labelId].state).toBe('filled');
    expect(result.form.slots[HEALTH.labelId].state).toBe('filled');
    expect(result.form.slots[work.labelId].state).toBe('empty');
    expect(result.askableFields).toEqual([work.labelTitle]);
  });

  it('模板一次性列全部字段——分批发清单是明令禁止的漏斗式收资', () => {
    const result = run('我今年26岁');
    for (const title of ['姓名', '年龄', '有无本地健康证']) {
      expect(result.template.templateText).toContain(`${title}：`);
    }
  });

  it('收齐即 ready_to_book', () => {
    const text = '我叫兮兮，今年26岁，有本地有效健康证';
    const result = runCollectionCore({
      form: createForm({ jobId: 528962, contract: CONTRACT }),
      contract: CONTRACT,
      candidateTexts: [text],
      messages: [{ role: 'user', content: text }],
      fieldValueProposals: [
        { labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' },
        { labelTitle: '年龄', value: '26', quote: '今年26岁' },
        { labelTitle: '有无本地健康证', value: '有本地有效健康证', quote: '有本地有效健康证' },
      ],
    });
    expect(result.verdict).toBe('ready');
    expect(result.action).toBe('ready_to_book');
    expect(result.template.missingFields).toEqual([]);
  });

  it('“周末一般有时间”未由模型提交唯一字段提案时，槽位保持 empty 并定向追问', () => {
    const availability: ContractFieldDef = {
      labelId: 900,
      labelTitle: '可上班日期',
      fieldType: 'MULTIPLE_OPTION',
      required: true,
      acceptedOptions: [
        { optionCode: 'SATURDAY', optionLabel: '周六' },
        { optionCode: 'SUNDAY', optionLabel: '周日' },
      ],
      rejectedOptions: [],
    };
    const text = '周末一般有时间';
    const result = runCollectionCore({
      form: createForm({ jobId: 528962, contract: [availability] }),
      contract: [availability],
      candidateTexts: [text],
      messages: [{ role: 'user', content: text }],
    });

    expect(result.form.slots[availability.labelId].state).toBe('empty');
    expect(result.template.missingFields).toEqual(['可上班日期']);
    expect(result.askableFields).toEqual(['可上班日期']);
  });
});

describe('runCollectionCore · 多人闸（D1：疑似代报第二人即转人工）', () => {
  const PHONE: ContractFieldDef = {
    labelId: 770,
    labelTitle: '手机号',
    fieldType: 'TEXT',
    required: true,
    acceptedOptions: [],
    rejectedOptions: [],
    systemField: 'phone',
  };
  const CONTRACT_WITH_PHONE = [NAME, PHONE, AGE];

  function filledPersonOneForm() {
    const text = '我叫兮兮，手机号18271421690';
    const round1 = runCollectionCore({
      form: createForm({ jobId: 528962, contract: CONTRACT_WITH_PHONE }),
      contract: CONTRACT_WITH_PHONE,
      candidateTexts: [text],
      messages: [{ role: 'user', content: text }],
      fieldValueProposals: [
        { labelTitle: '姓名', value: '兮兮', quote: '我叫兮兮' },
        { labelTitle: '手机号', value: '18271421690', quote: '手机号18271421690' },
      ],
    });
    expect(round1.form.slots[769].state).toBe('filled');
    expect(round1.form.slots[770].state).toBe('filled');
    return round1.form;
  }

  it('新姓名+新手机号成对出现 → 本轮零写入、escalated 转人工', () => {
    const text = '再帮李四报一个，他手机号13900001111';
    const result = runCollectionCore({
      form: filledPersonOneForm(),
      contract: CONTRACT_WITH_PHONE,
      candidateTexts: [text],
      messages: [{ role: 'user', content: text }],
      fieldValueProposals: [
        { labelTitle: '姓名', value: '李四', quote: '帮李四报一个', operation: 'correct' },
        {
          labelTitle: '手机号',
          value: '13900001111',
          quote: '手机号13900001111',
          operation: 'correct',
        },
      ],
    });
    expect(result.verdict).toBe('escalated');
    expect(result.action).toBe('handoff');
    expect(result.form.escalatedReason).toBe('suspected_multi_person');
    // 零写入：显式改口标记也不放行——第一个人的在案值原样保留
    expect(result.form.slots[769].value?.value).toBe('兮兮');
    expect(result.form.slots[770].value?.value).toBe('18271421690');
    expect(result.audits).toContainEqual(
      expect.objectContaining({ kind: 'escalated', reason: 'suspected_multi_person' }),
    );
  });

  it('只换手机号（自我纠错改口）不触发多人闸，正常 restated 替换', () => {
    const text = '手机号写错了，应该是18271421691';
    const result = runCollectionCore({
      form: filledPersonOneForm(),
      contract: CONTRACT_WITH_PHONE,
      candidateTexts: [text],
      messages: [{ role: 'user', content: text }],
      fieldValueProposals: [
        {
          labelTitle: '手机号',
          value: '18271421691',
          quote: '应该是18271421691',
          operation: 'correct',
        },
      ],
    });
    expect(result.verdict).not.toBe('escalated');
    expect(result.form.slots[770].value?.value).toBe('18271421691');
    expect(result.audits).toContainEqual(expect.objectContaining({ kind: 'slot_restated' }));
  });
});

describe('runCollectionCore · FILE 字段（生产 chat 6a9117face406a6aee7f99c9「上传简历」案）', () => {
  const RESUME_FILE: ContractFieldDef = {
    labelId: 49,
    labelTitle: '上传简历',
    fieldType: 'FILE',
    required: true,
    acceptedOptions: [],
    rejectedOptions: [],
  };
  const contract = [NAME, RESUME_FILE];
  const resumeText = '上传简历：2017年-2024年在宿迁开挖掘机';

  function runResume(
    form: ReturnType<typeof createForm>,
    turnId: string,
  ): ReturnType<typeof runCollectionCore> {
    return runCollectionCore({
      form,
      contract,
      candidateTexts: [resumeText],
      messages: [{ role: 'user', content: resumeText }],
      askReceiptTurnId: turnId,
    });
  }

  it('文字作答被形态门拒收：审计落 invalid_value_shape、槽位保持 empty、首轮不熔断', () => {
    const result = runResume(createForm({ jobId: 529091, contract }), 'turn-1');
    expect(
      result.audits.some(
        (a) =>
          a.kind === 'proposal_rejected' && a.labelId === 49 && a.reason === 'invalid_value_shape',
      ),
    ).toBe(true);
    expect(result.verdict).toBe('collecting');
    expect(result.form.slots[49].state).toBe('empty');
    expect(result.form.slots[49].rejectedAttempts).toBe(1);
  });

  it('模型同轮重试 precheck 不烧熔断配额——「读不懂两次」必须是两轮真实作答', () => {
    const first = runResume(createForm({ jobId: 529091, contract }), 'turn-1');
    const sameTurnRetry = runResume(first.form, 'turn-1');
    expect(sameTurnRetry.verdict).toBe('collecting');
    expect(sameTurnRetry.form.slots[49].rejectedAttempts).toBe(1);

    // 候选人下一轮**换了一句**仍是文字 → 引导已给过一次，这才转人工。
    const secondTurn = runCollectionCore({
      form: sameTurnRetry.form,
      contract,
      candidateTexts: ['上传简历：我干过挖掘机和叉车'],
      messages: [{ role: 'user', content: '上传简历：我干过挖掘机和叉车' }],
      askReceiptTurnId: 'turn-2',
    });
    expect(secondTurn.verdict).toBe('escalated');
    expect(secondTurn.action).toBe('handoff');
  });

  it('跨轮重复读到**同一句**作答不烧配额——熔断配额按作答内容记，不按轮数记', () => {
    // 生产 chat 6a94e92d…（labelId 3 籍贯「南京」）：候选人 03:21:03 只贴回过一次模板，
    // 但那条消息滞留在证据窗里被连续两轮重新解析、重新拒收，两轮就烧到熔断——
    // 而 Agent 的正确引导话术（「籍贯改成省级」）比熔断晚 21 秒才发出。
    const first = runResume(createForm({ jobId: 529091, contract }), 'turn-1');
    expect(first.form.slots[49].rejectedAttempts).toBe(1);

    const laterTurn = runResume(first.form, 'turn-2');
    expect(laterTurn.form.slots[49].rejectedAttempts).toBe(1);
    expect(laterTurn.verdict).toBe('collecting');
    expect(laterTurn.action).toBe('collect_fields');
  });

  it('重复作答不再豁免发问配额——否则两个计数器同时冻结，槽位永不熔断', () => {
    // 内容指纹挡掉重复拒收之后，必须留一条终止路径：这一轮候选人没给出新东西，
    // 就该落回普通发问账，问满两次以 ask_limit_exhausted 收尾。
    const asked = [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '上传简历：（直接发文件或截图，不用打字填写）' },
      { role: 'user', content: resumeText },
    ];
    const runAsked = (
      form: ReturnType<typeof createForm>,
      turnId: string,
    ): ReturnType<typeof runCollectionCore> =>
      runCollectionCore({
        form,
        contract,
        candidateTexts: [resumeText],
        messages: asked,
        askReceiptTurnId: turnId,
      });

    let run = runAsked(createForm({ jobId: 529091, contract }), 'turn-1');
    expect(run.verdict).toBe('collecting');
    // 后续轮次同一句话不再记拒收，但发问配额照常推进，最终仍能收口。
    run = runAsked(run.form, 'turn-2');
    run = runAsked(run.form, 'turn-3');
    expect(run.verdict).toBe('escalated');
    expect(run.form.escalatedReason).toContain('ask_limit_exhausted');
  });

  it('模板对 FILE 字段常驻「发文件别打字」占位提示', () => {
    const result = runResume(createForm({ jobId: 529091, contract }), 'turn-1');
    expect(result.template.templateText).toContain('上传简历：（直接发文件或截图，不用打字填写）');
  });
});

describe('runCollectionCore · 筛选与审计', () => {
  it('命中 rejectedOptions → screening_rejected + 审计事件', () => {
    const text = '没有健康证，我不愿意办';
    const result = run(text, {
      candidateTexts: [text],
      messages: [{ role: 'user', content: text }],
    });
    expect(result.action).toBe('screening_rejected');
    expect(result.audits.some((a) => a.kind === 'slot_disqualified' && a.labelId === 13)).toBe(
      true,
    );
  });

  // 生产 batch …_1789456796864：体重 76 被筛退后候选人改口「实际65」，改口在公证之前
  // 就被 disqualified 棘轮挡回，但既不回显也不落库，模型只能猜"系统不信任"。
  it('已判不合格槽位的显式改口被棘轮挡回 → 落 proposal_ignored 审计、表单不变', () => {
    const first = run('我今年58岁');
    expect(first.verdict).toBe('disqualified');

    const correction = '实际48';
    const second = runCollectionCore({
      form: first.form,
      contract: CONTRACT,
      candidateTexts: [correction],
      messages: [{ role: 'user', content: correction }],
      fieldValueProposals: [
        { labelTitle: '年龄', value: '48', quote: correction, operation: 'correct' },
      ],
    });

    expect(second.verdict).toBe('disqualified');
    expect(second.form.slots[AGE.labelId].state).toBe('disqualified');
    expect(second.form.slots[AGE.labelId].value?.value).toBe('58');
    expect(second.audits).toContainEqual(
      expect.objectContaining({
        kind: 'proposal_ignored',
        labelId: AGE.labelId,
        reason: 'slot_disqualified',
        channel: 'form_answer',
      }),
    );
  });

  it('已 filled 槽位的普通重投不落 proposal_ignored（模型每轮重发全表是常态）', () => {
    const first = run('我今年26岁');
    const second = runCollectionCore({
      form: first.form,
      contract: CONTRACT,
      candidateTexts: ['年龄：26'],
      messages: [{ role: 'user', content: '年龄：26' }],
      fieldValueProposals: [{ labelTitle: '年龄', value: '26', quote: '年龄：26' }],
    });
    expect(second.audits.some((audit) => audit.kind === 'proposal_ignored')).toBe(false);
  });

  it('值域越界 → 同样 screening_rejected（判据读契约 valueSpec）', () => {
    const text = '我今年58岁';
    const result = run(text);
    expect(result.action).toBe('screening_rejected');
  });

  it('公证拒收落审计事件——臆造防线的观测面，不能只打日志', () => {
    const result = run('你好还招人吗', {
      fieldValueProposals: [{ labelTitle: '年龄', value: '30', quote: '我30岁' }],
    });
    const rejected = result.audits.find((a) => a.kind === 'proposal_rejected');
    expect(rejected).toBeDefined();
    expect(rejected?.channel).toBe('form_answer');
    expect(rejected?.reason).toBe('source_text_not_found');
  });

  it('fieldValueProposals 契约外标题不能创建/删除/改名槽位，字段全集与顺序仍只来自契约', () => {
    const result = run('我是社会人士', {
      fieldValueProposals: [{ labelTitle: '身份', value: '社会人士', quote: '我是社会人士' }],
    });
    expect(result.template.requiredFields).toEqual(['姓名', '年龄', '有无本地健康证']);
    expect(Object.keys(result.form.slots).map(Number).sort()).toEqual([13, 687, 769]);
    expect(result.audits).toContainEqual(
      expect.objectContaining({
        kind: 'proposal_rejected',
        reason: 'label_title_not_found',
        channel: 'form_answer',
      }),
    );
  });

  it('选项值适配失败不再静默丢弃：公证拒收、字段保持 missing', () => {
    const text = '健康证入职前办妥';
    const result = run(text, {
      fieldValueProposals: [{ labelTitle: '有无本地健康证', value: '入职前办妥', quote: text }],
    });
    expect(result.form.slots[13].state).toBe('empty');
    expect(result.template.missingFields).toContain('有无本地健康证');
    expect(result.askableFields).toContain('有无本地健康证');
    expect(result.audits).toContainEqual(
      expect.objectContaining({
        kind: 'proposal_rejected',
        labelId: 13,
        reason: 'value_not_in_contract_vocabulary',
      }),
    );
  });

  it('precheck 计划过但实际回复没问该字段，不消耗配额', () => {
    const result = runCollectionCore({
      form: createForm({ jobId: 528962, contract: [PROFESSIONAL] }),
      contract: [PROFESSIONAL],
      candidateTexts: ['社会人士'],
      messages: [
        { role: 'assistant', content: '那确认下你目前是学生还是社会人士呀？' },
        { role: 'user', content: '社会人士' },
      ],
      askReceiptTurnId: 'turn-1',
    });
    expect(result.form.slots[213].askCount).toBe(0);
    expect(result.action).toBe('collect_fields');
    expect(result.askableFields).toEqual(['专业']);
  });

  it('只按真实 assistant 问句逐字段计数；第 2 次仍空才 handoff', () => {
    let form = createForm({ jobId: 528962, contract: [PROFESSIONAL] });
    const first = runCollectionCore({
      form,
      contract: [PROFESSIONAL],
      candidateTexts: ['专业：'],
      messages: [
        { role: 'assistant', content: '请补充：\n专业：' },
        { role: 'user', content: '专业：' },
      ],
      askReceiptTurnId: 'turn-1',
    });
    form = first.form;
    expect(form.slots[213].askCount).toBe(1);
    expect(first.action).toBe('collect_fields');
    expect(first.askableFields).toEqual(['专业']);

    const second = runCollectionCore({
      form,
      contract: [PROFESSIONAL],
      candidateTexts: ['没有'],
      messages: [
        { role: 'user', content: '专业：' },
        { role: 'assistant', content: '你什么专业？没有就是无' },
        { role: 'user', content: '没有' },
      ],
      askReceiptTurnId: 'turn-2',
    });
    expect(second.form.slots[213].askCount).toBe(2);
    expect(second.action).toBe('handoff');
    expect(second.askableFields).toEqual([]);
  });

  it('已问满的槽位后来重开，不允许绕过配额发出第 3 问', () => {
    const reopened = createForm({ jobId: 528962, contract: [PROFESSIONAL] });
    reopened.slots[213].askCount = 2;
    const result = runCollectionCore({
      form: reopened,
      contract: [PROFESSIONAL],
      candidateTexts: ['我再改一下'],
      messages: [{ role: 'user', content: '我再改一下' }],
      askReceiptTurnId: 'turn-reopened',
    });
    expect(result.action).toBe('handoff');
    expect(result.askableFields).toEqual([]);
    expect(result.form.escalatedReason).toBe('ask_limit_exhausted: 213');
  });

  it('askThisTurn=false 时只写不问，不消耗熔断配额', () => {
    const result = run('我今年26岁', { askThisTurn: false });
    expect(result.askableFields).toEqual([]);
    expect(result.form.slots[769].askCount).toBe(0);
  });
});

describe('askedLabelIdsBeforeLatestUser · 实际问句取证', () => {
  it('空模板行和定向问句命中，预填值与普通陈述不命中', () => {
    expect(
      askedLabelIdsBeforeLatestUser(
        [
          { role: 'assistant', content: '更早的专业：\n姓名：' },
          { role: 'user', content: '先等等' },
          { role: 'assistant', content: '专业：\n姓名：张三\n这个专业没有额外要求' },
          { role: 'user', content: '专业：' },
        ],
        [PROFESSIONAL, NAME],
      ),
    ).toEqual([PROFESSIONAL.labelId]);

    expect(
      askedLabelIdsBeforeLatestUser(
        [
          { role: 'assistant', content: '你什么专业？' },
          { role: 'user', content: '没有' },
        ],
        [PROFESSIONAL],
      ),
    ).toEqual([PROFESSIONAL.labelId]);
  });
});

describe('因果隔离判据', () => {
  it('本轮刚答过禁明说档字段 → 拒绝顺延', () => {
    expect(hasRestrictedAnswerThisTurn([HOMETOWN])).toBe(true);
    expect(hasRestrictedAnswerThisTurn([NAME, AGE])).toBe(false);
  });

  it('answeredThisTurn 只含本轮真正落值的字段', () => {
    const result = run('我今年26岁');
    expect(result.answeredThisTurn.map((f) => f.labelId)).toEqual([687]);
  });
});

describe('模板字段名与契约同源', () => {
  it('字段名一律逐字使用契约 labelTitle，脏标题不做代码清洗', () => {
    const dirty: ContractFieldDef = {
      labelId: 605,
      labelTitle: '是否学生（不要学生及暑假工）',
      fieldType: 'SINGLE_OPTION',
      required: true,
      acceptedOptions: [{ optionCode: 's2', optionLabel: '社会人士' }],
      rejectedOptions: [],
    };
    const result = runCollectionCore({
      form: createForm({ jobId: 1, contract: [dirty] }),
      contract: [dirty],
      candidateTexts: [''],
      messages: [],
    });
    expect(result.template.missingFields).toEqual(['是否学生（不要学生及暑假工）']);
    expect(result.template.templateText).toContain('是否学生（不要学生及暑假工）：');
  });
});

describe('记忆→表单预填（跨岗不重复盘问）', () => {
  const archived = [{ factField: 'age' as const, value: '26', evidence: '我今年26岁' }];

  it('空槽用档案兜底，署名如实（archive，sourceText 带「档案：」前缀）', () => {
    const result = runCollectionCore({
      form: createForm({ jobId: 528962, contract: CONTRACT }),
      contract: CONTRACT,
      candidateTexts: [''],
      messages: [],
      archiveFacts: archived,
    });
    const slot = result.form.slots[687];
    expect(slot.state).toBe('filled');
    expect(slot.value?.producer).toBe('archive');
    expect(slot.value).not.toHaveProperty('confidence');
    expect(slot.value?.sourceText).toBe('档案：我今年26岁');
    expect(result.template.missingFields).not.toContain('年龄');
  });

  it('**本轮亲口说的优先于档案**——预填在写入之后，不把最好的证据挡在门外', () => {
    const text = '我今年30岁';
    const result = runCollectionCore({
      form: createForm({ jobId: 528962, contract: CONTRACT }),
      contract: CONTRACT,
      candidateTexts: [text],
      messages: [{ role: 'user', content: text }],
      archiveFacts: archived,
    });
    const slot = result.form.slots[687];
    expect(slot.value?.value).toBe('30');
    expect(slot.value?.producer).toBe('candidate_quote');
  });

  it('不覆盖已判不合格的槽位', () => {
    const text = '没有健康证，我不愿意办';
    const disqualified = runCollectionCore({
      form: createForm({ jobId: 528962, contract: CONTRACT }),
      contract: CONTRACT,
      candidateTexts: [text],
      messages: [{ role: 'user', content: text }],
    });
    const seeded = runCollectionCore({
      form: disqualified.form,
      contract: CONTRACT,
      candidateTexts: [''],
      messages: [],
      archiveFacts: [{ factField: 'healthCertificate' as const, value: '有本地有效健康证' }],
    });
    expect(seeded.form.slots[13].state).toBe('disqualified');
  });

  it('契约没这一项就不预填（该岗不收就是不收）', () => {
    const result = runCollectionCore({
      form: createForm({ jobId: 528962, contract: CONTRACT }),
      contract: CONTRACT,
      candidateTexts: [''],
      messages: [],
      archiveFacts: [{ factField: 'householdProvince' as const, value: '安徽' }],
    });
    expect(Object.values(result.form.slots).every((s) => s.value?.value !== '安徽')).toBe(true);
  });

  it('档案布尔字符串化产物过不了值词表门，模板留空且 recap 无裸 false/代答是非', () => {
    const studentField: ContractFieldDef = {
      labelId: 605,
      labelTitle: '学信网是否在籍',
      fieldType: 'TEXT',
      required: true,
      acceptedOptions: [],
      rejectedOptions: [],
    };
    const result = runCollectionCore({
      form: createForm({ jobId: 1, contract: [studentField] }),
      contract: [studentField],
      candidateTexts: [],
      messages: [],
      archiveFacts: [{ factField: 'isStudent', value: 'false' }],
    });
    expect(result.form.slots[605].state).toBe('empty');
    expect(result.template.templateText).toContain('学信网是否在籍：');
    expect(result.template.templateText).not.toContain('false');
    expect(result.template.templateText).not.toContain('学信网是否在籍：否');
  });
});

describe('selectArchiveFacts · 预填来源白名单', () => {
  it('**裸值形态是生产主路径**：context.archive.sessionFacts 已被上游拆信封+高置信过滤', () => {
    // tool-context.builder 传给工具的是 unwrapSessionFacts(facts,{minConfidence:'high'})
    // 的产物——裸值。此前本函数只认信封，在生产里永远返回空，预填是死代码。
    const facts = selectArchiveFacts({
      name: '兮兮',
      age: '26',
      phone: '',
      education: null,
    });
    expect(facts).toEqual([
      { factField: 'name', value: '兮兮' },
      { factField: 'age', value: '26' },
    ]);
  });

  it('信封形态仍按产者白名单与置信度过滤（兼容直接传 SessionFacts 的调用方）', () => {
    const facts = selectArchiveFacts({
      name: { value: '兮兮', source: 'candidate_quote', confidence: 'high' },
      age: { value: '26', source: 'system', confidence: 'medium' },
      // 模型自报：badcase 6e9ar9gd 族「臆造档案经沿用洗白」的入口，掐死。
      phone: { value: '13800138000', source: 'model', confidence: 'high' },
      // unknown 档：没人为它的置信度负责过。
      education: { value: '大专', source: 'archive', confidence: 'unknown' },
      // 白名单内但置信度不够。
      gender: { value: '男', source: 'candidate_quote', confidence: 'low' },
    });
    expect(facts.map((f) => f.factField).sort()).toEqual(['age', 'name']);
  });

  it('空档案返回空', () => {
    expect(selectArchiveFacts(null)).toEqual([]);
    expect(selectArchiveFacts({})).toEqual([]);
  });
});

describe('必填全收 + 筛选项优先（0820 用户确认口径）', () => {
  /** 12 项岗位的形态：身份四槽 + 两个带筛的 + 一堆纯登记项。 */
  const REGISTRATION_A: ContractFieldDef = {
    labelId: 756,
    labelTitle: '具体住址',
    fieldType: 'TEXT',
    required: true,
    acceptedOptions: [],
    rejectedOptions: [],
  };
  const REGISTRATION_B: ContractFieldDef = {
    ...REGISTRATION_A,
    labelId: 749,
    labelTitle: '预计在岗多久',
  };
  const TENURE_SCREEN: ContractFieldDef = {
    labelId: 750,
    labelTitle: '能做多久',
    fieldType: 'SINGLE_OPTION',
    required: true,
    acceptedOptions: [{ optionCode: 'a', optionLabel: '半年以上' }],
    rejectedOptions: [{ optionCode: 'c', optionLabel: '3个月内' }],
  };
  const PHONE: ContractFieldDef = {
    labelId: 770,
    labelTitle: '手机号',
    fieldType: 'TEXT',
    required: true,
    acceptedOptions: [],
    rejectedOptions: [],
    systemField: 'phone',
  };
  // 契约原序刻意把登记项排在筛选项前面，用来验证重排真的生效。
  const BIG_CONTRACT = [REGISTRATION_A, TENURE_SCREEN, NAME, REGISTRATION_B, HEALTH, PHONE, AGE];

  const runBig = () =>
    runCollectionCore({
      form: createForm({ jobId: 528962, contract: BIG_CONTRACT }),
      contract: BIG_CONTRACT,
      candidateTexts: [''],
      messages: [],
    });

  it('必填全收：契约返回几项就问几项，一个不少', () => {
    const result = runBig();
    expect(result.template.missingFields).toHaveLength(BIG_CONTRACT.length);
    expect(result.template.requiredFields).toHaveLength(BIG_CONTRACT.length);
  });

  it('顺序：身份核 → 带筛选条件的 → 纯登记项', () => {
    const result = runBig();
    expect(result.template.missingFields).toEqual([
      // 身份核（契约原序内稳定）
      '姓名',
      '手机号',
      '年龄',
      // 带筛的
      '能做多久',
      '有无本地健康证',
      // 纯登记项
      '具体住址',
      '预计在岗多久',
    ]);
  });

  it('筛选项识别按契约本身判，不猜', () => {
    const result = runBig();
    // 年龄带 valueSpec 区间 → 带筛；具体住址无 rejected 无 valueSpec → 纯登记。
    expect(result.template.screeningFields).toEqual(['年龄', '能做多久', '有无本地健康证']);
  });

  it('模板行顺序与发问顺序一致（候选人看到的就是这个次序）', () => {
    const lines = runBig()
      .template.templateText.split('\n')
      .slice(1)
      // 枚举提示位于冒号右侧，左侧天然就是契约标签原文。
      .map((line) => line.split('：')[0]);
    expect(lines).toEqual([
      '姓名',
      '手机号',
      '年龄',
      '能做多久',
      '有无本地健康证',
      '具体住址',
      '预计在岗多久',
    ]);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// badcase batch_6a8fec04ce406a6aee03d65f_*（2026-08-27 彭妮/达美乐佛山大道中）回归：
// ① 社保「无」被词表门拒收（选项是系统措辞）→ ② 模板重发烧光配额、首次作答即熔断
// → ③ 熔断压过年龄值域筛，本该转岗承接走成了 handoff。
// ══════════════════════════════════════════════════════════════════════════

/** 生产实拉 jobId 528762 的社保契约形态（5 个系统措辞选项，>4 → 普通档不渲染提示）。 */
const SOCIAL: ContractFieldDef = {
  labelId: 12,
  labelTitle: '社保缴纳情况',
  fieldType: 'SINGLE_OPTION',
  required: true,
  acceptedOptions: [
    { optionCode: '1', optionLabel: '本人缴纳本地社保' },
    { optionCode: '2', optionLabel: '无公司在缴社保流水' },
  ],
  rejectedOptions: [
    { optionCode: '3', optionLabel: '公司缴纳本地社保' },
    { optionCode: '4', optionLabel: '本人缴纳外地社保' },
    { optionCode: '5', optionLabel: '公司缴纳外地社保' },
  ],
};

/** 该岗年龄硬区间 24-38（badcase 岗位实配），候选人 22 岁必被值域筛。 */
const AGE_24_38: ContractFieldDef = {
  ...AGE,
  valueSpec: { kind: 'number', min: 24, max: 38, unit: '岁', genderRanges: [] },
};

describe('badcase 6a8fec04 · 社保自然答案与作答轮记账', () => {
  it('「社保缴纳情况：无公司在缴社保流水」逐字直配契约选项落定（通用道，2026-09-08 拆除语义适配器）', () => {
    const result = runCollectionCore({
      form: createForm({ jobId: 528762, contract: [SOCIAL] }),
      contract: [SOCIAL],
      candidateTexts: ['社保缴纳情况：无公司在缴社保流水'],
      messages: [{ role: 'user', content: '社保缴纳情况：无公司在缴社保流水' }],
    });
    expect(result.form.slots[12].state).toBe('filled');
    expect(result.form.slots[12].value?.value).toBe('无公司在缴社保流水');
    expect(result.form.slots[12].value?.optionCodes).toEqual(['2']);
    expect(result.action).toBe('ready_to_book');
  });

  it('「社保缴纳情况：无」不再由正则替候选人猜档：留空、词表拒收落审计、模板强制枚举全部选项', () => {
    const result = runCollectionCore({
      form: createForm({ jobId: 528762, contract: [SOCIAL] }),
      contract: [SOCIAL],
      candidateTexts: ['社保缴纳情况：无'],
      messages: [
        { role: 'assistant', content: '请补充：\n社保缴纳情况：' },
        { role: 'user', content: '社保缴纳情况：无' },
      ],
      askReceiptTurnId: 'turn-bare-none',
    });
    expect(result.form.slots[12].state).toBe('empty');
    expect(result.form.slots[12].rejectedAttempts).toBe(1);
    expect(
      result.audits.some(
        (audit) =>
          audit.kind === 'proposal_rejected' &&
          audit.reason === 'value_not_in_contract_vocabulary' &&
          audit.labelId === 12,
      ),
    ).toBe(true);
    expect(result.action).toBe('collect_fields');
    expect(result.template.templateText).toContain(
      '社保缴纳情况：（本人缴纳本地社保/无公司在缴社保流水/公司缴纳本地社保/本人缴纳外地社保/公司缴纳外地社保）',
    );
  });

  it('真实作答被词表门拒收：不烧发问配额、记 rejectedAttempts、模板强制枚举重问', () => {
    const asked = createForm({ jobId: 528762, contract: [SOCIAL] });
    asked.slots[12].askCount = 1;
    const result = runCollectionCore({
      form: asked,
      contract: [SOCIAL],
      candidateTexts: ['社保缴纳情况：不知道'],
      messages: [
        { role: 'assistant', content: '请补充：\n社保缴纳情况：' },
        { role: 'user', content: '社保缴纳情况：不知道' },
      ],
      askReceiptTurnId: 'turn-attempt-1',
    });
    expect(result.form.slots[12].askCount).toBe(1);
    expect(result.form.slots[12].rejectedAttempts).toBe(1);
    expect(result.form.escalatedReason).toBeUndefined();
    expect(result.action).toBe('collect_fields');
    expect(result.askableFields).toEqual(['社保缴纳情况']);
    expect(result.template.templateText).toContain(
      '社保缴纳情况：（本人缴纳本地社保/无公司在缴社保流水/公司缴纳本地社保/本人缴纳外地社保/公司缴纳外地社保）',
    );
  });

  it('配额已烧光（askCount=2）但本轮真实作答 → 豁免 ask_limit 熔断，重问而非转人工（彭妮场景）', () => {
    const exhausted = createForm({ jobId: 528762, contract: [SOCIAL] });
    exhausted.slots[12].askCount = 2;
    const result = runCollectionCore({
      form: exhausted,
      contract: [SOCIAL],
      candidateTexts: ['社保缴纳情况：不知道'],
      messages: [
        { role: 'assistant', content: '请补充：\n社保缴纳情况：' },
        { role: 'user', content: '社保缴纳情况：不知道' },
      ],
      askReceiptTurnId: 'turn-attempt-exempt',
    });
    expect(result.form.escalatedReason).toBeUndefined();
    expect(result.action).toBe('collect_fields');
    expect(result.form.slots[12].rejectedAttempts).toBe(1);
  });

  it('连续 2 次真实作答仍读不懂 → unparseable_answer 转人工（读不懂两次，人来）', () => {
    let form = createForm({ jobId: 528762, contract: [SOCIAL] });
    form = runCollectionCore({
      form,
      contract: [SOCIAL],
      candidateTexts: ['社保缴纳情况：不知道'],
      messages: [
        { role: 'assistant', content: '请补充：\n社保缴纳情况：' },
        { role: 'user', content: '社保缴纳情况：不知道' },
      ],
      askReceiptTurnId: 'turn-attempt-1',
    }).form;

    const second = runCollectionCore({
      form,
      contract: [SOCIAL],
      candidateTexts: ['社保缴纳情况：反正没五险'],
      messages: [
        { role: 'user', content: '社保缴纳情况：不知道' },
        {
          role: 'assistant',
          content:
            '辛苦按选项填：\n社保缴纳情况：（本人缴纳本地社保/无公司在缴社保流水/公司缴纳本地社保/本人缴纳外地社保/公司缴纳外地社保）',
        },
        { role: 'user', content: '社保缴纳情况：反正没五险' },
      ],
      askReceiptTurnId: 'turn-attempt-2',
    });
    expect(second.form.escalatedReason).toBe('unparseable_answer: 12');
    expect(second.action).toBe('handoff');
    expect(second.askableFields).toEqual([]);
    expect(second.audits.some((audit) => audit.kind === 'escalated')).toBe(true);
  });
});

describe('badcase 6a8fec04 · 筛选终局优先于可恢复熔断', () => {
  it('同轮「年龄值域筛掉 + 社保读不懂」→ screening_rejected 而非 handoff', () => {
    const exhausted = createForm({ jobId: 528762, contract: [AGE_24_38, SOCIAL] });
    exhausted.slots[12].askCount = 2;
    const text = '年龄：22\n社保缴纳情况：不知道';
    const result = runCollectionCore({
      form: exhausted,
      contract: [AGE_24_38, SOCIAL],
      candidateTexts: [text],
      messages: [
        { role: 'assistant', content: '请补充：\n年龄：\n社保缴纳情况：' },
        { role: 'user', content: text },
      ],
      askReceiptTurnId: 'turn-penny',
    });
    expect(result.form.slots[687].state).toBe('disqualified');
    expect(result.form.escalatedReason).toBeUndefined();
    expect(result.action).toBe('screening_rejected');
    expect(result.askableFields).toEqual([]);
  });

  it('上一轮已落盘的可恢复熔断，本轮出现 disqualified 即让位并留审计', () => {
    const escalated = createForm({ jobId: 528762, contract: [AGE_24_38, SOCIAL] });
    escalated.escalatedReason = 'ask_limit_exhausted: 12';
    const result = runCollectionCore({
      form: escalated,
      contract: [AGE_24_38, SOCIAL],
      candidateTexts: ['年龄：22'],
      messages: [{ role: 'user', content: '年龄：22' }],
      askReceiptTurnId: 'turn-late-age',
    });
    expect(result.form.escalatedReason).toBeUndefined();
    expect(result.action).toBe('screening_rejected');
    expect(result.audits.some((audit) => audit.kind === 'escalation_yielded')).toBe(true);
  });

  it('不可恢复原因不让位：疑似多人 + disqualified 仍 handoff', () => {
    const multi = createForm({ jobId: 528762, contract: [AGE_24_38] });
    multi.escalatedReason = 'suspected_multi_person';
    const result = runCollectionCore({
      form: multi,
      contract: [AGE_24_38],
      candidateTexts: ['年龄：22'],
      messages: [{ role: 'user', content: '年龄：22' }],
    });
    expect(result.action).toBe('handoff');
  });
});
