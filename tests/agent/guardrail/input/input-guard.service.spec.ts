import { InputGuardrailService } from '@agent/guardrail/input/input-guard.service';

describe('InputGuardrailService', () => {
  const riskIntercept = {
    evaluate: jest.fn(),
  };

  let service: InputGuardrailService;

  beforeEach(() => {
    jest.clearAllMocks();
    riskIntercept.evaluate.mockResolvedValue({ hit: false });
    service = new InputGuardrailService(riskIntercept as never);
  });

  it('returns pass when input risk guard passes', async () => {
    await expect(
      service.evaluate({
        corpId: 'corp-1',
        chatId: 'chat-1',
        userId: 'user-1',
        pauseTargetId: 'chat-1',
        scanContent: '你好',
      }),
    ).resolves.toEqual({ decision: 'pass' });

    expect(riskIntercept.evaluate).toHaveBeenCalledWith({
      corpId: 'corp-1',
      chatId: 'chat-1',
      userId: 'user-1',
      pauseTargetId: 'chat-1',
      scanContent: '你好',
    });
  });

  it('returns handoff decision when high-confidence input risk hits', async () => {
    riskIntercept.evaluate.mockResolvedValue({
      hit: true,
      riskType: 'complaint_risk',
      label: '投诉/举报风险',
      reason: '命中关键词：投诉',
      sideEffect: {
        kind: 'conversation_risk',
        source: 'regex_intercept',
        riskType: 'complaint_risk',
        riskLabel: '投诉/举报风险',
        summary: '候选人出现明确投诉、举报或欺骗风险表达',
        reason: '命中关键词：投诉',
      },
    });

    await expect(
      service.evaluate({
        corpId: 'corp-1',
        chatId: 'chat-1',
        userId: 'user-1',
        pauseTargetId: 'chat-1',
        scanContent: '我要投诉',
      }),
    ).resolves.toEqual({
      decision: 'handoff',
      source: 'input_risk',
      disposition: 'side_effects',
      reasonCode: 'complaint_risk',
      riskType: 'complaint_risk',
      riskLabel: '投诉/举报风险',
      reason: '命中关键词：投诉',
      inspectedText: '我要投诉',
      sideEffects: [
        expect.objectContaining({
          kind: 'conversation_risk',
          source: 'regex_intercept',
          riskType: 'complaint_risk',
        }),
      ],
    });
  });

  it('keeps precheckInputRisk compatibility for existing callers', async () => {
    riskIntercept.evaluate.mockResolvedValue({
      hit: true,
      riskType: 'abuse',
      label: '辱骂/攻击',
      reason: '命中关键词：滚',
    });

    await expect(
      service.precheckInputRisk({
        corpId: 'corp-1',
        chatId: 'chat-1',
        userId: 'user-1',
        pauseTargetId: 'chat-1',
        scanContent: '滚',
      }),
    ).resolves.toEqual({
      hit: true,
      riskType: 'abuse',
      label: '辱骂/攻击',
      reason: '命中关键词：滚',
    });
  });

  describe('semantic screen modes (INPUT_SEMANTIC_GUARD_MODE)', () => {
    const input = {
      corpId: 'corp-1',
      chatId: 'chat-1',
      userId: 'user-1',
      pauseTargetId: 'chat-1',
      scanContent: ' 能不能让真人跟我聊 ',
    };
    const keywordHit = {
      hit: true,
      riskType: 'abuse',
      label: '辱骂/攻击',
      reason: '命中关键词：妈的',
      sideEffect: {
        kind: 'conversation_risk',
        source: 'regex_intercept',
        riskType: 'abuse',
        riskLabel: '辱骂/攻击',
        summary: '候选人出现明显辱骂或攻击性表达',
        reason: '命中关键词：妈的',
        currentMessageContent: '我妈的身份证能用吗',
      },
    };
    const okOutcome = (riskType: string | null, riskScore: number | null = null) => ({
      status: 'ok' as const,
      model: 'jev-1.14.0',
      latencyMs: 310,
      scores: { abuse: 0.02, human_handoff_request: riskScore ?? 0.02, prompt_injection: 0.1 },
      riskType,
      riskScore,
    });

    const screen = { mode: 'off', model: 'jev-1.14.0', threshold: 0.7, screen: jest.fn() };
    const tracer = { emit: jest.fn() };

    const build = (mode: string) => {
      screen.mode = mode;
      return new InputGuardrailService(riskIntercept as never, screen as never, tracer as never);
    };

    beforeEach(() => {
      screen.screen.mockReset();
      tracer.emit.mockReset();
    });

    it('off: never calls the semantic screen', async () => {
      riskIntercept.evaluate.mockResolvedValue(keywordHit);
      await expect(build('off').evaluateInputRisk(input)).resolves.toBe(keywordHit);
      expect(screen.screen).not.toHaveBeenCalled();
      expect(tracer.emit).not.toHaveBeenCalled();
    });

    it('shadow: keyword decides immediately; semantic scores are only recorded', async () => {
      riskIntercept.evaluate.mockResolvedValue({ hit: false });
      let release!: (value: unknown) => void;
      screen.screen.mockReturnValue(new Promise((resolve) => (release = resolve)));

      await expect(build('shadow').evaluateInputRisk(input)).resolves.toEqual({ hit: false });
      expect(tracer.emit).not.toHaveBeenCalled();

      release(okOutcome('human_handoff_request', 0.98));
      await new Promise((resolve) => setImmediate(resolve));
      expect(tracer.emit).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'inbound_semantic_screen',
          mode: 'shadow',
          status: 'ok',
          decisionSource: 'keyword',
          semanticRiskType: 'human_handoff_request',
          keywordRiskType: null,
          finalRiskType: null,
          threshold: 0.7,
        }),
      );
      const event = tracer.emit.mock.calls[0][0];
      expect(JSON.stringify(event)).not.toContain('真人');
    });

    it('enforce: a semantic hit hands off with a semantic_intercept side effect', async () => {
      riskIntercept.evaluate.mockResolvedValue({ hit: false });
      screen.screen.mockResolvedValue(okOutcome('human_handoff_request', 0.98));

      const decision = await build('enforce').evaluate(input);

      expect(decision).toEqual({
        decision: 'handoff',
        source: 'input_risk',
        disposition: 'side_effects',
        reasonCode: 'human_handoff_request',
        riskType: 'human_handoff_request',
        riskLabel: '候选人主动要求人工',
        reason: '语义判定命中：候选人主动要求人工 0.98（jev-1.14.0）',
        inspectedText: input.scanContent,
        sideEffects: [
          expect.objectContaining({
            kind: 'conversation_risk',
            source: 'semantic_intercept',
            riskType: 'human_handoff_request',
            currentMessageContent: '能不能让真人跟我聊',
          }),
        ],
      });
      expect(tracer.emit).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'enforce',
          decisionSource: 'semantic',
          keywordRiskType: null,
          finalRiskType: 'human_handoff_request',
        }),
      );
    });

    it('enforce: a semantic pass overrides a keyword false positive', async () => {
      riskIntercept.evaluate.mockResolvedValue(keywordHit);
      screen.screen.mockResolvedValue(okOutcome(null));

      await expect(build('enforce').evaluate(input)).resolves.toEqual({ decision: 'pass' });
      expect(tracer.emit).toHaveBeenCalledWith(
        expect.objectContaining({
          decisionSource: 'semantic',
          keywordRiskType: 'abuse',
          finalRiskType: null,
        }),
      );
    });

    it('enforce: falls back to the keyword decision when the screen fails', async () => {
      riskIntercept.evaluate.mockResolvedValue(keywordHit);
      screen.screen.mockResolvedValue({ status: 'failed', errorKind: 'timeout', latencyMs: 1500 });

      await expect(build('enforce').evaluateInputRisk(input)).resolves.toBe(keywordHit);
      expect(tracer.emit).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'failed',
          decisionSource: 'keyword_fallback',
          errorKind: 'timeout',
          finalRiskType: 'abuse',
        }),
      );
    });

    it('enforce: keeps the keyword decision when nothing is left to screen', async () => {
      riskIntercept.evaluate.mockResolvedValue({ hit: false });
      screen.screen.mockResolvedValue({ status: 'skipped' });

      await expect(build('enforce').evaluateInputRisk(input)).resolves.toEqual({ hit: false });
      expect(tracer.emit).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'skipped', decisionSource: 'keyword' }),
      );
    });
  });
});
