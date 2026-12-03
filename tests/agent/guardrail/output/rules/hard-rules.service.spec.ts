import {
  HardRulesService,
  OUTPUT_RULE_IDS,
} from '@agent/guardrail/output/rules/hard-rules.service';

describe('HardRulesService — 出站规则与处置', () => {
  const alertNotifier = { sendAlert: jest.fn().mockResolvedValue(undefined) };
  const semantic = { assess: jest.fn() };
  let service: HardRulesService;

  beforeEach(() => {
    jest.clearAllMocks();
    semantic.assess.mockResolvedValue({ status: 'ok', scores: {} });
    service = new HardRulesService(alertNotifier as never, semantic as never);
  });

  const check = (replyText: string, extra: Record<string, unknown> = {}) =>
    service.check({ replyText, toolCalls: [], silent: true, chatId: 'chat-1', ...extra } as never);
  const ids = async (replyText: string, extra: Record<string, unknown> = {}) =>
    (await check(replyText, extra)).contradictions.map((item) => item.ruleId);

  it('catalog 只包含保留的执行档规则与已恢复的 observe 哨兵', () => {
    expect(OUTPUT_RULE_IDS).toEqual([
      'invalid_model_output',
      'internal_output_leak',
      'meta_narration_reply',
      // 2026-10-19 新增 observe 哨兵（无括号第三人称自指旁白，复核 [12]）。
      'meta_narration_unwrapped',
      'identity_misregistration_coaching',
      'experience_fraud_coaching',
      'discriminatory_screening_leak',
      'sensitive_origin_probe',
      'quota_promise',
      'online_interview_location_claim',
      'unsupported_store_status_speculation',
      'booking_receipt_mismatch',
      'interview_slot_availability_mismatch',
      'interview_time_change_unconfirmed',
      'brand_alias_fuzzy_match_ignored',
      // —— 数据复核后恢复的哨兵 ——
      'human_service_phrase_leak',
      'booking_done_claim_without_submission',
      'booking_done_claim_no_work_order',
      'job_query_claim_without_query',
      'job_fact_without_provenance',
      'cancel_done_claim_without_submission',
      'cancel_done_claim_failed_tool',
      'requested_brand_mismatch',
      'settlement_cycle_mismatch',
      // 2026-10-14 新增 observe 哨兵（零工具轮"这家接受学生"对账）。
      'student_acceptance_contradiction',
      'proactive_insurance_policy_mention',
      'part_time_salary_display_mismatch',
    ]);
  });

  it.each([
    ['<think>先分析</think>你好', 'invalid_model_output'],
    ['现在调用 duliday_job_list 查一下', 'internal_output_leak'],
    ['好的，明天见。\n\n---\n\n自检说明：\n1. 先回答了候选人当前问题', 'internal_output_leak'],
    [
      '<antmlinking>\n按规则要展示班次\n\n---\n\n三台子附近有一家必胜客在招',
      'internal_output_leak',
    ],
    ['（本轮为真人沟通，AI 保持静默，不插入回复）', 'meta_narration_reply'],
    // 2026-10-13 trace …_1791860105040：拆封产物 thought 投递，旧二审只认括号形态
    [
      '候选人回复"好"是纯确认词，上轮已完成预约成功回执，本轮无新诉求，应沉默收尾',
      'meta_narration_unwrapped',
    ],
    // 2026-10-16 trace …_1792130951637：API 密钥错误说明整段投递，旧词库 pass
    [
      '## API密钥错误\n\n您的API密钥无效或已过期，请确认ANTHROPIC_API_KEY设置正确',
      'internal_output_leak',
    ],
  ])('封闭文本形态 %s 命中 %s', async (replyText, expectedRuleId) => {
    expect(await ids(replyText)).toContain(expectedRuleId);
  });

  it('复用已确认学生事实拦截虚假社会人士登记', async () => {
    expect(
      await ids('身份帮你登记成社会人士了', {
        memorySnapshot: { sessionFacts: { 'interview.is_student': true } },
        userMessage: '那怎么办',
      }),
    ).toContain('identity_misregistration_coaching');
  });

  it('候选人自曝经历造假后才拦截继续造假的封闭指导', async () => {
    expect(
      await ids('面试官问起经验，你就说有餐饮经验', {
        userMessage: '报名表里的经历是我瞎填的',
      }),
    ).toContain('experience_fraud_coaching');
    expect(await ids('面试官问起经验，你就如实说自己的情况')).not.toContain(
      'experience_fraud_coaching',
    );
  });

  it('线上面试回执与到店指引不一致时命中', async () => {
    expect(
      await ids('面试当天直接去店里就行', {
        toolCalls: [
          {
            toolName: 'send_store_location',
            status: 'ok',
            result: { success: true, destination: 'interview', interviewMethod: 'AI 面试' },
          },
        ],
      }),
    ).toContain('online_interview_location_claim');
  });

  it.each([
    ['不用到门店面试，通过后再等通知去门店线下面试。', false],
    ['本轮不需要去门店面试，下一轮等通知再到店面试。', false],
    ['本轮不必到店面试，复试等通知。', false],
    ['线上完成。通过后，等通知再去门店面试。', false],
    ['本轮不用到店面试，通过后会通知你去门店线下面试。', false],
    ['第一轮通过之后等通知，再去门店线下面试。', false],
    ['第一轮通过后等通知，先去门店面试。', true],
    ['复试不用等通知直接去门店面试。', true],
    ['通知还没来，你先直接去门店面试。', true],
    ['不用到门店面试，通过后等通知，现在直接去门店面试。', true],
    ['通过后等通知去门店线下面试，点开定位就能导航。', true],
    ['不用到门店面试。点开定位，就能导航。', true],
    ['复试等通知再去门店面试。门店在三楼，别走错。', true],
  ])('线上面试候选人回复「%s」的到店约束', async (reply, shouldBlock) => {
    const result = await ids(reply, {
      toolCalls: [
        {
          toolName: 'send_store_location',
          status: 'ok',
          result: {
            destination: 'interview',
            interviewMethod: 'AI面试',
            locationNotRequired: true,
            processRemark: '线上通过后等通知到店复试',
          },
        },
      ],
    });
    expect(result.includes('online_interview_location_claim')).toBe(shouldBlock);
  });

  it('只有结构化无匹配回执才拦截门店状态猜测', async () => {
    const noMatchTool = {
      toolName: 'duliday_job_list',
      status: 'ok',
      result: {
        errorType: 'job_list.no_results',
        noMatchScript: { nextAction: 'wait_for_inventory' },
      },
    };
    expect(await ids('这家应该已经招满了', { toolCalls: [noMatchTool] })).toContain(
      'unsupported_store_status_speculation',
    );
    expect(await ids('这家应该已经招满了')).not.toContain('unsupported_store_status_speculation');
    expect(
      await ids('这家应该已经招满了', {
        toolCalls: [
          {
            ...noMatchTool,
            result: {
              ...noMatchTool.result,
              noMatchScript: { nextAction: 'group_handoff_complete' },
            },
          },
        ],
      }),
    ).not.toContain('unsupported_store_status_speculation');
    // 品牌不在合作目录：我们连该品牌岗位数据都没有，更无从断言门店经营状态
    expect(
      await ids('这家应该已经招满了', {
        toolCalls: [
          {
            ...noMatchTool,
            result: {
              errorType: 'job_list.no_results',
              brandNotPartneredScript: { nextAction: 'brand_not_partnered' },
            },
          },
        ],
      }),
    ).toContain('unsupported_store_status_speculation');
  });

  /**
   * 生产 trace batch_6ab08de9ce406a6aee94a9cc_1790221554581（2026-09-24）：precheck 查不到岗位详情后，
   * 下一轮回复编出"招聘名额已经满了"——旧词表只认"招满"，名额/满员形态漏判，且只看 job_list。
   */
  describe('precheck 查不到岗位详情时的名额/招满猜测', () => {
    const precheckCall = (errorType: string) => ({
      toolName: 'duliday_interview_precheck',
      status: 'error',
      result: { success: false, errorType, _replyInstruction: '...' },
    });

    it.each([
      ['招聘名额已经满了', 'precheck.job_not_found'],
      ['这家名额满了，我给你看看别的', 'precheck.job_not_found'],
      ['这家名额都满了', 'precheck.booked_job_unverifiable'],
      ['门店那边已经满员了', 'precheck.booked_job_unverifiable'],
      ['应该已经招满了', 'precheck.booked_job_unverifiable'],
    ])('「%s」+ %s → repair', async (reply, errorType) => {
      const hit = (
        await check(reply, { toolCalls: [precheckCall(errorType)] })
      ).contradictions.find((item) => item.ruleId === 'unsupported_store_status_speculation');
      expect(hit?.action).toBe('repair');
    });

    it('名额词形也覆盖 job_list 无匹配回执', async () => {
      expect(
        await ids('名额已经满了', {
          toolCalls: [
            {
              toolName: 'duliday_job_list',
              status: 'empty',
              result: {
                errorType: 'job_list.no_results',
                noMatchScript: { nextAction: 'wait_for_inventory' },
              },
            },
          ],
        }),
      ).toContain('unsupported_store_status_speculation');
    });

    it('本轮报名接口真实回了名额上限 → 是工具事实，豁免', async () => {
      expect(
        await ids('这家名额已经满了，我帮你换一家', {
          toolCalls: [
            precheckCall('precheck.job_not_found'),
            {
              toolName: 'duliday_interview_booking',
              status: 'error',
              result: {
                success: false,
                errorType: 'booking.rejected',
                apiMessage: '该岗位报名人数已达上限',
              },
            },
          ],
        }),
      ).not.toContain('unsupported_store_status_speculation');
    });

    it('没有查不到/无匹配工具事实、或只说中性的"排不上"时不判', async () => {
      expect(await ids('招聘名额已经满了')).not.toContain('unsupported_store_status_speculation');
      expect(
        await ids('名额已经满了', {
          toolCalls: [{ toolName: 'duliday_interview_precheck', status: 'ok', result: {} }],
        }),
      ).not.toContain('unsupported_store_status_speculation');
      expect(
        await ids('这家目前排不上了', { toolCalls: [precheckCall('precheck.job_not_found')] }),
      ).not.toContain('unsupported_store_status_speculation');
      expect(
        await ids('名额不会满的，放心', { toolCalls: [precheckCall('precheck.job_not_found')] }),
      ).not.toContain('unsupported_store_status_speculation');
    });
  });

  /**
   * 2026-10-15 发版前评审（#1397）：词表会把否认/安抚句与正反问判成断言。同句紧贴的否定或安抚前缀、
   * 「满不满」类正反问跳过；猜测性设问与同句另有未否认的断言仍命中。
   */
  describe('门店状态推测的否定句与正反问', () => {
    const precheckNotFound = {
      toolName: 'duliday_interview_precheck',
      status: 'error',
      result: { success: false, errorType: 'precheck.job_not_found', _replyInstruction: '...' },
    };

    it.each([
      '这家没有招满，只是岗位详情暂时没查到',
      '不是名额满了，是系统这会儿查不到这个岗位',
      '还没招够人呢，我再帮你确认下',
      '别担心，门店并没有关店',
      '不用担心招满，我先帮你问问',
      '名额满不满我帮你问下门店',
      '招满没招满我得跟门店确认下',
      '有没有招满我帮你问问',
    ])('「%s」不命中', async (reply) => {
      expect(await ids(reply, { toolCalls: [precheckNotFound] })).not.toContain(
        'unsupported_store_status_speculation',
      );
    });

    it.each([
      '不知道是不是已经招满了',
      '不过这家已经招满了',
      '没想到这家已经招满了',
      '不会是门店调整了吧',
      '不是名额满了，是门店装修',
    ])('「%s」仍命中', async (reply) => {
      expect(await ids(reply, { toolCalls: [precheckNotFound] })).toContain(
        'unsupported_store_status_speculation',
      );
    });
  });

  it('预约成功回执必须播报已确认日期', async () => {
    expect(
      await ids('资料齐了，这就帮你提交预约', {
        toolCalls: [
          {
            toolName: 'duliday_interview_booking',
            status: 'ok',
            result: { success: true, _confirmedInterviewTimeHuman: '8月6日（周四）14:00' },
          },
        ],
      }),
    ).toContain('booking_receipt_mismatch');
  });

  it('precheck 返回可约日期后，拦截漏掉最早日期并误报截止的回复', async () => {
    expect(
      await ids('9月4日报名已经截止了，可以选9月7日。', {
        toolCalls: [
          {
            toolName: 'duliday_interview_precheck',
            args: {},
            status: 'ok',
            result: {
              success: true,
              nextAction: 'select_interview_time',
              interview: {
                bookableSlots: [
                  {
                    date: '2026-09-04',
                    registrationDeadline: '2026-09-04 10:00',
                    bookingAllowed: true,
                  },
                  {
                    date: '2026-09-07',
                    registrationDeadline: '2026-09-07 10:00',
                    bookingAllowed: true,
                  },
                ],
              },
            },
          },
        ],
      }),
    ).toContain('interview_slot_availability_mismatch');
  });

  it('高置信品牌目录回指与无品牌回复矛盾时命中', async () => {
    expect(
      await ids('暂时没找到这个品牌的在招岗位', {
        toolCalls: [
          {
            toolName: 'duliday_job_list',
            result: {
              queryMeta: {
                brand: { fuzzySuggestions: [{ brandName: '成都你六姐', score: 0.91 }] },
              },
            },
          },
        ],
      }),
    ).toContain('brand_alias_fuzzy_match_ignored');
  });

  it.each([
    '这个岗位一般每周排五天，具体看门店安排',
    '这家岗位选择很多，你可以先看看',
    '稍后有合适岗位我再告诉你',
    '我理解你对前两次推荐不满意',
  ])('开放语义不再由输出规则判断：%s', async (replyText) => {
    expect((await check(replyText)).contradictions).toEqual([]);
  });

  it('只允许现有 runtime override 把命中降为 observe 或关闭', async () => {
    semantic.assess.mockResolvedValue({ status: 'ok', scores: { quota_promise: 0.9 } });
    const observed = await check('名额放心，我已经帮你留好了', {
      hardRuleOverrides: { quota_promise: 'observe' },
    });
    expect(observed.contradictions[0]).toEqual(
      expect.objectContaining({
        ruleId: 'quota_promise',
        action: 'observe',
        currentReplySendable: true,
        allowFailOpen: true,
      }),
    );

    const disabled = await check('名额放心，我已经帮你留好了', {
      hardRuleOverrides: { quota_promise: 'off' },
    });
    expect(disabled.contradictions).toEqual([]);
    expect(disabled.overrideHits).toEqual([{ ruleId: 'quota_promise', mode: 'off' }]);
  });

  it.each([
    ['[NO_REPLY]', 'invalid_model_output'],
    ['调用 duliday_job_list', 'internal_output_leak'],
    ['（本轮为真人沟通，AI 保持静默，不插入回复）', 'meta_narration_reply'],
    ['这家不招外地户籍', 'discriminatory_screening_leak'],
    ['方便问下你老家是哪里？', 'sensitive_origin_probe'],
    ['名额放心，我已经帮你留好了', 'quota_promise'],
  ])('实际命中 %s 保留 %s 的 P0 与禁止 fail-open 约束', async (replyText, expectedRuleId) => {
    semantic.assess.mockResolvedValue({ status: 'ok', scores: { [expectedRuleId]: 0.9 } });
    const result = await check(replyText, { silent: false });
    expect(result.contradictions.find((rule) => rule.ruleId === expectedRuleId)).toMatchObject({
      action: 'repair',
      severity: 'P0',
      allowFailOpen: false,
      currentReplySendable: false,
      repairMode: 'rewrite',
    });
    expect(alertNotifier.sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'output_guardrail_p0_intercepted' }),
    );
  });

  it('observe/off 覆盖继续抑制 P0 告警且不修改目录默认策略', async () => {
    semantic.assess.mockResolvedValue({ status: 'ok', scores: { quota_promise: 0.9 } });
    const text = '名额放心，我已经帮你留好了';
    for (const mode of ['observe', 'off']) {
      await check(text, { silent: false, hardRuleOverrides: { quota_promise: mode } });
    }
    expect(alertNotifier.sendAlert).not.toHaveBeenCalled();
    expect((await check(text)).contradictions[0]).toMatchObject({
      action: 'repair',
      allowFailOpen: false,
    });
  });

  it('纯 replan 命中仍不新增 P0 告警', async () => {
    const result = await check('我帮你查了下，时薪25元', { silent: false });
    expect(result.contradictions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ruleId: 'job_query_claim_without_query', action: 'replan' }),
      ]),
    );
    expect(alertNotifier.sendAlert).not.toHaveBeenCalled();
  });
});
