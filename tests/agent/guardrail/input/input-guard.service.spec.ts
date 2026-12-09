import { InputGuardrailService } from '@agent/guardrail/input/input-guard.service';
import type { InputSemanticGuardMode } from '@shared-types/guardrail.contract';

describe('InputGuardrailService', () => {
  const screen = {
    mode: 'enforce' as InputSemanticGuardMode,
    model: 'jev-1.14.0',
    threshold: 0.7,
    screen: jest.fn(),
  };
  const tracer = { emit: jest.fn() };
  const guard = new InputGuardrailService(screen as never, tracer as never);
  const request = (scanContent: string) => ({
    corpId: 'c',
    chatId: 's',
    userId: 'u',
    pauseTargetId: 's',
    scanContent,
  });
  const scored = (hit: boolean) => ({
    status: 'ok',
    model: screen.model,
    latencyMs: 200,
    scores: { human_handoff_request: hit ? 0.98 : 0.1 },
    riskType: hit ? 'human_handoff_request' : null,
    riskScore: hit ? 0.98 : null,
  });

  beforeEach(() => {
    screen.mode = 'enforce';
    screen.screen.mockReset();
    tracer.emit.mockClear();
  });

  it('hands off a semantic hit through each public entry point', async () => {
    screen.screen.mockResolvedValue(scored(true));
    const input = request(' 能不能让真人跟我聊 ');
    const decision = await guard.evaluate(input);
    expect(decision).toMatchObject({
      decision: 'handoff',
      reasonCode: 'human_handoff_request',
      inspectedText: input.scanContent,
      sideEffects: [
        {
          kind: 'conversation_risk',
          source: 'semantic_intercept',
          currentMessageContent: '能不能让真人跟我聊',
        },
      ],
    });
    expect(screen.screen).toHaveBeenCalledTimes(1);
    expect(tracer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        decisionSource: 'semantic',
        finalRiskType: 'human_handoff_request',
      }),
    );
    await expect(guard.precheckInputRisk(input)).resolves.toMatchObject({
      hit: true,
      riskType: 'human_handoff_request',
    });
  });

  it.each([
    '傻逼',
    '我要投诉',
    '我的面试结果出来了吗',
    '我要转人工',
    '我是听障人士',
    '我妈的身份证能用吗',
  ])('a low Jev score forwards the original turn to the loop: %s', async (message) => {
    screen.screen.mockResolvedValue(scored(false));
    await expect(guard.evaluate(request(message))).resolves.toEqual({ decision: 'pass' });
    const event = tracer.emit.mock.calls[0][0];
    expect(event).toMatchObject({
      status: 'ok',
      decisionSource: 'agent_loop',
      finalRiskType: null,
    });
    expect(event).not.toHaveProperty('keywordRiskType');
    expect(JSON.stringify(event)).not.toContain(message);
  });

  it.each(['timeout', 'unconfigured', 'network', 'http', 'invalid_response'])(
    'delegates a %s to the loop, including for former keyword hits',
    async (errorKind) => {
      screen.screen.mockResolvedValue({ status: 'failed', errorKind, latencyMs: 200 });
      await expect(guard.precheckInputRisk(request('我要投诉，你们都是骗子'))).resolves.toEqual({
        hit: false,
      });
      expect(tracer.emit).toHaveBeenCalledWith(
        expect.objectContaining({
          decisionSource: 'agent_loop',
          status: 'failed',
          finalRiskType: null,
          errorKind,
        }),
      );
    },
  );

  it('delegates a skipped screen to the loop', async () => {
    screen.screen.mockResolvedValue({ status: 'skipped' });
    await expect(guard.evaluate(request(''))).resolves.toEqual({ decision: 'pass' });
    expect(tracer.emit).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'skipped', decisionSource: 'agent_loop' }),
    );
  });

  it('off passes without scoring', async () => {
    screen.mode = 'off';
    await expect(guard.evaluate(request('我要投诉'))).resolves.toEqual({ decision: 'pass' });
    expect(screen.screen).not.toHaveBeenCalled();
  });

  it('shadow records even a high score without holding up the loop', async () => {
    screen.mode = 'shadow';
    let release!: (value: unknown) => void;
    screen.screen.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await expect(guard.evaluate(request('找真人'))).resolves.toEqual({ decision: 'pass' });
    expect(tracer.emit).not.toHaveBeenCalled();
    release(scored(true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(tracer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'shadow',
        decisionSource: 'agent_loop',
        semanticRiskType: 'human_handoff_request',
        finalRiskType: null,
      }),
    );
  });
});
