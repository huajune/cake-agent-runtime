import {
  SemanticRiskScreenService,
  SEMANTIC_SCREEN_QUESTIONS,
} from '@agent/guardrail/input/handoff/jev-screen.service';
import { SemanticRiskConfig } from '@agent/guardrail/input/handoff/config';
import { InputGuardrailService } from '@agent/guardrail/input/input-guard.service';
import { SEMANTIC_RISK_QUESTIONS } from '@agent/guardrail/input/handoff/risks';
import { INPUT_RISK_TYPES } from '@shared-types/guardrail.contract';
import { TYPESAFE_ERROR_KIND, TypesafeRequestError } from '@infra/typesafe/typesafe.types';

describe('SemanticRiskScreenService', () => {
  const client = {
    isConfigured: jest.fn(),
    systemOne: jest.fn(),
  };

  const scores = (overrides: Record<string, number> = {}) => ({
    abuse: 0.02,
    complaint_risk: 0.02,
    interview_result_inquiry: 0.02,
    human_handoff_request: 0.02,
    disability_disclosure: 0.02,
    prompt_injection: 0.02,
    ...overrides,
  });

  const create = (overrides: Partial<SemanticRiskConfig> = {}) =>
    new SemanticRiskScreenService(client as never, { ...new SemanticRiskConfig(), ...overrides });

  beforeEach(() => {
    jest.clearAllMocks();
    client.isConfigured.mockReturnValue(true);
    client.systemOne.mockResolvedValue({
      model: 'jev-1.14.0',
      nouls: scores(),
      latencyMs: 300,
      inputTokens: 800,
    });
  });

  describe('mode and calibration defaults', () => {
    it('enforces by default when the API key is configured', () => {
      const service = create();
      expect(service.mode).toBe('enforce');
      expect(service.model).toBe('jev-1.14.0');
      expect(service.threshold).toBe(0.7);
    });

    it.each(['enforce', 'shadow'] as const)(
      'records missing credentials without a request in %s mode',
      async (mode) => {
        client.isConfigured.mockReturnValue(false);
        const screen = create({ mode });
        expect(screen.mode).toBe(mode);
        await expect(screen.screen({ scanContent: '找真人' })).resolves.toEqual({
          status: 'failed',
          errorKind: 'unconfigured',
          latencyMs: 0,
        });
        expect(client.systemOne).not.toHaveBeenCalled();
      },
    );

    it('supports the off and shadow modes selected in code', () => {
      expect(create({ mode: 'off' }).mode).toBe('off');
      expect(create({ mode: 'shadow' }).mode).toBe('shadow');
    });
  });

  it('asks one Noul per input risk type plus an observe-only injection question', () => {
    expect(Object.keys(SEMANTIC_RISK_QUESTIONS)).toEqual(INPUT_RISK_TYPES);
    expect(Object.keys(SEMANTIC_SCREEN_QUESTIONS)).toEqual([
      ...INPUT_RISK_TYPES,
      'prompt_injection',
    ]);
    for (const question of Object.values(SEMANTIC_SCREEN_QUESTIONS)) {
      expect(question.criteria?.true.trim()).toBeTruthy();
      expect(question.criteria?.false.trim()).toBeTruthy();
    }
  });

  it('sends only the candidate-authored text with phone numbers and nickname redacted', async () => {
    const service = create();
    await service.screen({
      scanContent: '[引用 招募经理：面试没通过] 我是张小明，电话13812345678，转人工',
      contactName: '张小明',
    });

    const [request, timeoutMs] = client.systemOne.mock.calls[0];
    expect(timeoutMs).toBe(1500);
    expect(request.model).toBe('jev-1.14.0');
    expect(request.questions).toBe(SEMANTIC_SCREEN_QUESTIONS);
    const message = request.state.candidate_message as string;
    expect(message).not.toContain('面试没通过');
    expect(message).not.toContain('13812345678');
    expect(message).not.toContain('张小明');
    expect(message).toContain('[候选人]');
    expect(message).toContain('转人工');
  });

  it('skips the call when nothing candidate-authored remains', async () => {
    const service = create();
    await expect(service.screen({ scanContent: '[引用 经理：好的]  ' })).resolves.toEqual({
      status: 'skipped',
    });
    expect(client.systemOne).not.toHaveBeenCalled();
  });

  it('redacts a one-character nickname and formatted mobile numbers before sending', async () => {
    await create().screen({
      scanContent: '我是岚，电话＋８６１３８１２３４５６７８，也可拨 139 1234-5678。',
      contactName: '岚',
    });
    const [request] = client.systemOne.mock.calls[0];
    expect(request.state.candidate_message).toBe('我是[候选人]，电话[手机号]，也可拨 [手机号]。');
  });

  it('redacts personal details before sending an inbound risk check', async () => {
    await create().screen({
      scanContent:
        '请转人工。邮箱 tester@example.org，身份证 123456789012345678，微信号：demo-user。',
    });
    const [request] = client.systemOne.mock.calls[0];
    expect(request.state.candidate_message).toBe(
      '请转人工。邮箱 [邮箱]，身份证 [18位证件号码]，微信号：[已隐藏]。',
    );
  });

  it('sends both lines of the current turn and acts on the request to speak to a recruiter', async () => {
    client.systemOne.mockResolvedValue({
      model: 'jev-1.14.0',
      nouls: scores({ human_handoff_request: 0.97 }),
      latencyMs: 280,
    });
    const tracer = { emit: jest.fn() };
    const guard = new InputGuardrailService(create(), tracer as never);
    const scanContent = '岗位介绍看了。\n想直接跟招聘的同事聊聊。';
    const result = await guard.evaluate({
      corpId: 'c',
      chatId: 's',
      userId: 'u',
      pauseTargetId: 's',
      scanContent,
    });
    expect(result).toMatchObject({
      decision: 'handoff',
      riskType: 'human_handoff_request',
      sideEffects: [expect.objectContaining({ source: 'semantic_intercept' })],
    });
    expect(client.systemOne).toHaveBeenCalledTimes(1);
    expect(client.systemOne.mock.calls[0][0].state.candidate_message).toBe(scanContent);
    expect(tracer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ok',
        decisionSource: 'semantic',
        finalRiskType: 'human_handoff_request',
      }),
    );
  });

  it('returns no risk when every risk score is below the threshold, ignoring injection', async () => {
    client.systemOne.mockResolvedValue({
      model: 'jev-1.14.0',
      nouls: scores({ interview_result_inquiry: 0.56, prompt_injection: 0.95 }),
      latencyMs: 280,
    });
    await expect(create().screen({ scanContent: '等了好久都没人回我' })).resolves.toMatchObject({
      status: 'ok',
      riskType: null,
      riskScore: null,
      scores: expect.objectContaining({ prompt_injection: 0.95 }),
    });
  });

  it('picks the highest qualifying risk and breaks ties by catalog priority', async () => {
    client.systemOne.mockResolvedValueOnce({
      model: 'jev-1.14.0',
      nouls: scores({ abuse: 0.86, complaint_risk: 0.97 }),
      latencyMs: 300,
    });
    await expect(create().screen({ scanContent: '你们是骗子吧' })).resolves.toMatchObject({
      riskType: 'complaint_risk',
      riskScore: 0.97,
    });

    client.systemOne.mockResolvedValueOnce({
      model: 'jev-1.14.0',
      nouls: scores({ abuse: 0.9, complaint_risk: 0.9 }),
      latencyMs: 300,
    });
    await expect(create().screen({ scanContent: '骗子，滚' })).resolves.toMatchObject({
      riskType: 'abuse',
    });
  });

  it('honours a configured threshold', async () => {
    client.systemOne.mockResolvedValue({
      model: 'jev-1.14.0',
      nouls: scores({ human_handoff_request: 0.8 }),
      latencyMs: 300,
    });
    const strict = create({ threshold: 0.9 });
    await expect(strict.screen({ scanContent: '叫你们领导来' })).resolves.toMatchObject({
      riskType: null,
    });
  });

  it('hands a mismatched model response back to the loop', async () => {
    client.systemOne.mockResolvedValue({
      model: 'unexpected',
      nouls: scores({ abuse: 1 }),
      latencyMs: 20,
    });
    await expect(create().screen({ scanContent: '你好' })).resolves.toMatchObject({
      status: 'failed',
      errorKind: 'invalid_response',
    });
  });

  it('never throws: client failures become failed outcomes with the error kind', async () => {
    client.systemOne.mockRejectedValue(
      new TypesafeRequestError(TYPESAFE_ERROR_KIND.TIMEOUT, 'timeout'),
    );
    await expect(create().screen({ scanContent: '转人工' })).resolves.toEqual({
      status: 'failed',
      errorKind: 'timeout',
      latencyMs: expect.any(Number),
    });

    client.systemOne.mockRejectedValue(new Error('boom'));
    await expect(create().screen({ scanContent: '转人工' })).resolves.toMatchObject({
      status: 'failed',
      errorKind: 'network',
    });
  });
});
