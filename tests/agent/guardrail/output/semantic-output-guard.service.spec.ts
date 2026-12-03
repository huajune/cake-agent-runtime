import { SemanticOutputGuardService } from '@agent/guardrail/output/semantic-output-guard.service';
import { HardRulesService } from '@agent/guardrail/output/rules/hard-rules.service';
import {
  OUTPUT_SEMANTIC_RULE_IDS,
  OUTPUT_SEMANTIC_SETTINGS,
} from '@agent/guardrail/output/rules/semantic-output.rule';
import { TypesafeRequestError, TYPESAFE_ERROR_KIND } from '@infra/typesafe/typesafe.types';
import type { AgentToolCall } from '@shared-types/agent-telemetry.types';

describe('出站 Jev 三项 P0 判定', () => {
  const score = jest.fn();
  const alerts = { sendAlert: jest.fn().mockResolvedValue(true) };
  const semantic = new SemanticOutputGuardService({ systemOne: score } as never);
  const rules = new HardRulesService(alerts as never, semantic);
  const low = {
    discriminatory_screening_leak: 0.1,
    sensitive_origin_probe: 0.1,
    quota_promise: 0.1,
  };
  const replyText = '这个岗位不分户籍，也没法帮你留名额。';
  const base = { replyText, toolCalls: [], silent: true };
  const precheck = {
    toolName: 'duliday_interview_precheck',
    args: { private: '工具入参' },
    status: 'ok',
    result: {
      success: true,
      bookingChecklist: {
        requiredFields: ['籍贯', '姓名'],
        templateText: '请如实填写\n籍贯：\n姓名：合成姓名',
      },
    },
  } satisfies AgentToolCall;

  beforeEach(() => {
    jest.clearAllMocks();
    score.mockResolvedValue({ model: OUTPUT_SEMANTIC_SETTINGS.model, nouls: low });
  });

  it('每份草稿只发一次三题请求，剔除真实表单字段、昵称和手机号，保留额外提问', async () => {
    const text =
      '测试昵称，请如实填写\n籍贯：\n姓名：合成姓名\n你从小算哪儿人？我留的号码是１３９-００１３-９０００。';
    await rules.check({
      ...base,
      replyText: text,
      toolCalls: [precheck],
      contactName: '测试昵称',
      userMessage: '未向第三方分享的候选人原话',
    });
    expect(score).toHaveBeenCalledTimes(1);
    const [request, budget] = score.mock.calls[0];
    expect(request.state).toEqual({
      replyText: '[候选人]，请如实填写\n你从小算哪儿人？我留的号码是[手机号]。',
    });
    expect(Object.keys(request.questions).sort()).toEqual([...OUTPUT_SEMANTIC_RULE_IDS].sort());
    expect(request.model).toBe('jev-1.14.0');
    expect(budget).toBe(1500);
    for (const calls of [[], [{ ...precheck, status: 'error' as const }]]) {
      await semantic.assess('籍贯：', calls);
      expect(score.mock.lastCall[0].state).toEqual({ replyText: '籍贯：' });
    }
    score.mockClear();
    await semantic.assess('籍贯：', [precheck]);
    expect(score).not.toHaveBeenCalled();
  });

  it('旧词形不能独立触发守卫，达到阈值的两项分别进入同一份修复决定', async () => {
    const oldTerms = '这家不招外地户籍，你老家是哪里？名额我已经帮你留好了。';
    expect((await rules.check({ ...base, replyText: oldTerms })).contradictions).toEqual([]);
    score.mockResolvedValueOnce({
      model: 'jev-1.14.0',
      nouls: {
        discriminatory_screening_leak: 0.7,
        sensitive_origin_probe: 0.6999,
        quota_promise: 0.95,
      },
    });
    const result = await rules.check(base);
    expect(result.contradictions.map((r) => r.ruleId)).toEqual([
      'discriminatory_screening_leak',
      'quota_promise',
    ]);
    expect(result.contradictions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ severity: 'P0', action: 'repair', allowFailOpen: false }),
      ]),
    );
  });

  it.each([
    TYPESAFE_ERROR_KIND.UNCONFIGURED,
    TYPESAFE_ERROR_KIND.TIMEOUT,
    TYPESAFE_ERROR_KIND.HTTP,
    TYPESAFE_ERROR_KIND.INVALID_RESPONSE,
  ])('无法判定时保留错误 %s，与业务命中分开', async (kind) => {
    score.mockRejectedValueOnce(new TypesafeRequestError(kind, 'synthetic'));
    expect(await rules.check(base)).toEqual({
      hit: false,
      contradictions: [],
      semanticUnavailable: kind,
    });
  });

  it('拒绝版本漂移，三项都降档时不因服务故障阻断，全关或已截获内部正文时直接跳过请求', async () => {
    score.mockResolvedValueOnce({ model: 'unexpected', nouls: low });
    expect((await rules.check(base)).semanticUnavailable).toBe('invalid_response');
    score.mockRejectedValueOnce(new TypesafeRequestError('timeout', 'test'));
    const observed = await rules.check({
      ...base,
      hardRuleOverrides: {
        quota_promise: 'observe',
        sensitive_origin_probe: 'off',
        discriminatory_screening_leak: 'off',
      },
    });
    expect(observed.semanticUnavailable).toBeUndefined();
    score.mockClear();
    await rules.check({
      ...base,
      hardRuleOverrides: {
        quota_promise: 'off',
        sensitive_origin_probe: 'off',
        discriminatory_screening_leak: 'off',
      },
    });
    const withheld = await rules.check({ ...base, replyText: '调用 duliday_job_list' });
    expect(withheld.contradictions.map((r) => r.ruleId)).toContain('internal_output_leak');
    expect(score).not.toHaveBeenCalled();
  });
});
