import { OutputGuardrailService } from '@agent/guardrail/output/output-guardrail.service';
import { detectProactiveInsurancePolicyMention } from '@agent/guardrail/output/topics/pay/insurance-policy-claims.local';
import { GUARDRAIL_ACTION } from '@shared-types/guardrail.contract';

describe('OutputGuardrailService restored sentinels', () => {
  let service: OutputGuardrailService;
  const alertNotifier = { sendAlert: jest.fn().mockResolvedValue(true) };

  beforeEach(() => {
    alertNotifier.sendAlert.mockClear();
    alertNotifier.sendAlert.mockResolvedValue(true);
    service = new OutputGuardrailService(
      {} as never,
      { assess: async () => ({ status: 'ok', scores: {} }) } as never,
      alertNotifier as never,
    );
  });

  it('只豁免真实预检模板逐行回显，另行作出的保险承诺仍需观察', async () => {
    const field = '是否有社保：在缴 / 未缴';
    const call = {
      toolName: 'duliday_interview_precheck',
      args: {},
      result: { success: true, bookingChecklist: { templateText: '请填写\n' + field } },
    };
    const detect = (text: string) =>
      detectProactiveInsurancePolicyMention(text, '怎么报名', [], [call]);
    expect(detect('请填写\n' + field)).toBeNull();
    expect(detect(field + '\n这个岗位会给你交五险一金。')?.ruleId).toBe(
      'proactive_insurance_policy_mention',
    );
    expect(detectProactiveInsurancePolicyMention(field, '怎么报名', [], [])?.ruleId).toBe(
      'proactive_insurance_policy_mention',
    );
  });
  describe('proactive insurance policy mention', () => {
    it.each([
      ['附近有什么岗位？', 'proactive_insurance_policy_mention'],
      ['这个岗位有公积金吗？', null],
    ])(
      'keeps housing fund disclosure tied to the candidate question: %s',
      async (userMessage, ruleId) => {
        const result = await service.evaluate({
          replyText: '这个岗位提供公积金。',
          toolCalls: [],
          chatId: 'chat-1',
          userId: 'user-1',
          userMessage,
        });
        const finding = result.contradictions.find(
          (c) => c.ruleId === 'proactive_insurance_policy_mention',
        );
        if (ruleId) expect(finding?.action).toBe(GUARDRAIL_ACTION.OBSERVE);
        else expect(finding).toBeUndefined();
      },
    );

    it('observes proactive insurance policy promise when candidate did not ask', async () => {
      const result = await service.evaluate({
        replyText: '这家早班 7:00-10:00，时薪 24 元，兼职岗位公司购买保险。',
        toolCalls: [],
        chatId: 'chat-1',
        userId: 'user-1',
        userMessage: '24',
      });

      expect(result.hit).toBe(true);
      expect(result.contradictions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ruleId: 'proactive_insurance_policy_mention',
            action: GUARDRAIL_ACTION.OBSERVE,
            currentReplySendable: true,
          }),
        ]),
      );
      expect(result.contradictions.map((c) => c.ruleId)).toContain(
        'proactive_insurance_policy_mention',
      );
    });

    it('allows insurance policy answer when candidate explicitly asked this turn', async () => {
      const result = await service.evaluate({
        replyText: '兼职岗位这里是意外险，不是五险一金，具体以门店入职通知为准。',
        toolCalls: [],
        chatId: 'chat-1',
        userId: 'user-1',
        userMessage: '兼职也有保险吗？',
      });

      expect(result.contradictions.map((c) => c.ruleId)).not.toContain(
        'proactive_insurance_policy_mention',
      );
    });

    it('allows insurance answer when candidate asked in a recent turn (跨轮豁免)', async () => {
      const result = await service.evaluate({
        replyText: '这个岗位公司不购买社保哈，是雇主责任险。',
        toolCalls: [],
        chatId: 'chat-1',
        userId: 'user-1',
        userMessage: '第一个',
        recentUserTexts: ['这个岗位交社保吗？', '第一个'],
      });

      expect(result.contradictions.map((c) => c.ruleId)).not.toContain(
        'proactive_insurance_policy_mention',
      );
    });

    it('still observes proactive insurance promise when recent turns never asked', async () => {
      const result = await service.evaluate({
        replyText: '兼职岗位公司购买保险，放心。',
        toolCalls: [],
        chatId: 'chat-1',
        userId: 'user-1',
        userMessage: '多少钱一小时',
        recentUserTexts: ['有夜班吗', '多少钱一小时'],
      });

      expect(result.contradictions.map((c) => c.ruleId)).toContain(
        'proactive_insurance_policy_mention',
      );
    });

    it('allows insurance terms in requirement context (第二职业资格预筛，上线首日青岛哈根达斯误伤)', async () => {
      const result = await service.evaluate({
        replyText:
          '青岛这边目前有两个哈根达斯的兼职岗位在招。不过这两个岗位都要求是"第二职业"，需要提供第一份工作的劳动合同和社保证明。你有交本地社保的工作吗？',
        toolCalls: [],
        chatId: 'chat-1',
        userId: 'user-1',
        userMessage: '山东青岛',
      });

      expect(result.contradictions.map((c) => c.ruleId)).not.toContain(
        'proactive_insurance_policy_mention',
      );
    });

    it('allows noun-phrase requirement line 需第一职业劳动合同及社保（守卫档案 id=80 假阳回归：第二职业岗位否则永远推不出去）', async () => {
      const result = await service.evaluate({
        replyText:
          '哈根达斯（亦庄龙湖店）- 店员，5.7km\n班次：09:00-23:00\n薪资：25 元/小时\n要求：23-30 岁，需第一职业劳动合同及社保，入职前办食品健康证\n\n这个岗位有点特殊，只要已经有正式工作想利用业余时间赚外快的（需提供第一职业的劳动合同和社保证明）。你目前有在职交社保的工作吗？',
        toolCalls: [],
        chatId: 'chat-1',
        userId: 'user-1',
        userMessage: '大兴区亦庄',
      });

      expect(result.contradictions.map((c) => c.ruleId)).not.toContain(
        'proactive_insurance_policy_mention',
      );
    });

    it('allows 要求有本地社保和劳动合同 phrasing（守卫档案 id=97 假阳回归）', async () => {
      const result = await service.evaluate({
        replyText:
          '这两个都要求有本地社保和劳动合同，你目前方便提供吗？如果暂时不符合，我再帮你看看其他普通兼职或全职岗。',
        toolCalls: [],
        chatId: 'chat-1',
        userId: 'user-1',
        userMessage: '目前在市南区',
      });

      expect(result.contradictions.map((c) => c.ruleId)).not.toContain(
        'proactive_insurance_policy_mention',
      );
    });

    it('still observes when reply mixes requirement context with a benefit promise', async () => {
      const result = await service.evaluate({
        replyText: '这个岗位需要提供社保证明。另外公司还给你买五险一金，福利很好。',
        toolCalls: [],
        chatId: 'chat-1',
        userId: 'user-1',
        userMessage: '好的',
      });

      expect(result.contradictions.map((c) => c.ruleId)).toContain(
        'proactive_insurance_policy_mention',
      );
      expect(
        result.contradictions.find((c) => c.ruleId === 'proactive_insurance_policy_mention')
          ?.action,
      ).toBe(GUARDRAIL_ACTION.OBSERVE);
    });

    it('observes 签合同+五险一金 benefit promise (bare 合同 must not trigger requirement exemption)', async () => {
      const result = await service.evaluate({
        replyText: '转正后签合同，公司给你交五险一金，福利很好。',
        toolCalls: [],
        chatId: 'chat-1',
        userId: 'user-1',
        userMessage: '好的',
      });

      expect(result.contradictions.map((c) => c.ruleId)).toContain(
        'proactive_insurance_policy_mention',
      );
      expect(
        result.contradictions.find((c) => c.ruleId === 'proactive_insurance_policy_mention')
          ?.action,
      ).toBe(GUARDRAIL_ACTION.OBSERVE);
    });

    it('observes 给你交社保 benefit promise (qualification exemption requires 你有…交…社保 question form)', async () => {
      const result = await service.evaluate({
        replyText: '放心，公司给你交社保的。',
        toolCalls: [],
        chatId: 'chat-1',
        userId: 'user-1',
        userMessage: '多少钱一小时',
      });

      expect(result.contradictions.map((c) => c.ruleId)).toContain(
        'proactive_insurance_policy_mention',
      );
      expect(
        result.contradictions.find((c) => c.ruleId === 'proactive_insurance_policy_mention')
          ?.action,
      ).toBe(GUARDRAIL_ACTION.OBSERVE);
    });
  });
});
