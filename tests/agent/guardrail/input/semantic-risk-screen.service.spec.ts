import { SemanticRiskScreenService } from '@agent/guardrail/input/semantic-risk-screen.service';
import {
  SEMANTIC_RISK_QUESTIONS,
  SEMANTIC_SCREEN_QUESTIONS,
} from '@agent/guardrail/input/semantic-risk-questions';
import { INPUT_RISK_TYPES } from '@shared-types/guardrail.contract';
import { TYPESAFE_ERROR_KIND, TypesafeRequestError } from '@infra/typesafe/typesafe.types';

describe('SemanticRiskScreenService', () => {
  const client = {
    isConfigured: jest.fn(),
    systemOne: jest.fn(),
  };

  const configWith = (env: Record<string, unknown>) => ({
    get: jest.fn((key: string, fallback?: unknown) => (key in env ? env[key] : fallback)),
  });

  const scores = (overrides: Record<string, number> = {}) => ({
    abuse: 0.02,
    complaint_risk: 0.02,
    interview_result_inquiry: 0.02,
    human_handoff_request: 0.02,
    disability_disclosure: 0.02,
    prompt_injection: 0.02,
    ...overrides,
  });

  const create = (env: Record<string, unknown> = { INPUT_SEMANTIC_GUARD_MODE: 'enforce' }) =>
    new SemanticRiskScreenService(configWith(env) as never, client as never);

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
    it('defaults to off with the calibrated model, threshold and budget', () => {
      const service = create({});
      expect(service.mode).toBe('off');
      expect(service.model).toBe('jev-1.14.0');
      expect(service.threshold).toBe(0.7);
    });

    it('falls back to off when a non-off mode is set without an API key', () => {
      client.isConfigured.mockReturnValue(false);
      expect(create({ INPUT_SEMANTIC_GUARD_MODE: 'enforce' }).mode).toBe('off');
    });

    it('accepts shadow / enforce case-insensitively and rejects unknown values as off', () => {
      expect(create({ INPUT_SEMANTIC_GUARD_MODE: 'Shadow' }).mode).toBe('shadow');
      expect(create({ INPUT_SEMANTIC_GUARD_MODE: 'enforce' }).mode).toBe('enforce');
      expect(create({ INPUT_SEMANTIC_GUARD_MODE: 'on' }).mode).toBe('off');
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
    const service = create({
      INPUT_SEMANTIC_GUARD_MODE: 'enforce',
      INPUT_SEMANTIC_GUARD_TIMEOUT_MS: '1200',
    });
    await service.screen({
      scanContent: '[引用 招募经理：面试没通过] 我是张小明，电话13812345678，转人工',
      contactName: '张小明',
    });

    const [request, timeoutMs] = client.systemOne.mock.calls[0];
    expect(timeoutMs).toBe(1200);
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

  it('truncates very long merged messages before sending', async () => {
    const service = create();
    await service.screen({ scanContent: '好'.repeat(5_000) });
    expect(client.systemOne.mock.calls[0][0].state.candidate_message).toHaveLength(1_000);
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
    const strict = create({
      INPUT_SEMANTIC_GUARD_MODE: 'enforce',
      INPUT_SEMANTIC_GUARD_THRESHOLD: 0.9,
    });
    await expect(strict.screen({ scanContent: '叫你们领导来' })).resolves.toMatchObject({
      riskType: null,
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
