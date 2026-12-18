import { InputGuardrailService } from '@agent/guardrail/input/input-guard.service';
import { buildRaiseRiskAlertTool } from '@tools/raise-risk-alert.tool';
import { buildRequestHandoffTool } from '@tools/request-handoff.tool';
import { createToolContext } from '../../helpers/tool-context.fixture';
import { AgentRunnerService } from '@agent/runner/agent-runner.service';
import { TurnOutcomeInterventionService } from '@agent/runner/turn-outcome-intervention.service';
import type { GeneratorRunResult } from '@agent/generator/generator.types';
import { createTurnLedger } from '@agent/generator/preparation/turn-ledger';
import { CallerKind } from '@enums/agent.enum';
import { Test, type TestingModule } from '@nestjs/testing';
import { OutputGuardrailService } from '@agent/guardrail/output/output-guardrail.service';
import { JevEvaluatorService } from '@agent/guardrail/output/jev/evaluator.service';
import { TypesafeRequestError } from '@infra/typesafe/typesafe.types';
import { stateFor } from '../../../scripts/eval-output-semantic-guard/scenarios';
import { GuardContextService } from '@agent/guardrail/output/guard-context.service';
import { SystemConfigService } from '@biz/hosting-config/services/system-config.service';
import { MessageWindowService } from '@memory/short-term/message-window.service';
import { LongTermService } from '@memory/long-term/long-term.service';
import { SessionFactsService } from '@memory/short-term/facts.service';
import { AlertNotifierService } from '@notification/services/alert-notifier.service';

describe('AgentRunnerService.runInboundTurn', () => {
  let generator: { invoke: jest.Mock };
  let outputGuard: { check: jest.Mock };
  let inputGuard: { precheckInputRisk: jest.Mock; evaluate: jest.Mock };
  let guardrailReviews: { recordReview: jest.Mock };
  let replyRepairAgent: { repair: jest.Mock };
  let replyRepairContextProvider: { build: jest.Mock };
  let tracer: { emit: jest.Mock };
  let service: AgentRunnerService;
  const semantic = { assess: jest.fn().mockResolvedValue({ status: 'ok', scores: {} }) };
  let rulesModule: TestingModule;
  let actualOutputGuard: OutputGuardrailService;

  beforeAll(async () => {
    rulesModule = await Test.createTestingModule({
      providers: [
        OutputGuardrailService,
        GuardContextService,
        { provide: JevEvaluatorService, useValue: semantic },
        {
          provide: SystemConfigService,
          useValue: { getAgentReplyConfig: async () => ({ hardRuleOverrides: {} }) },
        },
        { provide: MessageWindowService, useValue: { readMessages: async () => [] } },
        { provide: LongTermService, useValue: { tryGetActiveBookings: async () => [] } },
        { provide: SessionFactsService, useValue: { getSessionState: async () => null } },
        { provide: AlertNotifierService, useValue: { sendAlert: async () => undefined } },
      ],
    }).compile();
    actualOutputGuard = rulesModule.get(OutputGuardrailService);
  });

  afterAll(() => rulesModule.close());

  const passDecision = {
    decision: 'pass' as const,
    riskLevel: 'low' as const,
    violations: [],
    ruleIds: [],
    blockedRuleIds: [],
    repairMode: 'rewrite' as const,
  };

  const sessionRef = { corpId: 'c1', userId: 'u1', sessionId: 's1' };

  const makeResult = (over: Partial<GeneratorRunResult>): GeneratorRunResult => ({
    text: '',
    steps: 1,
    agentSteps: [],
    toolCalls: [],
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    ...over,
  });

  beforeEach(() => {
    generator = { invoke: jest.fn() };
    outputGuard = { check: jest.fn().mockResolvedValue(passDecision) };
    inputGuard = {
      precheckInputRisk: jest.fn().mockResolvedValue({ hit: false }),
      evaluate: jest.fn().mockResolvedValue({ decision: 'pass' }),
    };
    guardrailReviews = { recordReview: jest.fn().mockResolvedValue('inserted') };
    replyRepairAgent = { repair: jest.fn().mockResolvedValue('重写后的自然回复') };
    replyRepairContextProvider = { build: jest.fn().mockResolvedValue(undefined) };
    tracer = { emit: jest.fn() };
    service = new AgentRunnerService(
      generator as never,
      outputGuard as never,
      inputGuard as never,
      guardrailReviews as never,
      replyRepairAgent as never,
      replyRepairContextProvider as never,
      undefined,
      tracer as never,
    );
  });

  it('sanitizes outbound reply text in runner outcome before any channel delivery', async () => {
    const rawText = `<think>内部推理</think>
**收到**，[表情消息] 好的


1. 身高大概多少呀？
2. 目前是暑假工还是能长期做？`;
    generator.invoke.mockResolvedValue(
      makeResult({
        text: rawText,
        responseMessages: [
          {
            role: 'assistant',
            parts: [{ type: 'text', text: rawText }],
          },
        ],
      }),
    );

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '资料发你了' },
    });

    const expected = `收到，好的

1. 身高大概多少呀？
2. 目前是暑假工还是能长期做？`;
    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe(expected);
    expect(outcome.generatedText).toBe(expected);
    expect(outcome.responseMessages?.[0]?.parts).toEqual([{ type: 'text', text: expected }]);
    expect(outcome.reply?.text).not.toContain('可以选');
    expect(outcome.reply?.text).not.toContain('<think>');
    expect(outcome.reply?.text).not.toContain('[表情消息]');
  });

  // BadCase 复核 [07]（trace batch_6accb41bce406a6aee72e009_1791805375446）：候选人对 recap 说"没问题的"，
  // 模型两次零产出；生成器空响应恢复闸不补文本而是标记转人工，Runner 不能把空正文当普通静默。
  it('turns an empty-text recovery disposition into a handoff with a dedicated side effect instead of silent skip', async () => {
    generator.invoke.mockResolvedValue(
      makeResult({
        text: '',
        recoveryDisposition: {
          outcome: 'handoff',
          reasonCode: 'empty_recovery_pending_submission',
          precheckNextAction: 'confirm_collection',
          jobId: 528963,
          reason:
            '候选人对报名资料回复了确认（"没问题的"），收资表单停在待确认复述节点，Agent 连续两次没有生成回复',
        },
      }),
    );

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '没问题的' },
      context: { messageId: 'msg-empty-recovery' },
    });

    expect(outcome.kind).toBe('handoff');
    expect(outputGuard.check).not.toHaveBeenCalled();
    expect(outcome.guardrail).toEqual(
      expect.objectContaining({
        phase: 'outbound',
        source: 'output_guardrail',
        reasonCode: 'empty_recovery_pending_submission',
        ruleBlocked: false,
      }),
    );
    expect(outcome.handoff).toEqual(
      expect.objectContaining({ source: 'output_guardrail', reasonCode: 'system_blocked' }),
    );
    expect(outcome.sideEffects).toEqual([
      expect.objectContaining({
        kind: 'general_handoff',
        source: 'output_guardrail',
        reasonCode: 'system_blocked',
        alertLabel: '候选人已确认待提交，Agent 未生成回复',
        jobId: 528963,
        recordHandoff: true,
      }),
    ]);
    expect(outcome.sideEffects?.[0]).toEqual(
      expect.objectContaining({ reason: expect.stringContaining('没问题的') }),
    );
    expect(outcome.sideEffects?.[0]).toEqual(
      expect.objectContaining({ actionAdvice: expect.stringContaining('手动完成报名') }),
    );
  });

  it('keeps plain empty text (no recovery disposition) as a silent skip', async () => {
    generator.invoke.mockResolvedValue(makeResult({ text: '' }));

    const outcome = await service.runInboundTurn({ sessionRef, input: { text: '好的' } });

    expect(outcome.kind).toBe('skipped');
    expect(outcome.sideEffects ?? []).toHaveLength(0);
  });

  it('adopts deterministic segment-pruned reply without entering model repair', async () => {
    const runTurnEnd = jest.fn().mockResolvedValue(undefined);
    generator.invoke.mockResolvedValue(
      makeResult({
        text: '这家目前暂时排不上。\n\n徐汇区还有一家，我继续帮你核实',
        runTurnEnd,
      }),
    );
    outputGuard.check.mockResolvedValue({
      ...passDecision,
      ruleIds: [],
      deterministicReply: '徐汇区还有一家，我继续帮你核实',
    });

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: {
        text: '[图片消息]\n[引用 招聘经理：这家排不上]\n那徐汇呢\n[消息发送时间：2026-08-13 10:24:32]',
      },
    });

    expect(outcome.reply?.text).toBe('徐汇区还有一家，我继续帮你核实');
    expect(replyRepairAgent.repair).not.toHaveBeenCalled();
    await outcome.runTurnEnd?.();
    expect(runTurnEnd).toHaveBeenCalledWith({
      assistantTextOverride: '徐汇区还有一家，我继续帮你核实',
    });
  });

  it('projects the delivered SDK string and respects an explicit memory override', async () => {
    const original = '之前发过的段落。\n\n**你希望在哪个区上班？**';
    const reviewed = '**你希望在哪个区上班？**';
    const delivered = '你希望在哪个区上班？';
    const runTurnEnd = jest.fn().mockResolvedValue(undefined);
    generator.invoke.mockResolvedValue(
      makeResult({
        text: original,
        runTurnEnd,
        responseMessages: [{ role: 'assistant', content: original }],
      }),
    );
    outputGuard.check.mockResolvedValueOnce({ ...passDecision, deterministicReply: reviewed });
    const out = await service.runInboundTurn({ sessionRef, input: { text: '想找个近点的岗位' } });
    expect(out.reply?.text).toBe(delivered);
    expect(out.responseMessages).toEqual([{ role: 'assistant', content: delivered }]);
    await out.runTurnEnd?.();
    expect(runTurnEnd).toHaveBeenLastCalledWith({ assistantTextOverride: delivered });
    await out.runTurnEnd?.({ assistantTextOverride: undefined });
    expect(runTurnEnd).toHaveBeenLastCalledWith({ assistantTextOverride: undefined });
  });

  it.each(['rewrite', 'replan'] as const)(
    'delivers exactly the text approved at second review after %s',
    async (repairMode) => {
      const duplicate = '前面已经完整介绍过这家门店的位置和工作安排。';
      const approved = '工作时间可以现场确认。';
      const draft = duplicate + '\n\n' + approved;
      const runTurnEnd = jest.fn().mockResolvedValue(undefined);
      const toolMessage = { role: 'tool', content: [{ type: 'tool-result', toolName: 'test' }] };
      const messages = [
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '先查一下。' },
            { type: 'tool-call', toolName: 'test' },
          ],
        },
        toolMessage,
        {
          role: 'assistant',
          content: [
            { type: 'text', text: duplicate },
            { type: 'text', text: approved },
          ],
        },
      ];
      const first = makeResult({
        text: '原稿有一处需要更正。',
        responseMessages: messages,
        runTurnEnd,
      });
      generator.invoke.mockResolvedValueOnce(first);
      if (repairMode === 'replan')
        generator.invoke.mockResolvedValueOnce(
          makeResult({ text: draft, responseMessages: messages, runTurnEnd }),
        );
      else replyRepairAgent.repair.mockResolvedValueOnce(draft);
      outputGuard.check
        .mockResolvedValueOnce({
          ...passDecision,
          decision: repairMode === 'replan' ? 'replan' : 'repair',
          repairMode,
          ruleIds: ['job_fact_without_provenance'],
          blockedRuleIds: ['job_fact_without_provenance'],
        })
        .mockResolvedValueOnce({ ...passDecision, deterministicReply: approved });
      const out = await service.runInboundTurn({
        sessionRef,
        input: { text: '明天几点？' },
        context: { messageId: 'reviewed-text' },
      });
      expect(out.reply?.text).toBe(approved);
      expect(out.responseMessages).toEqual([
        messages[0],
        toolMessage,
        { role: 'assistant', content: [{ type: 'text', text: approved }] },
      ]);
      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({ revisedReply: approved }),
      );
      await out.runTurnEnd?.();
      expect(runTurnEnd).toHaveBeenCalledWith({ assistantTextOverride: approved });
      expect(outputGuard.check).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['', 'skipped'],
    ['我帮你查一下。', 'handoff'],
  ])(
    'handles the usable content remaining after second-review pruning (%s)',
    async (remaining, kind) => {
      generator.invoke.mockResolvedValue(makeResult({ text: '这家已经给你留好名额了。' }));
      replyRepairAgent.repair.mockResolvedValue(
        '之前发过的工作安排和位置。\n\n' + (remaining || '之前也发过的回复。'),
      );
      outputGuard.check
        .mockResolvedValueOnce({
          ...passDecision,
          decision: 'repair',
          riskLevel: 'high',
          ruleIds: ['quota_promise'],
          blockedRuleIds: ['quota_promise'],
        })
        .mockResolvedValueOnce({ ...passDecision, deterministicReply: remaining });
      const out = await service.runInboundTurn({
        sessionRef,
        input: { text: '知道了' },
        context: { messageId: 'pruned' },
      });
      expect(out.kind).toBe(kind);
      expect(out.reply).toBeUndefined();
      expect(outputGuard.check).toHaveBeenCalledTimes(2);
      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({ revisedReply: remaining, finalOutcome: kind }),
      );
    },
  );

  it('re-enters the captured request context when runTurnEnd fires after the turn', async () => {
    const captured = { traceId: 'msg-1', chatId: 's1', userId: 'u1', corpId: 'c1' };
    const requestContext = {
      get: jest.fn().mockReturnValue(captured),
      run: jest.fn((_ctx: unknown, fn: () => unknown) => fn()),
    };
    const contextAware = new AgentRunnerService(
      generator as never,
      outputGuard as never,
      inputGuard as never,
      guardrailReviews as never,
      replyRepairAgent as never,
      replyRepairContextProvider as never,
      requestContext as never,
      tracer as never,
    );
    const runTurnEnd = jest.fn().mockResolvedValue(undefined);
    generator.invoke.mockResolvedValue(makeResult({ text: '好的，帮你看下', runTurnEnd }));

    const outcome = await contextAware.runInboundTurn({
      sessionRef,
      input: { text: '你好' },
      context: { messageId: 'msg-1' },
    });
    requestContext.run.mockClear();

    // 渠道在投递后才触发收尾：此时已在请求上下文之外，闭包必须自带回合上下文。
    await outcome.runTurnEnd?.({ includeAssistantText: true });

    expect(requestContext.run).toHaveBeenCalledWith(captured, expect.any(Function));
    expect(runTurnEnd).toHaveBeenCalledWith({ includeAssistantText: true });
  });

  it('empty text or skip_reply short-circuit maps to skipped', async () => {
    generator.invoke.mockResolvedValue(
      makeResult({
        text: '',
        toolCalls: [{ toolName: 'skip_reply', args: {}, result: { skipped: true } }],
      }),
    );

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '先不用回复' },
    });

    expect(outcome.kind).toBe('skipped');
  });

  it('request_handoff maps to handoff with an outcome-layer sideEffect', async () => {
    generator.invoke.mockResolvedValue(
      makeResult({
        text: '需要人工',
        toolCalls: [
          {
            toolName: 'request_handoff',
            args: { reasonCode: 'modify_appointment', reason: '冲突' },
            result: {
              dispatched: true,
              shortCircuited: true,
              sideEffect: {
                kind: 'general_handoff',
                source: 'agent_tool',
                alertLabel: '候选人要求改期/取消已预约面试',
                reasonCode: 'modify_appointment',
                reason: '冲突',
                recordHandoff: true,
              },
            },
          },
        ],
      }),
    );

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '帮我改约' },
      context: { messageId: 'm1' },
    });

    expect(outcome.kind).toBe('handoff');
    expect(outcome.handoff?.source).toBe('agent_tool');
    expect(outcome.handoff?.sourceToolCall).toBe('request_handoff');
    expect(outcome.handoff?.reasonCode).toBe('modify_appointment');
    expect(outcome.handoff?.alreadyDispatched).toBe(false);
    expect(outcome.handoff?.idempotencyKey).toBe('s1:handoff:m1');
    expect(outcome.sideEffects).toEqual([
      expect.objectContaining({
        kind: 'general_handoff',
        reasonCode: 'modify_appointment',
        recordHandoff: true,
      }),
    ]);
  });

  it.each([
    ['abuse', '你们都是混蛋', 'miss'],
    ['complaint_risk', '我要投诉你们', 'timeout'],
    ['interview_result_inquiry', '上次面试通过了吗', 'miss'],
    ['human_handoff_request', '我要转人工', 'timeout'],
    ['disability_disclosure', '我是听障人士', 'miss'],
    [null, '我之前做过人工客服', 'timeout'],
  ] as const)(
    'passes a Jev %s/%s (%s) through the generator to the appropriate outlet',
    async (risk, text, state) => {
      const screen = {
        mode: 'enforce',
        model: 'jev-1.14.0',
        threshold: 0.7,
        screen: jest.fn().mockResolvedValue(
          state === 'timeout'
            ? { status: 'failed', errorKind: 'timeout', latencyMs: 1500 }
            : {
                status: 'ok',
                model: 'jev-1.14.0',
                latencyMs: 20,
                scores: {},
                riskType: null,
                riskScore: null,
              },
        ),
      };
      const realInputGuard = new InputGuardrailService(screen as never, tracer as never);
      inputGuard.evaluate.mockImplementation((input) => realInputGuard.evaluate(input));
      const isAlert = risk === 'abuse' || risk === 'complaint_risk';
      generator.invoke.mockImplementation(async () => {
        if (risk === null) return makeResult({ text: '你想继续找客服岗吗？' });
        const ctx = createToolContext({ archive: { bookingWorkOrders: [] } });
        const toolName = isAlert ? 'raise_risk_alert' : 'request_handoff';
        const tool = isAlert
          ? buildRaiseRiskAlertTool()(ctx)
          : buildRequestHandoffTool(
              {} as never,
              {
                getChatHistory: async () => [{ role: 'user', content: text, timestamp: 1 }],
              } as never,
              { getSessionState: async () => null } as never,
              {} as never,
              {} as never,
            )(ctx);
        const args = isAlert
          ? { riskType: risk, reason: text }
          : { reasonCode: risk, reason: text };
        const result = await tool.execute!(args as never, {} as never);
        return makeResult({
          text: isAlert ? '让你碰到这样的事了。' : '',
          toolCalls: [{ toolName, args, result }],
        });
      });

      const outcome = await service.runInboundTurn({ sessionRef, input: { text } });
      expect(screen.screen).toHaveBeenCalledTimes(1);
      expect(generator.invoke).toHaveBeenCalledTimes(1);
      expect(tracer.emit).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'inbound_semantic_screen', decisionSource: 'agent_loop' }),
      );
      expect(outcome.kind).toBe(risk === null || isAlert ? 'reply' : 'handoff');
      if (risk === null) {
        expect(outcome.sideEffects ?? []).toHaveLength(0);
      } else {
        expect(outcome.sideEffects).toEqual([
          expect.objectContaining(
            isAlert
              ? { kind: 'conversation_risk', source: 'agent_tool', riskType: risk }
              : { kind: 'general_handoff', source: 'agent_tool', reasonCode: risk },
          ),
        ]);
      }
    },
  );

  it('inbound input guard hit returns handoff before generator runs', async () => {
    inputGuard.evaluate.mockResolvedValue({
      decision: 'handoff',
      source: 'input_risk',
      disposition: 'side_effects',
      reasonCode: 'abuse',
      riskType: 'abuse',
      riskLabel: '辱骂',
      reason: '语义判定命中：辱骂/攻击 0.98（jev-1.14.0）',
      inspectedText: '你们就是骗子',
      sideEffects: [
        {
          kind: 'conversation_risk',
          source: 'semantic_intercept',
          riskType: 'abuse',
          riskLabel: '辱骂',
          summary: '候选人出现明显辱骂或攻击性表达',
          reason: '语义判定命中：辱骂/攻击 0.98（jev-1.14.0）',
        },
      ],
    });

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '你们就是骗子' },
      context: {
        messageId: 'm-risk',
        contactName: '张三',
        botImId: 'bot-im',
        botUserId: 'manager-1',
      },
    });

    expect(outcome.kind).toBe('handoff');
    expect(outcome.guardrail).toEqual({
      phase: 'inbound',
      source: 'input_guardrail',
      riskType: 'abuse',
      riskLabel: '辱骂',
      reason: '语义判定命中：辱骂/攻击 0.98（jev-1.14.0）',
      reasonCode: 'abuse',
      inspectedText: '你们就是骗子',
    });
    expect(outcome.sideEffects).toEqual([
      expect.objectContaining({
        kind: 'conversation_risk',
        source: 'semantic_intercept',
        riskType: 'abuse',
      }),
    ]);
    // 观测 P1-2：入站拦截落事件，时间线能看出"这轮为什么没跑 Agent"；正文不进事件
    expect(tracer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'inbound_guardrail_handoff',
        reasonCode: 'abuse',
        riskType: 'abuse',
        riskLabel: '辱骂',
      }),
    );
    expect(tracer.emit).not.toHaveBeenCalledWith(
      expect.objectContaining({ inspectedText: expect.anything() }),
    );
    expect(inputGuard.evaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        corpId: 'c1',
        chatId: 's1',
        userId: 'u1',
        pauseTargetId: 's1',
        scanContent: '你们就是骗子',
        messageId: 'm-risk',
        contactName: '张三',
        botImId: 'bot-im',
        botUserName: 'manager-1',
      }),
    );
    expect(generator.invoke).not.toHaveBeenCalled();
    expect(outputGuard.check).not.toHaveBeenCalled();
    expect(replyRepairAgent.repair).not.toHaveBeenCalled();
    expect(outcome.runTurnEnd).toBeUndefined();
    expect(outcome.outputGuardrail).toBeUndefined();
    expect(outcome.handoff).toBeUndefined();

    // 入站终态更名后依然只提交原风险意图，不补普通转人工、不重复通知；
    // 底账按 PRD R5.2 落一条（原因码 = 风险类型，来源 input_guardrail）。
    const intervention = {
      dispatch: jest.fn().mockResolvedValue({ paused: true, alerted: true }),
    };
    const handoffRecorder = { record: jest.fn() };
    const finalizer = new TurnOutcomeInterventionService(
      intervention as never,
      handoffRecorder as never,
    );
    await finalizer.commit(outcome, {
      traceId: 'trace-input-risk',
      chatId: 's1',
      userId: 'u1',
      corpId: 'c1',
      userMessage: '你们就是骗子',
    });
    expect(intervention.dispatch).toHaveBeenCalledTimes(1);
    expect(intervention.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'conversation_risk',
        source: 'semantic_intercept',
        riskType: 'abuse',
        reason: '语义判定命中：辱骂/攻击 0.98（jev-1.14.0）',
        pauseTargetId: 's1',
      }),
    );
    expect(handoffRecorder.record).toHaveBeenCalledTimes(1);
    expect(handoffRecorder.record).toHaveBeenCalledWith(
      expect.objectContaining({
        reasonCode: 'abuse',
        origin: 'input_guardrail',
        idempotencyKey: 's1:handoff:trace-input-risk:input_risk',
      }),
    );
  });

  it.each([
    ['modify_appointment', 'other', 'modify_appointment'],
    [undefined, 'salary_admin_inquiry', 'salary_admin_inquiry'],
    [undefined, undefined, 'other'],
  ] as const)(
    'aligns observed tool handoff reason args=%s / result=%s to %s everywhere',
    async (argsReason, resultReason, expectedReason) => {
      const toolIntent = {
        kind: 'general_handoff' as const,
        source: 'agent_tool' as const,
        alertLabel: '候选人要求修改预约',
        reasonCode: expectedReason,
        reason: '候选人希望调整时间',
        recordHandoff: true,
      };
      generator.invoke.mockResolvedValueOnce(
        makeResult({
          text: '好的，我帮你处理改约。',
          toolCalls: [
            {
              toolName: 'request_handoff',
              args: { reasonCode: argsReason, reason: '候选人希望调整时间' },
              result: {
                dispatched: true,
                shortCircuited: false,
                reasonCode: resultReason,
                sideEffect: toolIntent,
              },
            },
          ],
        }),
      );
      outputGuard.check.mockResolvedValueOnce({
        ...passDecision,
        ruleIds: ['booking_done_claim_no_receipt'],
      });

      const result = await service.invokeReviewedTurn({
        invoke: {
          callerKind: CallerKind.WECOM,
          messages: [{ role: 'user', content: '帮我改约' }],
          userId: 'u1',
          corpId: 'c1',
          sessionId: 's1',
        },
        review: {
          userMessage: '帮我改约',
          chatId: 's1',
          userId: 'u1',
          traceId: 'msg-observed-handoff',
        },
        sessionRef,
        messageId: 'msg-observed-handoff',
      });

      expect(outputGuard.check).toHaveBeenCalledTimes(1);
      expect(replyRepairAgent.repair).not.toHaveBeenCalled();
      expect(result.outputDecision).toMatchObject({
        decision: 'pass',
        ruleIds: ['booking_done_claim_no_receipt'],
      });
      expect(result.resolution).toMatchObject({
        outcome: 'handoff',
        source: 'agent_tool',
        reasonCode: expectedReason,
      });
      expect(result.guardrailTrace).toMatchObject({
        finalOutcome: 'handoff',
        reasonCode: expectedReason,
        repaired: false,
        steps: [
          expect.objectContaining({
            stage: 'first',
            decision: 'pass',
            ruleIds: ['booking_done_claim_no_receipt'],
          }),
        ],
      });
      expect(guardrailReviews.recordReview).toHaveBeenCalledTimes(1);
      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({
          traceId: 'msg-observed-handoff',
          finalOutcome: 'handoff',
          reasonCode: expectedReason,
          repaired: false,
          first: expect.objectContaining({
            decision: 'pass',
            ruleIds: ['booking_done_claim_no_receipt'],
          }),
        }),
      );
      expect(result.outcome.kind).toBe('handoff');
      expect(result.outcome.guardrailTrace?.finalOutcome).toBe('handoff');
      expect(result.outcome.guardrailTrace?.reasonCode).toBe(expectedReason);
      expect(result.outcome.outputGuardrail).toMatchObject({
        decision: 'pass',
        finalOutcome: 'handoff',
        reasonCode: expectedReason,
      });
      expect(result.outcome.handoff).toMatchObject({
        source: 'agent_tool',
        sourceToolCall: 'request_handoff',
        reasonCode: expectedReason,
        idempotencyKey: 's1:handoff:msg-observed-handoff',
        alreadyDispatched: false,
      });
      expect(result.outcome.sideEffects).toEqual([
        { ...toolIntent, idempotencyKey: 's1:handoff:msg-observed-handoff' },
      ]);
      expect(result.outcome.guardrail).toBeUndefined();
    },
  );

  it('inbound input guard scan text filters visual placeholder lines inside runner', async () => {
    generator.invoke.mockResolvedValue(makeResult({ text: '收到' }));

    await service.runInboundTurn({
      sessionRef,
      input: { text: '[图片消息]\n你好\n[表情消息]' },
    });

    expect(inputGuard.evaluate).toHaveBeenCalledWith(
      expect.objectContaining({ scanContent: '你好' }),
    );
    expect(generator.invoke).toHaveBeenCalledTimes(1);
  });

  it('request_handoff with shortCircuited=false stays a reply outcome', async () => {
    generator.invoke.mockResolvedValue(
      makeResult({
        text: '你还没有已确认预约，我先按首次约面帮你看可约时间',
        toolCalls: [
          {
            toolName: 'request_handoff',
            args: { reasonCode: 'modify_appointment', reason: '想改期' },
            result: {
              dispatched: false,
              errorType: 'handoff.no_booking',
              shortCircuited: false,
            },
          },
        ],
      }),
    );

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '明天去不了，帮我改一下' },
      context: { messageId: 'm1' },
    });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toContain('首次约面');
  });

  it('booking gate hard-reject maps to handoff with alreadyDispatched=false (outcome-layer dispatch)', async () => {
    generator.invoke.mockResolvedValue(
      makeResult({
        text: '',
        toolCalls: [
          {
            toolName: 'duliday_interview_booking',
            args: {},
            result: { shortCircuited: true, gateRejected: true, reasonCode: 'job_id_not_recalled' },
          },
        ],
      }),
    );

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '约面试' },
    });

    expect(outcome.kind).toBe('handoff');
    expect(outcome.handoff?.sourceToolCall).toBe('duliday_interview_booking');
    expect(outcome.handoff?.reasonCode).toBe('job_id_not_recalled');
    expect(outcome.handoff?.alreadyDispatched).toBe(false);
  });

  it('modify ownership gate hard-reject directly maps to handoff with the resolved work order', async () => {
    generator.invoke.mockResolvedValue(
      makeResult({
        text: '',
        toolCalls: [
          {
            toolName: 'duliday_modify_interview_time',
            args: { workOrderId: 450643, newInterviewTime: '2026-07-17 10:00' },
            result: {
              success: false,
              shortCircuited: true,
              gateRejected: true,
              reasonCode: 'modify_appointment',
              errorType: 'modify_interview.work_order_not_in_memory',
              workOrderId: 450643,
              handoffReason: '手机号工单不属于当前微信联系人，已阻止自助改约',
              actionAdvice: '核实联系人关系后人工修改工单',
            },
          },
        ],
      }),
    );

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '确定改到明天上午10点' },
      context: { messageId: 'm-modify-owner-gate' },
    });

    expect(outcome.kind).toBe('handoff');
    expect(outcome.handoff?.sourceToolCall).toBe('duliday_modify_interview_time');
    expect(outcome.handoff?.reasonCode).toBe('modify_appointment');
    expect(outcome.sideEffects).toEqual([
      expect.objectContaining({
        kind: 'general_handoff',
        workOrderId: 450643,
        reasonCode: 'modify_appointment',
        reason: '手机号工单不属于当前微信联系人，已阻止自助改约',
      }),
    ]);
  });

  it('inbound generator failure rethrows (channel fallback owns it, no silent skip)', async () => {
    const boom = new Error('llm down');
    generator.invoke.mockRejectedValue(boom);

    await expect(
      service.runInboundTurn({
        sessionRef,
        input: { text: '你好' },
      }),
    ).rejects.toThrow('llm down');
  });

  it('strict output repair enters one rewrite and adopts the clean revised reply', async () => {
    const turnLedger = createTurnLedger();
    generator.invoke.mockResolvedValueOnce(makeResult({ text: '不要新疆户籍的', turnLedger }));
    replyRepairAgent.repair.mockResolvedValueOnce('这个岗位暂时不合适，我们可以看其他岗位。');
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [
          {
            type: 'discriminatory_screening_leak',
            evidence: '命中高敏感规则',
            suggestion: '删除敏感条件',
            allowFailOpen: false,
            repairMode: 'rewrite',
          },
        ],
        ruleIds: ['discriminatory_screening_leak'],
        blockedRuleIds: ['discriminatory_screening_leak'],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce(passDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '有什么岗位' },
    });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe('这个岗位暂时不合适，我们可以看其他岗位。');
    expect(generator.invoke).toHaveBeenCalledTimes(1);
    expect(replyRepairAgent.repair).toHaveBeenCalledWith(
      expect.objectContaining({
        replyModelRoute: generator.invoke.mock.calls[0][0].replyModelRoute,
        originalReply: '不要新疆户籍的',
        ruleIds: ['discriminatory_screening_leak'],
        // 视觉事实以首版账本为准，修复证据需要它
        turnLedger,
      }),
    );
  });

  describe('replan-tier repair (same-params regeneration)', () => {
    // trace batch_6aa0cf1e…：首版零工具却报出五家不存在的门店，rewrite 删数字留假门店，
    // 回归闸又把编造原文回退投递。守卫对这类规则派生 repairMode=replan，runner 只执行：
    // 同参数重进 generator 一次。
    const fabricated = [
      '帮你查了下，北滘公园附近有几家在招',
      '瑞幸咖啡（佛山北滘公园店），离你0.8公里，20元/时，早中晚班可选',
      '奈雪的茶（佛山北滘店），0.9公里，19-22元/时，早晚班可选',
      'M Stand（佛山北滘店），1公里，20-23元/时，早晚班可选',
    ].join('\n');
    const fabricationDecision = {
      decision: 'replan' as const,
      riskLevel: 'medium' as const,
      violations: [
        {
          type: 'job_fact_without_provenance',
          evidence: '本轮零查岗工具，岗位数字无出处',
          suggestion: '先调用 duliday_job_list 查实后再答',
          allowFailOpen: true as const,
          repairMode: 'replan' as const,
        },
      ],
      ruleIds: ['job_query_claim_without_query', 'job_fact_without_provenance'],
      blockedRuleIds: ['job_query_claim_without_query', 'job_fact_without_provenance'],
      repairMode: 'replan' as const,
    };
    const groundedToolCalls = [
      {
        toolName: 'duliday_job_list',
        args: {},
        result: { success: true },
        resultCount: 1,
        status: 'ok',
      },
    ];

    it('booking_done_claim_no_work_order on a zero-tool turn re-enters the generator instead of rewriting (badcase x1soque5)', async () => {
      // trace batch_6accbaa4ce406a6aee50a95b_1792057074005：第一人已建单，模型手写第二人核对段后
      // 零工具宣称"何佳淼也预约成功啦"。旧 rewrite 档只能改成"我这就去提交"，永不兑现。
      const fakeReceipt = '好的，何佳淼也预约成功啦，面试时间同样是明天下午两点';
      const bookingClaimDecision = {
        decision: 'replan' as const,
        riskLevel: 'high' as const,
        violations: [
          {
            type: 'booking_done_claim_no_work_order',
            evidence: '本轮零 booking 调用，候选人名下无该岗位工单',
            suggestion: '先 precheck 再 booking，或转人工',
            allowFailOpen: true as const,
            repairMode: 'replan' as const,
          },
        ],
        ruleIds: ['booking_done_claim_no_work_order'],
        blockedRuleIds: ['booking_done_claim_no_work_order'],
        repairMode: 'replan' as const,
      };
      const seen: unknown[] = [];
      generator.invoke.mockImplementation(async (p: unknown) => {
        seen.push(p);
        return seen.length === 1
          ? makeResult({ text: fakeReceipt, toolCalls: [] })
          : makeResult({
              text: '何佳淼这边我还需要先核对一下报名信息，稍等我发你核对内容。',
              toolCalls: [
                {
                  toolName: 'duliday_interview_precheck',
                  args: { mode: 'query', jobId: 1, candidatePhone: '13800000000' },
                  result: { success: true, nextAction: 'collect_fields' },
                  resultCount: 1,
                  status: 'ok',
                },
              ] as never,
            });
      });
      outputGuard.check
        .mockResolvedValueOnce(bookingClaimDecision)
        .mockResolvedValueOnce(passDecision);

      const outcome = await service.runInboundTurn({
        sessionRef,
        input: { text: '好的，没问题' },
        context: { messageId: 'msg-second-candidate' },
      });

      expect(outcome.kind).toBe('reply');
      expect(outcome.reply?.text).not.toContain('预约成功');
      expect(generator.invoke).toHaveBeenCalledTimes(2);
      expect(seen[1]).toEqual(seen[0]);
      expect(replyRepairAgent.repair).not.toHaveBeenCalled();
      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({
          traceId: 'msg-second-candidate',
          repaired: true,
          repairMode: 'replan',
          firstReply: fakeReceipt,
          finalOutcome: 'reply',
        }),
      );
    });

    it('re-enters the generator with identical params instead of rewriting, and adopts the grounded reply', async () => {
      const seen: unknown[] = [];
      generator.invoke.mockImplementation(async (p: unknown) => {
        seen.push(p);
        return seen.length === 1
          ? makeResult({ text: fabricated, toolCalls: [] })
          : makeResult({
              text: '离你最近的是达美乐（北滘诚德路），1.6公里，班次 16:00-00:00。',
              toolCalls: groundedToolCalls as never,
            });
      });
      outputGuard.check
        .mockResolvedValueOnce(fabricationDecision)
        .mockResolvedValueOnce(passDecision);

      const outcome = await service.runInboundTurn({
        sessionRef,
        input: { text: '[位置分享] 北滘公园' },
        context: { messageId: 'msg-regen' },
      });

      expect(outcome.kind).toBe('reply');
      expect(outcome.reply?.text).toBe(
        '离你最近的是达美乐（北滘诚德路），1.6公里，班次 16:00-00:00。',
      );
      expect(generator.invoke).toHaveBeenCalledTimes(2);
      expect(seen[1]).toEqual(seen[0]); // 同上下文：不注入反馈、不裁工具
      const [first, replan] = generator.invoke.mock.calls;
      expect(first[0].toolCallCounts).toBeInstanceOf(Map);
      expect(replan[0].toolCallCounts).toBe(first[0].toolCallCounts);
      expect(replyRepairAgent.repair).not.toHaveBeenCalled();
      // 二审对账的是重生成的工具轨迹，不是首版的零工具轨迹
      expect(outputGuard.check.mock.calls[1][0]).toEqual(
        expect.objectContaining({ toolCalls: groundedToolCalls }),
      );
      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({
          traceId: 'msg-regen',
          repaired: true,
          repairMode: 'replan',
          firstReply: fabricated,
          finalOutcome: 'reply',
          reasonCode: 'replanned',
        }),
      );
      expect(tracer.emit).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'guardrail_repair',
          outcome: 'replanned',
          repairMode: 'replan',
        }),
      );
    });

    it('keeps the discarded first generation in agentSteps and sums usage across both runs', async () => {
      // trace batch_6aa215c8…（0916 排障）：replan 结果整体覆盖首版后，流水里只剩重生成的
      // steps 与 token，"首版为什么编造 / 走没走空文本恢复 / 两轮各花多少"全部不可见。
      const firstSteps = [
        {
          stepIndex: 0,
          toolCalls: [],
          usage: { inputTokens: 100, outputTokens: 0, totalTokens: 100 },
          finishReason: 'stop',
        },
        {
          stepIndex: 1,
          text: fabricated,
          toolCalls: [],
          usage: { inputTokens: 50, outputTokens: 40, totalTokens: 90 },
          finishReason: 'empty-text-recovery',
        },
      ];
      const replanSteps = [
        {
          stepIndex: 0,
          text: '离你最近的是达美乐（北滘诚德路），1.6公里。',
          toolCalls: groundedToolCalls as never,
          usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
          finishReason: 'stop',
        },
      ];
      generator.invoke
        .mockResolvedValueOnce(
          makeResult({
            text: fabricated,
            steps: 2,
            agentSteps: firstSteps,
            usage: { inputTokens: 150, outputTokens: 40, totalTokens: 190, cachedInputTokens: 90 },
          }),
        )
        .mockResolvedValueOnce(
          makeResult({
            text: '离你最近的是达美乐（北滘诚德路），1.6公里。',
            steps: 1,
            agentSteps: replanSteps,
            toolCalls: groundedToolCalls as never,
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, cachedInputTokens: 100 },
          }),
        );
      outputGuard.check
        .mockResolvedValueOnce(fabricationDecision)
        .mockResolvedValueOnce(passDecision);

      const outcome = await service.runInboundTurn({
        sessionRef,
        input: { text: '[位置分享] 北滘公园' },
        context: { messageId: 'msg-regen-steps' },
      });

      expect(outcome.kind).toBe('reply');
      expect(outcome.reply?.text).toBe('离你最近的是达美乐（北滘诚德路），1.6公里。');
      // 语义字段以重生成为准：工具轨迹是 replan 自己的
      expect(outcome.toolCalls).toEqual(groundedToolCalls);
      // 首版 steps 前置并标注 generation，重生成步序顺延
      expect(outcome.agentSteps?.map((s) => [s.stepIndex, s.generation, s.finishReason])).toEqual([
        [0, 'first', 'stop'],
        [1, 'first', 'empty-text-recovery'],
        [2, 'replan', 'stop'],
      ]);
      expect(outcome.agentSteps?.[1]?.text).toBe(fabricated);
      // token 用量两轮累加
      expect(outcome.usage).toEqual({
        inputTokens: 270,
        outputTokens: 70,
        totalTokens: 340,
        cachedInputTokens: 190,
      });
    });

    it.each([
      ['request_handoff', 'handoff', 'modify_appointment'],
      ['skip_reply', 'skipped', undefined],
    ] as const)(
      'adopts replan tool terminal %s as %s without treating empty text as a failed repair',
      async (toolName, expectedKind, expectedReason) => {
        const firstRunTurnEnd = jest.fn().mockResolvedValue(undefined);
        const replannedRunTurnEnd = jest.fn().mockResolvedValue(undefined);
        const handoffIntent = {
          kind: 'general_handoff' as const,
          source: 'agent_tool' as const,
          alertLabel: '候选人请求改约',
          reasonCode: 'modify_appointment',
          reason: '本轮重规划后确认需要人工改约',
          recordHandoff: true,
        };
        const toolCalls: GeneratorRunResult['toolCalls'] = [
          {
            toolName,
            args: toolName === 'request_handoff' ? { reasonCode: 'modify_appointment' } : {},
            result:
              toolName === 'request_handoff'
                ? { dispatched: true, shortCircuited: true, sideEffect: handoffIntent }
                : { skipped: true, shortCircuited: true },
          },
        ];
        generator.invoke
          .mockResolvedValueOnce(
            makeResult({ text: fabricated, toolCalls: [], runTurnEnd: firstRunTurnEnd }),
          )
          .mockResolvedValueOnce(
            makeResult({ text: '', toolCalls, runTurnEnd: replannedRunTurnEnd }),
          );
        outputGuard.check.mockResolvedValue(fabricationDecision);

        const messageId = `msg-replan-${toolName}`;
        const result = await service.invokeReviewedTurn({
          invoke: {
            callerKind: CallerKind.WECOM,
            messages: [{ role: 'user', content: '帮我确认下' }],
            userId: 'u1',
            corpId: 'c1',
            sessionId: 's1',
          },
          review: { userMessage: '帮我确认下', chatId: 's1', userId: 'u1', traceId: messageId },
          sessionRef,
          messageId,
        });

        expect(generator.invoke).toHaveBeenCalledTimes(2);
        expect(replyRepairAgent.repair).not.toHaveBeenCalled();
        expect(outputGuard.check).toHaveBeenCalledTimes(1);
        expect(result.resolution).toMatchObject({ outcome: expectedKind });
        expect(result.resolution.reasonCode).toBe(expectedReason);
        expect(result.outputDecision).toEqual(fabricationDecision);
        expect(result.revised).toBe(true);
        expect(result.toolCalls).toEqual(toolCalls);
        expect(result.guardrailTrace).toMatchObject({
          repaired: true,
          finalOutcome: expectedKind,
          steps: [expect.objectContaining({ stage: 'first', decision: 'replan' })],
        });
        expect(result.guardrailTrace?.reasonCode).toBe(expectedReason);
        expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
          expect.objectContaining({
            traceId: messageId,
            repaired: true,
            repairMode: 'replan',
            revisedReply: '',
            revised: undefined,
            finalOutcome: expectedKind,
            reasonCode: expectedReason,
          }),
        );
        expect(result.outcome.kind).toBe(expectedKind);
        expect(result.outcome.reply).toBeUndefined();
        expect(result.outcome.toolCalls).toEqual(toolCalls);
        expect(result.outcome.guardrail).toBeUndefined();
        expect(result.outcome.sideEffects).toEqual(
          expectedKind === 'handoff'
            ? [{ ...handoffIntent, idempotencyKey: `s1:handoff:${messageId}` }]
            : [],
        );
        if (expectedKind === 'handoff') {
          expect(result.resolution.source).toBe('agent_tool');
          expect(result.outcome.handoff).toMatchObject({
            source: 'agent_tool',
            sourceToolCall: 'request_handoff',
            reasonCode: expectedReason,
            idempotencyKey: `s1:handoff:${messageId}`,
          });
        }
        result.turnFinalizer.settle({ delivered: false });
        await result.turnFinalizer.whenSettled();
        expect(replannedRunTurnEnd).toHaveBeenCalledWith({ includeAssistantText: false });
        expect(firstRunTurnEnd).not.toHaveBeenCalled();
      },
    );

    it('never falls back to the fabricated first reply and does not fail open when regeneration still violates', async () => {
      generator.invoke
        .mockResolvedValueOnce(makeResult({ text: fabricated, toolCalls: [] }))
        .mockResolvedValueOnce(
          makeResult({ text: '帮你查了下，附近有星巴克 22元/时', toolCalls: [] }),
        );
      outputGuard.check.mockResolvedValue(fabricationDecision);

      const outcome = await service.runInboundTurn({
        sessionRef,
        input: { text: '[位置分享] 北滘公园' },
        context: { messageId: 'msg-regen-exhausted' },
      });

      expect(outcome.kind).toBe('handoff');
      expect(outcome.guardrail).toEqual(
        expect.objectContaining({ phase: 'outbound', reasonCode: 'replan_exhausted' }),
      );
      expect(generator.invoke).toHaveBeenCalledTimes(2); // hard cap 1
      expect(replyRepairAgent.repair).not.toHaveBeenCalled();
    });

    it('review failure after generation preserves completed action evidence for image/crash fallback', async () => {
      generator.invoke.mockResolvedValueOnce(
        makeResult({
          text: '预约已完成',
          toolCalls: [
            {
              toolName: 'duliday_interview_booking',
              args: {},
              result: { actionStatus: 'succeeded', localSync: 'pending' },
            },
          ] as never,
        }),
      );
      outputGuard.check.mockRejectedValueOnce(new Error('review database unavailable'));
      await expect(
        service.runInboundTurn({ sessionRef, input: { text: '报名' } }),
      ).rejects.toMatchObject({
        agentMeta: {
          replayBlockedBy: [{ toolName: 'duliday_interview_booking', status: 'succeeded' }],
        },
      });
      expect(generator.invoke).toHaveBeenCalledTimes(1);
    });

    it.each(['unknown', 'executing', 'blocked'])(
      'does not replan %s and never labels it committed',
      async (actionStatus) => {
        generator.invoke.mockResolvedValueOnce(
          makeResult({
            text: fabricated,
            toolCalls: [
              {
                toolName: 'duliday_interview_booking',
                args: {},
                result: { actionStatus, success: true },
              },
            ] as never,
          }),
        );
        outputGuard.check
          .mockResolvedValueOnce(fabricationDecision)
          .mockResolvedValueOnce(passDecision);
        await service.runInboundTurn({ sessionRef, input: { text: '帮我确认一下' } });
        expect(generator.invoke).toHaveBeenCalledTimes(1);
        expect(replyRepairAgent.repair).toHaveBeenCalledTimes(1);
        expect(replyRepairAgent.repair.mock.calls[0][0].committedSideEffects).toBeUndefined();
      },
    );

    it('downgrades to rewrite when the first reply already committed a side effect', async () => {
      // replan 档规则按定义只在零工具轮命中；万一规则漂移到已 booking 的回合，
      // 重进 generator 会重复提交副作用，执行层必须拒绝。
      generator.invoke.mockResolvedValueOnce(
        makeResult({
          text: fabricated,
          toolCalls: [
            {
              toolName: 'duliday_interview_booking',
              args: {},
              result: { success: true },
              status: 'ok',
            },
          ] as never,
        }),
      );
      replyRepairAgent.repair.mockResolvedValueOnce('重写版');
      outputGuard.check
        .mockResolvedValueOnce(fabricationDecision)
        .mockResolvedValueOnce(passDecision);

      const outcome = await service.runInboundTurn({
        sessionRef,
        input: { text: '[位置分享] 北滘公园' },
      });

      expect(outcome.kind).toBe('reply');
      expect(generator.invoke).toHaveBeenCalledTimes(1);
      expect(replyRepairAgent.repair).toHaveBeenCalledTimes(1);
    });
  });

  it('fence-only internal_output_leak strips code fences deterministically without LLM repair', async () => {
    const draft = [
      '是的，这岗是周结，每周三发上周的工资。',
      '',
      '面试时间有周三、周四、周五的 10:30-15:00，你先填下资料，我帮你安排。',
      '',
      '```text',
      '面试要求：先将以下资料补充下发给我，我来帮你约面试',
      '姓名：',
      '联系方式：',
      '面试时间（周三/周四/周五 10:30-15:00 选一天）：',
      '```',
    ].join('\n');
    generator.invoke.mockResolvedValueOnce(makeResult({ text: draft }));
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [
          {
            type: 'internal_output_leak',
            evidence: '回复疑似泄漏 Agent 内部状态/工具实现（pattern=^```）',
            suggestion: '删除泄漏内容',
            allowFailOpen: false,
            repairMode: 'rewrite',
          },
        ],
        ruleIds: ['internal_output_leak'],
        blockedRuleIds: ['internal_output_leak'],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce(passDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '这是周接?' },
      context: { messageId: 'trace-fence-strip-1' },
    });

    // 围栏内的报名表模板必须逐字保留，只有围栏标记被剥掉；不进 LLM 重写。
    expect(replyRepairAgent.repair).not.toHaveBeenCalled();
    expect(generator.invoke).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toContain('姓名：');
    expect(outcome.reply?.text).toContain('面试时间（周三/周四/周五 10:30-15:00 选一天）：');
    expect(outcome.reply?.text).not.toContain('```');
    // 剥离产物仍送二审，档案标注 fence_stripped 供审计区分修复方式。
    expect(outputGuard.check).toHaveBeenCalledTimes(2);
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        finalOutcome: 'reply',
        reasonCode: 'fence_stripped',
        repaired: true,
        revisedReply: expect.stringContaining('姓名：'),
      }),
    );
  });

  it('delivers the reviewed scheduling question without deleting it at turn end', async () => {
    const reply = '我需要先确认你周末能上几天班。';
    generator.invoke.mockResolvedValueOnce(
      makeResult({
        text: reply,
        responseMessages: [{ role: 'assistant', content: [{ type: 'text', text: reply }] }],
      }),
    );
    outputGuard.check.mockImplementation((input) => actualOutputGuard.check(input));
    const outcome = await service.runInboundTurn({ sessionRef, input: { text: '周末可以' } });
    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe(reply);
    expect(outcome.generatedText).toBe(reply);
    expect(outcome.responseMessages).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: reply }] },
    ]);
    expect(replyRepairAgent.repair).not.toHaveBeenCalled();
  });

  it.each([
    ['<analysis>我应该简洁地回答这两个问题</analysis>', 0],
    ['我应该简洁地回答这两个问题', 1],
  ] as const)(
    'preserves the candidate reply and reviews the repair of %s',
    async (intro, repairs) => {
      const reply = '附近暂时没有合适岗位，有新岗位我及时告诉你。';
      generator.invoke.mockResolvedValueOnce(makeResult({ text: intro + '\n' + reply }));
      semantic.assess.mockResolvedValueOnce({
        status: 'ok',
        scores: { internal_output_leak: 0.95 },
      });
      outputGuard.check.mockImplementation((input) => actualOutputGuard.check(input));
      replyRepairAgent.repair.mockResolvedValueOnce(reply);

      const outcome = await service.runInboundTurn({
        sessionRef,
        input: { text: '附近有岗位吗' },
        context: { messageId: 'trace-mixed-reasoning' },
      });
      expect(replyRepairAgent.repair).toHaveBeenCalledTimes(repairs);
      expect(outputGuard.check).toHaveBeenNthCalledWith(2, expect.objectContaining({ reply }));
      expect(outcome.reply?.text).toBe(reply);
      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({
          finalOutcome: 'reply',
          repaired: true,
          ...(repairs === 0 && { reasonCode: 'internal_reasoning_stripped' }),
        }),
      );
    },
  );

  it.each(['still-leaking', 'error', 'empty', 'unsafe', 'clean'])(
    'Jev 低分时混入工具决策也必须修复，只有复审通过才投递 %s',
    async (kind) => {
      const text = 'Consider save_image_description and skip_reply.\nFinal answer: 收到';
      const repaired =
        kind === 'still-leaking' ? '可以，调用 invite_to_group' : kind === 'empty' ? '' : '收到';
      generator.invoke.mockResolvedValueOnce(
        makeResult({
          text,
          toolCalls: [
            {
              toolName: 'save_image_description',
              args: { messageId: 'e1' },
              result: { success: true },
            },
          ],
        }),
      );
      const review = (score: number) => ({
        model: 'jev-1.14.0',
        threshold: 0.7,
        scores: { internal_output_leak__internal_name: score },
      });
      semantic.assess.mockResolvedValueOnce({
        status: 'ok',
        scores: {},
        semanticReview: review(0.1),
      });
      if (kind === 'error') replyRepairAgent.repair.mockRejectedValueOnce(new Error('synthetic'));
      else replyRepairAgent.repair.mockResolvedValueOnce(repaired);
      if (kind !== 'error' && kind !== 'empty') {
        semantic.assess.mockResolvedValueOnce({
          status: 'ok',
          scores: kind === 'unsafe' ? { brand_alias_fuzzy_match_ignored: 0.98 } : {},
          semanticReview: review(0.2),
        });
      }
      outputGuard.check.mockImplementation((input) => actualOutputGuard.check(input));
      const outcome = await service.runInboundTurn({ sessionRef, input: { text: '点头表情' } });
      expect(generator.invoke).toHaveBeenCalledTimes(1);
      expect(replyRepairAgent.repair).toHaveBeenCalledTimes(1);
      expect(outcome.guardrailTrace?.steps[0]).toMatchObject({
        protocolLeak: true,
        blockedRuleIds: ['internal_output_leak'],
        semanticReview: review(0.1),
      });
      if (kind !== 'error' && kind !== 'empty') {
        expect(outcome.guardrailTrace?.steps[1].semanticReview).toEqual(review(0.2));
      }
      expect(outcome.kind).toBe(kind === 'clean' ? 'reply' : 'handoff');
      expect(outcome.reply?.text).toBe(kind === 'clean' ? '收到' : undefined);
    },
  );

  it('trailing self-check section goes through the existing repair path (batch …_1788340087325)', async () => {
    generator.invoke.mockResolvedValueOnce(
      makeResult({
        text: '餐饮类工作都需要食品健康证，一般自费办理。\n\n你倾向哪家店？\n\n---\n\n自检说明：\n\n1. 先回答候选人当前问题：候选人问健康证怎么办，我如实说明。',
      }),
    );
    replyRepairAgent.repair.mockResolvedValueOnce(
      '餐饮类工作都需要食品健康证，一般自费办理。\n\n你倾向哪家店？',
    );
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [
          {
            type: 'internal_output_leak',
            evidence: '回复疑似泄漏自检段',
            suggestion: '删除泄漏内容',
            allowFailOpen: false,
            repairMode: 'rewrite',
          },
        ],
        ruleIds: ['internal_output_leak'],
        blockedRuleIds: ['internal_output_leak'],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce(passDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '还是要我自己去办' },
      context: { messageId: 'trace-self-check-repair-1' },
    });

    // 自检段不是单行独白，确定性剥离不适用，须进一次受控 repair。
    expect(replyRepairAgent.repair).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe(
      '餐饮类工作都需要食品健康证，一般自费办理。\n\n你倾向哪家店？',
    );
  });

  it.each([
    ['</antThinking>', false],
    ['根据工具查询结果，接下来应该先告诉候选人暂无岗位。', true],
  ] as const)(
    'hands off a pure reasoning tag or Jev-confirmed monologue: %s',
    async (text, reasoningOnly) => {
      generator.invoke.mockResolvedValueOnce(makeResult({ text }));
      semantic.assess.mockResolvedValueOnce({
        status: 'ok',
        scores: { internal_output_leak: 0.95 },
        reasoningOnly,
      });
      outputGuard.check.mockImplementation((input) => actualOutputGuard.check(input));

      const outcome = await service.runInboundTurn({
        sessionRef,
        input: { text: '在吗' },
        context: { messageId: 'trace-reasoning-silence-1' },
      });

      expect(outcome.kind).toBe('handoff');
      expect(replyRepairAgent.repair).not.toHaveBeenCalled();
      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({
          finalOutcome: 'handoff',
          reasonCode: 'internal_reasoning_artifact_silenced',
          repaired: false,
        }),
      );
    },
  );

  // 2026-08-04 审计 P0-1（trace …_1785489639414）：首版整条只有"让同事确认"承诺，
  // 删承诺后无内容可保留，rewrite 曾编出"衣服方面店里没有特殊要求"投递。该形态
  // 直接收敛静默，不进 rewrite。

  // 2026-08-04 审计 P0-2：JSON 信封形态（trace …_1785820152687）——旧链路误判纯残文
  // 整轮静默，把信封里的完整好回复一起吞掉。正解：确定性拆封放出正文，走二审后投递。
  it('JSON envelope reply is unwrapped deterministically instead of being silenced', async () => {
    const draft =
      '{\n"agent_response": "好的，我帮你看下罗湖附近在招的岗位哈～先问下，你倾向哪类工作呀？"\n}';
    generator.invoke.mockResolvedValueOnce(makeResult({ text: draft }));
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [
          {
            type: 'internal_output_leak',
            evidence: '回复疑似泄漏 Agent 内部状态/工具实现（pattern=json）',
            suggestion: '删除泄漏内容',
            allowFailOpen: false,
            repairMode: 'rewrite',
          },
        ],
        ruleIds: ['internal_output_leak'],
        blockedRuleIds: ['internal_output_leak'],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce(passDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '罗湖谢谢' },
      context: { messageId: 'trace-envelope-unwrap-1' },
    });

    expect(replyRepairAgent.repair).not.toHaveBeenCalled();
    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe(
      '好的，我帮你看下罗湖附近在招的岗位哈～先问下，你倾向哪类工作呀？',
    );
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        finalOutcome: 'reply',
        reasonCode: 'envelope_unwrapped',
        repaired: true,
      }),
    );
  });

  // 2026-09-16 生产（trace …_1789531804368）：模型想 skip_reply 却把参数 JSON 当正文吐出，
  // 旧链路拆封后把 reason 里的内部理由投递给了候选人。正解等效 skip_reply：整轮静默、
  // 不进 repair、不派守卫介入副作用，守卫档案照常落库。
  it('skip_reply argument envelope is silenced as intentional skip (not unwrapped)', async () => {
    const draft =
      '{"scene":"confirmation_closure","reason":"候选人回复纯确认词\'好\'，上轮已完成预约成功回执，无新诉求"}';
    generator.invoke.mockResolvedValueOnce(
      makeResult({ text: draft, confirmationClosureEligible: true }),
    );
    outputGuard.check.mockResolvedValueOnce({
      decision: 'repair',
      riskLevel: 'high',
      violations: [
        {
          type: 'internal_output_leak',
          evidence: '回复疑似泄漏 Agent 内部状态/工具实现（pattern=json）',
          suggestion: '删除泄漏内容',
          allowFailOpen: false,
          repairMode: 'rewrite',
        },
      ],
      ruleIds: ['internal_output_leak', 'booking_done_claim_without_submission'],
      blockedRuleIds: ['internal_output_leak'],
      repairMode: 'rewrite',
    });

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '好' },
      context: { messageId: 'trace-skip-envelope-1' },
    });

    expect(replyRepairAgent.repair).not.toHaveBeenCalled();
    expect(outputGuard.check).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe('skipped');
    expect(outcome.reply).toBeUndefined();
    expect(outcome.handoff).toBeUndefined();
    expect(outcome.sideEffects ?? []).toEqual([]);
    expect(outcome.outputGuardrail).toMatchObject({
      decision: 'repair',
      finalOutcome: 'skipped',
      reasonCode: 'skip_intent_envelope_silenced',
    });
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        finalOutcome: 'skipped',
        reasonCode: 'skip_intent_envelope_silenced',
        repaired: false,
      }),
    );
  });

  it.each([
    [
      { reply: '', riskType: 'insult', reason: '候选人需要人工协助' },
      'handoff',
      'tool_call_artifact_silenced',
    ],
    [
      { reply: '', reasonCode: 'other', reason: '候选人需要人工协助' },
      'handoff',
      'tool_call_artifact_silenced',
    ],
    [
      { reply: '', scene: 'human_takeover', reason: '真人正在沟通' },
      'handoff',
      'tool_call_artifact_silenced',
    ],
    [
      { reply: '', action: 'human_takeover', reason: '真人正在沟通' },
      'handoff',
      'tool_call_artifact_silenced',
    ],
    [
      { reply: '', message: '好的，面试当天记得带身份证' },
      'handoff',
      'tool_call_artifact_silenced',
    ],
    [
      { reply: '', unknownControl: { action: 'human_takeover' } },
      'handoff',
      'tool_call_artifact_silenced',
    ],
    [
      { thought: '候选人回复好，本轮无新诉求，应沉默收尾' },
      'handoff',
      'tool_call_artifact_silenced',
    ],
  ])(
    'real output guard and runner preserve envelope intent: %j → %s',
    async (envelope, kind, reasonCode) => {
      generator.invoke.mockResolvedValueOnce(
        makeResult({ text: JSON.stringify(envelope), confirmationClosureEligible: true }),
      );
      semantic.assess.mockResolvedValueOnce({
        status: 'ok',
        scores: { internal_output_leak: 0.95 },
      });
      outputGuard.check.mockImplementation((input) => actualOutputGuard.check(input));

      const outcome = await service.runInboundTurn({ sessionRef, input: { text: '好' } });

      expect(outcome.kind).toBe(kind);
      expect(outcome.reply).toBeUndefined();
      expect(replyRepairAgent.repair).not.toHaveBeenCalled();
      expect(outputGuard.check).toHaveBeenCalledTimes(1);
      expect(outcome.outputGuardrail).toMatchObject({ finalOutcome: kind, reasonCode });
      if (kind === 'skipped') {
        expect(outcome.sideEffects ?? []).toEqual([]);
        expect(outcome.handoff).toBeUndefined();
      }
    },
  );

  it.each([
    ['first turn', false, '我是星空'],
    ['question after a prior reply', false, '在哪里？'],
    ['missing eligibility evidence', undefined, '好'],
    ['short new location request', true, '发定位'],
    ['short booking request', true, '想报名'],
    ['short switch request', true, '换一家'],
    ['acknowledgement without explicit envelope intent', true, '好'],
  ])('repairs empty reply envelopes for %s without exposing thought', async (_, eligible, text) => {
    generator.invoke.mockResolvedValueOnce(
      makeResult({
        text: JSON.stringify({ reply: '', thought: '本轮无新诉求，应沉默收尾' }),
        confirmationClosureEligible: eligible,
      }),
    );
    const reply = '您好，你想在哪个城市找工作？';
    replyRepairAgent.repair.mockResolvedValueOnce(reply);
    semantic.assess.mockResolvedValueOnce({ status: 'ok', scores: { internal_output_leak: 0.95 } });
    outputGuard.check.mockImplementation((input) => actualOutputGuard.check(input));

    const outcome = await service.runInboundTurn({ sessionRef, input: { text } });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe(reply);
    expect(replyRepairAgent.repair).toHaveBeenCalledTimes(1);
    expect(outputGuard.check).toHaveBeenCalledTimes(2);
    expect(generator.invoke).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['first turn', false, '我是星空', []],
    ['question', false, '在哪里？', []],
    [
      'successful action',
      true,
      '好',
      [
        {
          toolName: 'duliday_interview_booking',
          args: { jobId: 123 },
          result: { success: true, workOrderId: 'wo-1' },
        },
      ],
    ],
  ])('repairs explicit skip envelopes for %s', async (_, eligible, text, calls) => {
    generator.invoke.mockResolvedValueOnce(
      makeResult({
        text: JSON.stringify({ scene: 'confirmation_closure', reason: '无需回复' }),
        confirmationClosureEligible: eligible as boolean,
        toolCalls: calls as GeneratorRunResult['toolCalls'],
      }),
    );
    const reply = '您好，你想在哪个城市找工作？';
    replyRepairAgent.repair.mockResolvedValueOnce(reply);
    semantic.assess.mockResolvedValueOnce({ status: 'ok', scores: { internal_output_leak: 0.95 } });
    outputGuard.check.mockImplementation((input) => actualOutputGuard.check(input));
    const outcome = await service.runInboundTurn({ sessionRef, input: { text: text as string } });
    expect(outcome.kind).toBe('reply');
    expect(replyRepairAgent.repair).toHaveBeenCalledTimes(1);
    expect(outcome.toolCalls).toEqual(calls);
  });

  it.each([
    {
      toolName: 'duliday_interview_booking',
      args: { jobId: 123 },
      result: { success: true, workOrderId: 'wo-1' },
    },
    { toolName: 'duliday_job_list', args: {}, result: { success: true } },
    {
      toolName: 'skip_reply',
      args: { scene: 'confirmation_closure' },
      result: { skipped: false, errorType: 'skip_reply.confirmation_no_prior_turn' },
    },
  ])('does not let an empty reply envelope bypass tool exclusivity: $toolName', async (call) => {
    generator.invoke.mockResolvedValueOnce(
      makeResult({
        text: JSON.stringify({ reply: '', thought: '本轮无新诉求，应沉默收尾' }),
        confirmationClosureEligible: true,
        toolCalls: [call],
      }),
    );
    const reply =
      call.toolName === 'duliday_interview_booking'
        ? '已帮你约好面试，有其他问题可以直接告诉我。'
        : '您好，你想在哪个城市找工作？';
    replyRepairAgent.repair.mockResolvedValueOnce(reply);
    semantic.assess.mockResolvedValueOnce({ status: 'ok', scores: { internal_output_leak: 0.95 } });
    outputGuard.check.mockImplementation((input) => actualOutputGuard.check(input));

    const outcome = await service.runInboundTurn({ sessionRef, input: { text: '好' } });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe(reply);
    expect(outcome.toolCalls).toEqual([call]);
    expect(replyRepairAgent.repair).toHaveBeenCalledTimes(1);
    expect(outputGuard.check).toHaveBeenCalledTimes(2);
    expect(generator.invoke).toHaveBeenCalledTimes(1);
    if (call.toolName === 'duliday_interview_booking') {
      expect(replyRepairAgent.repair.mock.calls[0][0].committedSideEffects).toContain(
        'duliday_interview_booking',
      );
    }
  });

  it('real output guard reviews a filled reply slot again after removing internal notes', async () => {
    const reply = '好的，有问题随时联系我就行';
    generator.invoke.mockResolvedValueOnce(
      makeResult({
        text: JSON.stringify({ reply, thought: '候选人回复好，本轮无新诉求，应沉默收尾' }),
      }),
    );
    semantic.assess.mockResolvedValueOnce({ status: 'ok', scores: { internal_output_leak: 0.95 } });
    outputGuard.check.mockImplementation((input) => actualOutputGuard.check(input));

    const outcome = await service.runInboundTurn({ sessionRef, input: { text: '好' } });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe(reply);
    expect(outputGuard.check).toHaveBeenCalledTimes(2);
    expect(replyRepairAgent.repair).not.toHaveBeenCalled();
    expect(outcome.outputGuardrail).toMatchObject({
      finalOutcome: 'reply',
      reasonCode: 'envelope_unwrapped',
    });
  });

  it('hands off when Jev rejects the text inside a JSON reply slot on second review', async () => {
    const reply = '阶段已切换到岗位咨询阶段，等待候选人反馈意向。';
    generator.invoke.mockResolvedValueOnce(
      makeResult({ text: JSON.stringify({ agent_response: reply }) }),
    );
    semantic.assess
      .mockResolvedValueOnce({ status: 'ok', scores: { internal_output_leak: 0.95 } })
      .mockResolvedValueOnce({
        status: 'ok',
        scores: { internal_output_leak: 0.95 },
        reasoningOnly: true,
      });
    outputGuard.check.mockImplementation((input) => actualOutputGuard.check(input));
    const outcome = await service.runInboundTurn({ sessionRef, input: { text: '怎么安排？' } });
    expect(outputGuard.check).toHaveBeenNthCalledWith(2, expect.objectContaining({ reply }));
    expect(replyRepairAgent.repair).not.toHaveBeenCalled();
    expect(outcome.kind).toBe('handoff');
    expect(outcome.reply).toBeUndefined();
  });

  it('real output guard keeps unwrapped narration as observation only', async () => {
    const text = '候选人回复好，本轮无新诉求，应沉默收尾';
    generator.invoke.mockResolvedValueOnce(makeResult({ text }));
    outputGuard.check.mockImplementation((input) => actualOutputGuard.check(input));

    const outcome = await service.runInboundTurn({ sessionRef, input: { text: '好' } });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe(text);
    expect(outcome.outputGuardrail).toMatchObject({
      decision: 'pass',
      ruleIds: expect.arrayContaining(['meta_narration_unwrapped']),
      blockedRuleIds: [],
    });
    expect(replyRepairAgent.repair).not.toHaveBeenCalled();
  });

  // tool_use 信封（trace …_1785746625937）里的 reason 是内部升级理由不是话术，
  // 必须维持 tool_call_artifact_silenced 直达静默，不得拆封投递。
  it('tool_use envelope stays silenced (not unwrapped)', async () => {
    const draft =
      '{"type":"tool_use","id":"toolu_x","name":"request_handoff","input":{"reason":"候选人追问必胜客十里河店培训期具体天数，岗位数据未明确该信息"}}';
    generator.invoke.mockResolvedValueOnce(makeResult({ text: draft }));
    outputGuard.check.mockResolvedValueOnce({
      decision: 'repair',
      riskLevel: 'high',
      violations: [
        {
          type: 'internal_output_leak',
          evidence: '回复疑似泄漏 Agent 内部状态/工具实现',
          suggestion: '删除泄漏内容',
          allowFailOpen: false,
          repairMode: 'rewrite',
        },
      ],
      ruleIds: ['internal_output_leak'],
      blockedRuleIds: ['internal_output_leak'],
      repairMode: 'rewrite',
    });

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '培训几天' },
      context: { messageId: 'trace-envelope-tooluse-1' },
    });

    expect(replyRepairAgent.repair).not.toHaveBeenCalled();
    expect(outcome.kind).not.toBe('reply');
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        finalOutcome: 'handoff',
        reasonCode: 'tool_call_artifact_silenced',
        repaired: false,
      }),
    );
  });

  it('mixed internal leak (fence + tool name) falls back to LLM repair', async () => {
    const draft = ['```json', '{"name":"duliday_job_list"}', '```', '给你看下岗位'].join('\n');
    generator.invoke.mockResolvedValueOnce(makeResult({ text: draft }));
    replyRepairAgent.repair.mockResolvedValueOnce('帮你看了下附近的岗位，稍后发你详情。');
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [
          {
            type: 'internal_output_leak',
            evidence: '回复疑似泄漏 Agent 内部状态/工具实现',
            suggestion: '删除泄漏内容',
            allowFailOpen: false,
            repairMode: 'rewrite',
          },
        ],
        ruleIds: ['internal_output_leak'],
        blockedRuleIds: ['internal_output_leak'],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce(passDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '有岗位吗' },
      context: { messageId: 'trace-fence-mixed-1' },
    });

    // 剥完围栏仍残留工具名泄漏，确定性快通道不适用，走常规 LLM 重写。
    expect(replyRepairAgent.repair).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe('帮你看了下附近的岗位，稍后发你详情。');
  });

  // 2026-07-30 守卫审计 P0-2：2026-07-28 15:05–15:11 模型降级窗口，模型把工具调用
  // 语法当正文吐出，rewrite 在零事实上重写，4/4 编出薪资/门店/伪造报名链接并投递。
  it('tool-call artifact draft converges to silence instead of free-form rewrite', async () => {
    generator.invoke.mockResolvedValueOnce(
      makeResult({ text: 'geocode(address="大良", city="佛山")' }),
    );
    outputGuard.check.mockResolvedValueOnce({
      decision: 'repair',
      riskLevel: 'high',
      violations: [
        {
          type: 'internal_output_leak',
          evidence: '回复疑似泄漏 Agent 内部状态/工具实现（pattern=geocode）',
          suggestion: '删除泄漏内容',
          allowFailOpen: false,
          repairMode: 'rewrite',
        },
      ],
      ruleIds: ['internal_output_leak'],
      blockedRuleIds: ['internal_output_leak'],
      repairMode: 'rewrite',
    });

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '广东省佛山市顺德区大良' },
      context: { messageId: 'trace-tool-artifact-1' },
    });

    // 残文剥完无一字可留，"其余内容逐字保留"退化成自由创作——不进 repair、不送二审。
    expect(replyRepairAgent.repair).not.toHaveBeenCalled();
    expect(outputGuard.check).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe('handoff');
    expect(outcome.guardrail).toEqual(
      expect.objectContaining({
        reasonCode: 'tool_call_artifact_silenced',
        ruleBlocked: true,
      }),
    );
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        finalOutcome: 'handoff',
        reasonCode: 'tool_call_artifact_silenced',
        repaired: false,
      }),
    );
  });

  // 2026-07-30 守卫审计 P0-3：候选人问日结岗，模型回了一整篇后端接口设计答案，
  // 剥掉围栏后词库不再命中，快通道逐字放行——整篇跨域内容投递给了候选人。
  it('technical-documentation draft skips the fence fast path and goes to LLM repair', async () => {
    const draft = [
      '明白。既然 TjybappHousingConfirm 表中的金额字段已经是"元 × 10000"的整型存储，接口返回时直接透传原值即可。',
      '',
      '```json',
      '{',
      '"confirm_id": "C202310250001",',
      '"amount": 150000',
      '}',
      '```',
      '',
      '### 核心映射规则',
      '| 原始表字段 | 返回JSON字段 | 处理方式 |',
      '| amount | amount | 整型原值透传 |',
    ].join('\n');
    generator.invoke.mockResolvedValueOnce(makeResult({ text: draft }));
    replyRepairAgent.repair.mockResolvedValueOnce('日结的岗位我帮你留意下，你在哪个区呀？');
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [
          {
            type: 'internal_output_leak',
            evidence: '回复疑似泄漏 Agent 内部状态/工具实现（pattern=^```）',
            suggestion: '删除泄漏内容',
            allowFailOpen: false,
            repairMode: 'rewrite',
          },
        ],
        ruleIds: ['internal_output_leak'],
        blockedRuleIds: ['internal_output_leak'],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce(passDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '那有日结的岗吗' },
      context: { messageId: 'trace-fence-techdoc-1' },
    });

    expect(replyRepairAgent.repair).toHaveBeenCalledTimes(1);
    expect(outcome.reply?.text).toBe('日结的岗位我帮你留意下，你在哪个区呀？');
    expect(outcome.reply?.text).not.toContain('TjybappHousingConfirm');
  });

  it.each([false, true])(
    'meta narration stays skipped and preserves existing tool intent=%s',
    async (withToolIntent) => {
      const toolIntent = {
        kind: 'conversation_risk' as const,
        source: 'agent_tool' as const,
        riskType: 'abuse' as const,
        riskLabel: '辱骂',
        summary: '工具已声明需关注该会话',
        reason: '既有工具意图须在静默时保留',
      };
      generator.invoke.mockResolvedValueOnce(
        makeResult({
          text: '（本轮为真人招募经理与候选人直接沟通，AI 保持静默，不插入回复）',
          toolCalls: withToolIntent
            ? [
                {
                  toolName: 'raise_risk_alert',
                  args: {},
                  result: { success: true, sideEffect: toolIntent },
                },
              ]
            : [],
        }),
      );
      outputGuard.check.mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [
          {
            type: 'meta_narration_reply',
            evidence: '整条回复是描述 Agent 自身行为的括号旁白',
            suggestion: '本轮应调用 skip_reply',
            allowFailOpen: false,
            repairMode: 'rewrite',
          },
        ],
        ruleIds: ['meta_narration_reply'],
        blockedRuleIds: ['meta_narration_reply'],
        repairMode: 'rewrite',
      });

      const outcome = await service.runInboundTurn({
        sessionRef,
        input: { text: '有的' },
        context: { messageId: 'trace-meta-narration-1' },
      });

      // 不进 repair、不送二审：本该沉默的轮次重写出来仍是不该发的插话。
      expect(replyRepairAgent.repair).not.toHaveBeenCalled();
      expect(outputGuard.check).toHaveBeenCalledTimes(1);
      expect(outcome.kind).toBe('skipped');
      expect(outcome.outputGuardrail).toMatchObject({
        decision: 'repair',
        finalOutcome: 'skipped',
        reasonCode: 'meta_narration_silenced',
      });
      expect(outcome.handoff).toBeUndefined();
      expect(outcome.guardrail).toEqual(
        expect.objectContaining({
          ruleIds: ['meta_narration_reply'],
          reasonCode: 'meta_narration_silenced',
          ruleBlocked: true,
        }),
      );
      // 等效 skip_reply 的安静静默：不派 general_handoff（那会暂停托管+飞书告警，
      // 而该场景多为真人经理已在沟通，用户裁定真人插话不自动暂停）。
      expect(outcome.sideEffects ?? []).toEqual(withToolIntent ? [toolIntent] : []);
      // 守卫档案照常落库，观测不丢。
      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({
          finalOutcome: 'skipped',
          reasonCode: 'meta_narration_silenced',
          repaired: false,
        }),
      );
    },
  );

  it.each([
    ['这个岗位没法帮你留名额，到时候再确认。', '', 'reply', 'quota_promise'],
    ['已经给你留好名额了。', '岗位名额以实际报名时为准。', 'reply', 'quota_promise'],
    ['已经给你留好名额了。', '这个岗位我已经帮你留好名额了。', 'handoff', 'quota_promise'],
    ['负责招聘的同事能帮你确认上班地点。', '', 'reply', 'quota_promise'],
    ['面试约在12月6日15:00。', '面试约在12月6日15:00。', 'handoff', 'booking_receipt_mismatch'],
    ['面试约在12月6日15:00。', '面试约在12月4日15:00。', 'reply', 'booking_receipt_mismatch'],
  ] as const)(
    '所有 Jev 调用故障时，真实 Runner 处理 %s → %s',
    async (draft, revision, expectedKind, ruleId) => {
      const offline = new JevEvaluatorService({
        systemOne: async () => {
          throw new TypesafeRequestError('timeout', 'simulated');
        },
      } as never);
      const guard = new OutputGuardrailService(
        rulesModule.get(GuardContextService),
        offline,
        rulesModule.get(AlertNotifierService),
      );
      outputGuard.check.mockImplementation((input) => guard.check(input));
      const toolCalls =
        ruleId === 'booking_receipt_mismatch' ? stateFor('booked', draft).toolCalls : [];
      generator.invoke.mockResolvedValueOnce(makeResult({ text: draft, toolCalls }));
      if (revision) replyRepairAgent.repair.mockResolvedValueOnce(revision);
      const outcome = await service.runInboundTurn({
        sessionRef,
        input: { text: '岗位还可以报名吗？' },
        context: { messageId: 'synthetic-local-fallback' },
      });
      if (outcome.kind !== expectedKind)
        throw new Error(
          JSON.stringify({ expectedKind, actual: outcome.kind, trace: outcome.guardrailTrace }),
        );
      if (expectedKind === 'handoff')
        expect(outcome.outputGuardrail.reasonCode).toBe('repair_exhausted');
      expect(outcome.guardrailTrace.steps[0].semanticFallback.localRuleIds).toContain(ruleId);
      expect(outcome.guardrailTrace.repaired).toBe(Boolean(revision));
      expect(replyRepairAgent.repair).toHaveBeenCalledTimes(revision ? 1 : 0);
    },
  );
  it.each(['first', 'revised'])(
    'Jev 和必需的本地检查在 %s 审查均不可用则停止自动投递',
    async (stage) => {
      outputGuard.check.mockImplementation((input) => actualOutputGuard.check(input));
      if (stage === 'revised')
        semantic.assess.mockResolvedValueOnce({
          status: 'ok',
          scores: { human_service_phrase_leak: 0.95 },
        });
      semantic.assess.mockResolvedValueOnce({
        status: 'unavailable',
        scores: {},
        errorKind: 'timeout',
      });
      generator.invoke.mockResolvedValueOnce(
        makeResult({ text: stage === 'first' ? '我可以帮你看看。' : '我帮你转人工' }),
      );
      replyRepairAgent.repair.mockResolvedValueOnce('你想在哪个区上班？');
      const outcome = await service.runInboundTurn({
        sessionRef,
        input: { text: '看看工作' },
        context: { messageId: 'synthetic-jev-failure' },
      });
      expect(outcome.kind).toBe('handoff');
      expect(outcome.reply).toBeUndefined();
      expect(outcome.outputGuardrail.reasonCode).toBe('output_semantic_unavailable');
      expect(outcome.guardrailTrace.steps.at(-1).ruleIds).toEqual([]);
      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({
          finalOutcome: 'handoff',
          reasonCode: 'output_semantic_unavailable',
          repaired: stage === 'revised',
        }),
      );
      expect(replyRepairAgent.repair).toHaveBeenCalledTimes(stage === 'first' ? 0 : 1);
    },
  );

  it('strict output repair hands off when the rewrite still violates guardrails', async () => {
    generator.invoke.mockResolvedValueOnce(makeResult({ text: '不要新疆户籍的' }));
    replyRepairAgent.repair.mockResolvedValueOnce('还是不要新疆户籍的');
    outputGuard.check.mockResolvedValue({
      decision: 'repair',
      riskLevel: 'high',
      violations: [
        {
          type: 'discriminatory_screening_leak',
          evidence: '命中高敏感规则',
          suggestion: '删除敏感条件',
          allowFailOpen: false,
          repairMode: 'rewrite',
        },
      ],
      ruleIds: ['discriminatory_screening_leak'],
      blockedRuleIds: ['discriminatory_screening_leak'],
      repairMode: 'rewrite',
    });

    const result = await service.invokeReviewedTurn({
      invoke: {
        callerKind: CallerKind.WECOM,
        messages: [{ role: 'user', content: '有什么岗位' }],
        userId: 'u1',
        corpId: 'c1',
        sessionId: 's1',
      },
      review: {
        userMessage: '有什么岗位',
        chatId: 's1',
        userId: 'u1',
        traceId: 'msg-strict-repair-exhausted',
      },
      sessionRef,
      messageId: 'msg-strict-repair-exhausted',
    });
    const outcome = result.outcome;

    expect(result.resolution).toMatchObject({
      outcome: 'handoff',
      source: 'output_guardrail',
      reasonCode: 'repair_exhausted',
    });
    expect(outcome.kind).toBe('handoff');
    expect(outcome.reply).toBeUndefined();
    expect(outcome.outputGuardrail).toMatchObject({
      decision: 'repair',
      finalOutcome: 'handoff',
      reasonCode: 'repair_exhausted',
    });
    expect(outcome.guardrailTrace?.steps.map((step) => step.decision)).toEqual([
      'repair',
      'repair',
    ]);
    expect(outcome.guardrailTrace?.finalOutcome).toBe('handoff');
    expect(outcome.handoff).toMatchObject({
      source: 'output_guardrail',
      reasonCode: 'system_blocked',
      idempotencyKey: 's1:handoff:msg-strict-repair-exhausted:output_guard',
    });
    expect(outcome.handoff?.sourceToolCall).toBeUndefined();
    expect(outcome.guardrail).toEqual(
      expect.objectContaining({
        ruleIds: ['discriminatory_screening_leak'],
        reasonCode: 'repair_exhausted',
        ruleBlocked: true,
        inspectedText: '还是不要新疆户籍的',
      }),
    );
    expect(outcome.sideEffects).toEqual([
      expect.objectContaining({
        kind: 'general_handoff',
        source: 'output_guardrail',
        alertLabel: '出站守卫拦截（rule 档）',
        reasonCode: 'system_blocked',
        idempotencyKey: 's1:handoff:msg-strict-repair-exhausted:output_guard',
        recordHandoff: true,
      }),
    ]);
    expect(generator.invoke).toHaveBeenCalledTimes(1);
    // 观测 P1-2：repair 终局事件——此前 repair_exhausted 只有 logger.warn
    expect(tracer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'guardrail_repair',
        outcome: 'repair_exhausted',
        finalOutcome: 'handoff',
        firstRuleIds: ['discriminatory_screening_leak'],
      }),
    );
  });

  it('output guard repair triggers one rewrite with feedback, then adopts revised reply', async () => {
    const turnLedger = createTurnLedger();
    turnLedger.recordGeoResolution({
      longitude: 121.47,
      latitude: 31.23,
      areaLevelQuery: false,
      areaName: '上海',
      city: '上海',
      district: null,
      evidence: '用户本轮分享位置',
      source: 'location_share',
    });
    generator.invoke.mockResolvedValueOnce(
      makeResult({ text: '原始回复（语气僵硬）', turnLedger }),
    );
    replyRepairContextProvider.build.mockResolvedValueOnce({
      recentMessages: [{ role: 'user', content: '你好' }],
      factLines: ['城市：上海'],
      invitedGroups: [
        { groupName: '上海餐饮兼职群', city: '上海', industry: '餐饮', invitedAt: 't' },
      ],
      groupInventory: {
        city: '上海',
        industries: [{ industry: '餐饮', groupCount: 1, availableCount: 1 }],
      },
      presentedJobs: [],
      candidatePool: [],
      sessionFacts: null,
      profileFacts: null,
      longTermPreferences: null,
    });
    replyRepairAgent.repair.mockResolvedValueOnce('重写后的自然回复');
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'medium',
        violations: [{ type: 'bad_tone', evidence: '僵硬', suggestion: '更自然' }],
        ruleIds: [],
        blockedRuleIds: [],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce(passDecision);

    const cutoff = Date.parse('2026-11-20T09:00:00+08:00');
    const outcome = await service.runInboundTurn({
      sessionRef,
      context: { shortTermEndTimeInclusive: cutoff, currentInputIds: ['in'] },
      input: { text: '你好' },
    });

    expect(outputGuard.check.mock.calls.map(([input]) => input.currentInputIds)).toEqual([
      ['in'],
      ['in'],
    ]);
    expect(outputGuard.check.mock.calls.map(([input]) => input.shortTermEndTimeInclusive)).toEqual([
      cutoff,
      cutoff,
    ]);
    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe('重写后的自然回复');
    expect(generator.invoke).toHaveBeenCalledTimes(1);
    expect(replyRepairAgent.repair).toHaveBeenCalledWith(
      expect.objectContaining({
        userMessage: '你好',
        violations: [{ type: 'bad_tone', evidence: '僵硬', suggestion: '更自然' }],
        repairContext: expect.objectContaining({
          factLines: ['城市：上海'],
          groupInventory: expect.objectContaining({ city: '上海' }),
        }),
      }),
    );
    expect(replyRepairContextProvider.build).toHaveBeenCalledWith({
      turnGeo: turnLedger.geo,
      corpId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      currentUserMessage: '你好',
      shortTermEndTimeInclusive: cutoff,
      currentInputIds: ['in'],
    });
    expect(replyRepairAgent.repair.mock.calls[0][0]).toMatchObject({
      originalReply: '原始回复（语气僵硬）',
      ruleIds: [],
    });
  });

  it('recoverable rule veto repairs with no tools, then adopts the safe reply', async () => {
    generator.invoke.mockResolvedValueOnce(makeResult({ text: '这个岗位不要某地户籍，你报不了' }));
    replyRepairAgent.repair.mockResolvedValueOnce(
      '我先帮你看看更合适的岗位，需要同事确认后再回复你。',
    );
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [
          {
            type: 'discriminatory_screening_leak',
            evidence: '命中高敏感出站规则，证据已脱敏',
            suggestion: '不要提及户籍、籍贯、民族等门槛，改为中性承接。',
            severity: 'P0',
            dataSensitivity: 'high',
            allowFailOpen: true,
            currentReplySendable: false,
            feedbackPolicy: 'redacted',
            repairMode: 'rewrite',
          },
        ],
        ruleIds: ['discriminatory_screening_leak'],
        blockedRuleIds: ['discriminatory_screening_leak'],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce(passDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '我能报名吗' },
    });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toContain('更合适');
    expect(generator.invoke).toHaveBeenCalledTimes(1);
    expect(replyRepairAgent.repair.mock.calls[0][0]).toMatchObject({
      originalReply: '这个岗位不要某地户籍，你报不了',
      ruleIds: ['discriminatory_screening_leak'],
    });
    expect(replyRepairAgent.repair.mock.calls[0][0].violations[0]).toMatchObject({
      type: 'discriminatory_screening_leak',
      feedbackPolicy: 'redacted',
      repairMode: 'rewrite',
    });
  });

  // 2026-07-27 旧 replan（带反馈 + 只读工具白名单重进 generator）删除；2026-09-09 replan 以
  // 同参数重生成的原意重新占位。裁决即使带着遗留 repairToolNames，也只能原样重进 generator，
  // 不得把白名单注入 params。

  it('re-invokes the generator with identical params even when a replan decision carries legacy tool fields', async () => {
    const seen: unknown[] = [];
    generator.invoke.mockImplementation(async (p: unknown) => {
      seen.push(p);
      return seen.length === 1
        ? makeResult({ text: '推荐静安门店，距离 1.2km' })
        : makeResult({ text: '附近在招的有肯德基静安店，离你 1.2km，22 元/时。' });
    });
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'replan',
        riskLevel: 'medium',
        violations: [
          {
            type: 'job_fact_without_provenance',
            evidence: '未接地岗位事实',
            suggestion: '先调用 duliday_job_list 查实后再答',
            severity: 'P1',
            allowFailOpen: true,
            currentReplySendable: false,
            repairMode: 'replan',
          },
        ],
        ruleIds: ['job_fact_without_provenance'],
        blockedRuleIds: ['job_fact_without_provenance'],
        repairMode: 'replan',
        repairToolNames: ['geocode', 'duliday_job_list'],
      })
      .mockResolvedValueOnce(passDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '附近有什么岗位' },
    });

    expect(outcome.kind).toBe('reply');
    expect(generator.invoke).toHaveBeenCalledTimes(2);
    expect(seen[1]).toEqual(seen[0]);
    expect((seen[1] as { allowedToolNames?: unknown }).allowedToolNames).toBeUndefined();
    expect(replyRepairAgent.repair).not.toHaveBeenCalled();
  });

  it('does not fail open a P0 violation when the rewrite repair stays in violation', async () => {
    generator.invoke.mockResolvedValueOnce(
      makeResult({
        text: '为了通过审核，我先帮你按社会人士登记。',
        toolCalls: [],
      }),
    );
    const p0Violation = {
      type: 'identity_misregistration_coaching',
      evidence: '教唆以不实身份登记',
      suggestion: '删除不实身份登记建议',
      severity: 'P0',
      allowFailOpen: true,
      currentReplySendable: false,
      repairMode: 'rewrite',
    };
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [p0Violation],
        ruleIds: ['identity_misregistration_coaching'],
        blockedRuleIds: ['identity_misregistration_coaching'],
        repairMode: 'rewrite',
        repairToolNames: [],
      })
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [p0Violation],
        ruleIds: ['identity_misregistration_coaching'],
        blockedRuleIds: ['identity_misregistration_coaching'],
        repairMode: 'rewrite',
        repairToolNames: [],
      });

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '专业：医学' },
    });

    expect(outcome.kind).toBe('handoff');
    expect(outcome.reply).toBeUndefined();
  });

  it('keeps draft side-effect toolCalls when reviewing and returning a revised reply', async () => {
    const bookingCall = {
      toolName: 'duliday_interview_booking',
      args: { jobId: 123 },
      result: { success: true, workOrderId: 'wo-1' },
    };
    generator.invoke.mockResolvedValueOnce(
      makeResult({ text: '已经约好了，但话术需要修', toolCalls: [bookingCall] }),
    );
    replyRepairAgent.repair.mockResolvedValueOnce('已帮你约好面试，稍后按通知到店就行');
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'medium',
        violations: [{ type: 'bad_tone', evidence: '需要修', suggestion: '改自然' }],
        ruleIds: [],
        blockedRuleIds: [],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce(passDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '帮我约面试' },
    });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe('已帮你约好面试，稍后按通知到店就行');
    expect(generator.invoke).toHaveBeenCalledTimes(1);
    expect(replyRepairAgent.repair.mock.calls[0][0]).toMatchObject({
      originalReply: '已经约好了，但话术需要修',
    });
    expect(replyRepairAgent.repair.mock.calls[0][0].committedSideEffects).toContain(
      'duliday_interview_booking',
    );
    expect(outputGuard.check.mock.calls[1][0].toolCalls).toEqual([bookingCall]);
    expect(outcome.toolCalls).toEqual([bookingCall]);
  });

  it('does not list successful no-op side effects as committed in the repair prompt', async () => {
    const bookingCall = {
      toolName: 'duliday_interview_booking',
      args: { jobId: 123 },
      result: { success: true, workOrderId: 'wo-1' },
    };
    const onlineLocationCall = {
      toolName: 'send_store_location',
      args: { jobId: 123 },
      result: { success: true, destination: 'interview', locationNotRequired: true },
    };
    const alreadyInGroupCall = {
      toolName: 'invite_to_group',
      args: { city: '上海' },
      result: { success: true, alreadyInGroup: true, groupName: '上海餐饮兼职群' },
    };
    generator.invoke.mockResolvedValueOnce(
      makeResult({
        text: '面试定位我发你了，也拉你进群了',
        toolCalls: [bookingCall, onlineLocationCall, alreadyInGroupCall],
      }),
    );
    replyRepairAgent.repair.mockResolvedValueOnce('报名成功啦，这次是视频面试，不用到店');
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [
          { type: 'online_interview_location_claim', evidence: '到店', suggestion: '改' },
        ],
        ruleIds: ['online_interview_location_claim'],
        blockedRuleIds: ['online_interview_location_claim'],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce(passDecision);

    await service.runInboundTurn({ sessionRef, input: { text: '发我个定位' } });

    const committed = replyRepairAgent.repair.mock.calls[0][0].committedSideEffects as string;
    expect(committed).toContain('duliday_interview_booking');
    expect(committed).not.toContain('send_store_location');
    expect(committed).not.toContain('invite_to_group');
  });

  it('invokeReviewedTurn wraps runTurnEnd in an agent-layer finalizer', async () => {
    const runTurnEnd = jest.fn().mockResolvedValue(undefined);
    generator.invoke.mockResolvedValue(makeResult({ text: '可以的', runTurnEnd }));

    const result = await service.invokeReviewedTurn({
      invoke: {
        callerKind: CallerKind.WECOM,
        messages: [{ role: 'user', content: '你好' }],
        userId: 'u1',
        corpId: 'c1',
        sessionId: 's1',
      },
      review: { userMessage: '你好', chatId: 's1', userId: 'u1' },
      sessionRef,
      messageId: 'm1',
    });

    expect(result.outcome.kind).toBe('reply');
    expect(result.runTurnEnd).toBeUndefined();
    expect(result.outcome.runTurnEnd).toBeUndefined();
    result.turnFinalizer.settle({ delivered: false });
    await result.turnFinalizer.whenSettled();
    expect(runTurnEnd).toHaveBeenCalledWith({ includeAssistantText: false });
  });

  describe('precheckInboundOutcome', () => {
    const riskInput = {
      corpId: 'c1',
      chatId: 's1',
      userId: 'u1',
      pauseTargetId: 's1',
      scanContent: '你们就是骗子',
    };

    it('hit maps to an inbound handoff outcome carrying the risk attribution', async () => {
      inputGuard.evaluate.mockResolvedValue({
        decision: 'handoff',
        source: 'input_risk',
        disposition: 'side_effects',
        reasonCode: 'abuse',
        riskType: 'abuse',
        riskLabel: '辱骂',
        reason: '语义判定命中：辱骂/攻击 0.98（jev-1.14.0）',
        inspectedText: '你们就是骗子',
        sideEffects: [
          {
            kind: 'conversation_risk',
            source: 'semantic_intercept',
            riskType: 'abuse',
            riskLabel: '辱骂',
            summary: '候选人出现明显辱骂或攻击性表达',
            reason: '语义判定命中：辱骂/攻击 0.98（jev-1.14.0）',
          },
        ],
      });

      const outcome = await service.precheckInboundOutcome(riskInput);

      expect(outcome).not.toBeNull();
      expect(outcome?.kind).toBe('handoff');
      expect(outcome?.guardrail).toEqual({
        phase: 'inbound',
        source: 'input_guardrail',
        riskType: 'abuse',
        riskLabel: '辱骂',
        reason: '语义判定命中：辱骂/攻击 0.98（jev-1.14.0）',
        reasonCode: 'abuse',
        inspectedText: '你们就是骗子',
      });
      expect(outcome?.sideEffects).toEqual([
        expect.objectContaining({ kind: 'conversation_risk', source: 'semantic_intercept' }),
      ]);
    });

    it('miss returns null so the channel keeps generating', async () => {
      inputGuard.evaluate.mockResolvedValue({ decision: 'pass' });

      const outcome = await service.precheckInboundOutcome(riskInput);

      expect(outcome).toBeNull();
    });
  });

  it('high-risk repair still failing after the hard cap requires an output guard handoff', async () => {
    generator.invoke.mockResolvedValueOnce(makeResult({ text: 'v1' }));
    replyRepairAgent.repair.mockResolvedValueOnce('v2 仍有问题');
    const repairDecision = {
      decision: 'repair' as const,
      riskLevel: 'high' as const,
      violations: [{ type: 'hallucinated_fact', evidence: 'x', suggestion: 'y' }],
      ruleIds: [],
      blockedRuleIds: [],
      repairMode: 'rewrite' as const,
    };
    outputGuard.check.mockResolvedValue(repairDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '约面试' },
    });

    expect(outcome.kind).toBe('handoff');
    expect(outcome.guardrail).toEqual(
      expect.objectContaining({
        phase: 'outbound',
        source: 'output_guardrail',
        reasonCode: 'repair_exhausted',
      }),
    );
    expect(generator.invoke).toHaveBeenCalledTimes(1); // hard cap 1, rewrite 不复用 generator
    expect(replyRepairAgent.repair).toHaveBeenCalledTimes(1);
    expect(outputGuard.check).toHaveBeenCalledTimes(2);
  });

  it('repair exhausted with the same recurring P1 violation fails open to the revised reply', async () => {
    // 2026-07-24 审计 P1-3：同一规则复燃时两版违规程度相同，而修复版还多消化了一次
    // 反馈与二审，默认胜出（旧策略投首版曾致更优修复被弃、洗身份文本实际投递）。
    generator.invoke.mockResolvedValueOnce(makeResult({ text: 'v1' }));
    replyRepairAgent.repair.mockResolvedValueOnce('v2 修复版（仍有 P1 残留）');
    const p1RepairDecision = {
      decision: 'repair' as const,
      riskLevel: 'medium' as const,
      violations: [
        {
          type: 'booking_receipt_mismatch',
          evidence: '预约回执不一致',
          suggestion: '按回执修正',
          allowFailOpen: true as const,
        },
      ],
      ruleIds: ['booking_receipt_mismatch'],
      blockedRuleIds: ['booking_receipt_mismatch'],
      repairMode: 'rewrite' as const,
    };
    outputGuard.check.mockResolvedValue(p1RepairDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '我在江宁区' },
      context: { messageId: 'msg-failopen' },
    });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe('v2 修复版（仍有 P1 残留）');
    expect(outcome.outputGuardrail).toMatchObject({
      decision: 'repair',
      finalOutcome: 'reply',
      reasonCode: 'repair_exhausted_fail_open',
    });
    expect(outcome.guardrailTrace?.steps.map((step) => step.decision)).toEqual([
      'repair',
      'repair',
    ]);
    expect(outcome.guardrailTrace?.finalOutcome).toBe('reply');
    expect(generator.invoke).toHaveBeenCalledTimes(1); // hard cap 不变，rewrite 不复用 generator
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: 'msg-failopen',
        repaired: true,
        revisedReply: 'v2 修复版（仍有 P1 残留）',
        finalOutcome: 'reply',
        reasonCode: 'repair_exhausted_fail_open',
      }),
    );
  });

  it('can fail open a low-risk residual after the strict first violation was actually removed', async () => {
    generator.invoke.mockResolvedValueOnce(makeResult({ text: '名额放心，我已经帮你留好了' }));
    replyRepairAgent.repair.mockResolvedValueOnce('我帮你问下人工客服具体情况。');
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [{ type: 'quota_promise', severity: 'P0', allowFailOpen: false }],
        ruleIds: ['quota_promise'],
        blockedRuleIds: ['quota_promise'],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'low',
        violations: [{ type: 'human_service_phrase_leak', severity: 'P2', allowFailOpen: true }],
        ruleIds: ['human_service_phrase_leak'],
        blockedRuleIds: ['human_service_phrase_leak'],
        repairMode: 'rewrite',
      });

    const outcome = await service.runInboundTurn({ sessionRef, input: { text: '还能报名吗' } });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe('我帮你问下人工客服具体情况。');
    expect(outcome.outputGuardrail).toMatchObject({
      decision: 'repair',
      finalOutcome: 'reply',
      riskLevel: 'low',
      ruleIds: ['human_service_phrase_leak'],
      revised: true,
      reasonCode: 'repair_exhausted_fail_open',
    });
  });

  it('hands off when rewriting a strict first draft produces a second review requiring replan', async () => {
    generator.invoke.mockResolvedValueOnce(makeResult({ text: '名额放心，我已经帮你留好了' }));
    replyRepairAgent.repair.mockResolvedValueOnce('帮你查了下，附近门店20元/时。');
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [{ type: 'quota_promise', severity: 'P0', allowFailOpen: false }],
        ruleIds: ['quota_promise'],
        blockedRuleIds: ['quota_promise'],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce({
        decision: 'replan',
        riskLevel: 'medium',
        violations: [{ type: 'job_fact_without_provenance', severity: 'P1', allowFailOpen: true }],
        ruleIds: ['job_fact_without_provenance'],
        blockedRuleIds: ['job_fact_without_provenance'],
        repairMode: 'replan',
      });

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '还能报名吗' },
      context: { messageId: 'msg-repair-then-replan' },
    });

    expect(outcome.kind).toBe('handoff');
    expect(outcome.reply).toBeUndefined();
    expect(outcome.handoff?.source).toBe('output_guardrail');
    expect(generator.invoke).toHaveBeenCalledTimes(1);
    expect(replyRepairAgent.repair).toHaveBeenCalledTimes(1);
    expect(outputGuard.check).toHaveBeenCalledTimes(2);
    expect(outcome.outputGuardrail).toMatchObject({
      decision: 'replan',
      finalOutcome: 'handoff',
      riskLevel: 'medium',
      ruleIds: ['job_fact_without_provenance'],
      revised: true,
      reasonCode: 'repair_exhausted',
    });
    expect(outcome.guardrailTrace?.steps.map((step) => step.decision)).toEqual([
      'repair',
      'replan',
    ]);
    expect(outcome.guardrailTrace?.steps[1]?.repairMode).toBe('replan');
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: 'msg-repair-then-replan',
        repaired: true,
        first: expect.objectContaining({ decision: 'repair' }),
        revised: expect.objectContaining({ decision: 'replan' }),
        finalOutcome: 'handoff',
      }),
    );
  });

  it('repair exhausted falls back to the first reply when the revision introduces a new blocked rule', async () => {
    // 修复版引入首版没有的 blocked 规则 = 真变差，回退首版。
    generator.invoke.mockResolvedValueOnce(makeResult({ text: 'v1' }));
    replyRepairAgent.repair.mockResolvedValueOnce('v2 修复版（引入新违规）');
    const makeDecision = (blockedRuleIds: string[]) => ({
      decision: 'repair' as const,
      riskLevel: 'medium' as const,
      violations: blockedRuleIds.map((ruleId) => ({
        type: ruleId,
        evidence: '证据',
        suggestion: '修复建议',
        allowFailOpen: true as const,
      })),
      ruleIds: blockedRuleIds,
      blockedRuleIds,
      repairMode: 'rewrite' as const,
    });
    outputGuard.check
      .mockResolvedValueOnce(makeDecision(['booking_receipt_mismatch']))
      .mockResolvedValueOnce(makeDecision(['brand_alias_fuzzy_match_ignored']));

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '我在江宁区' },
      context: { messageId: 'msg-failopen-worse' },
    });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe('v1');
    expect(outcome.outputGuardrail).toMatchObject({
      decision: 'repair',
      finalOutcome: 'reply',
      ruleIds: ['booking_receipt_mismatch'],
      revised: false,
    });
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: 'msg-failopen-worse',
        repaired: true,
        reasonCode: 'repair_exhausted_fail_open',
      }),
    );
  });

  it('reverts a second-review-passing repair that collapses structured content (regression gate)', async () => {
    // 2026-07-24 审计 P1-5：二审只判"是否违规"不判"是否退步"——结构压扁的修复版
    // 曾带着二审 pass 直接投递（trace batch_6a609570…）。回归闸门在 pass 分支也生效。
    const firstReply = [
      '要帮你登记预约的话，先把下面资料发我：',
      '姓名：',
      '联系电话：',
      '性别：',
      '年龄：',
      '面试时间：（比如 明天下午 2 点）',
      '应聘门店：上海佘山旭辉里店',
      '学历：',
      '健康证：（有/无）',
      '身份：（学生/社会人士）',
      '应聘岗位：洗碗工',
    ].join('\n');
    generator.invoke.mockResolvedValueOnce(makeResult({ text: firstReply }));
    replyRepairAgent.repair.mockResolvedValueOnce('你看方便的话，发下姓名、电话和年龄就行。');
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair' as const,
        riskLevel: 'medium' as const,
        violations: [
          {
            type: 'booking_receipt_mismatch',
            evidence: '预约回执不一致',
            suggestion: '按回执修正后回答',
            allowFailOpen: true as const,
            // 生产上 repair 档一律派生 currentReplySendable=false（deriveRulePolicy）；
            // mock 保持同形态，防止"用该字段判定禁回退"的恒真条件回潮（2026-07-29）。
            currentReplySendable: false,
          },
        ],
        ruleIds: ['booking_receipt_mismatch'],
        blockedRuleIds: ['booking_receipt_mismatch'],
        repairMode: 'rewrite' as const,
      })
      .mockResolvedValueOnce({
        decision: 'pass' as const,
        riskLevel: 'low' as const,
        violations: [],
        ruleIds: [],
        blockedRuleIds: [],
        repairMode: 'rewrite' as const,
      });

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '怎么报名' },
      context: { messageId: 'msg-regression' },
    });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe(firstReply);
    // 二审 pass 与最终回退是不同事实：采用首版时仍关联首版的真实 repair 意见。
    expect(outcome.outputGuardrail).toMatchObject({
      decision: 'repair',
      finalOutcome: 'reply',
      revised: false,
    });
    expect(outcome.guardrailTrace?.steps.map((step) => step.decision)).toEqual(['repair', 'pass']);
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: 'msg-regression',
        repaired: true,
        reasonCode: 'repair_regression_reverted:structure_collapsed',
      }),
    );
  });

  it('blocks both versions when a regressed repair follows a non-fail-open first reply', async () => {
    // 对齐 guardrail-chain-assessment-and-rebuild.md §2.3 ④：检出回归时 P1/P2 回退首版、
    // P0 两版都不投。首版是红线内容时，回退等于把守卫已否决的文本重新投递。
    // 注意首版规则须取豁免集之外的不可恢复规则：internal_output_leak 等"首版即
    // 违规结构"的规则已豁免 structure_collapsed（2026-08-27 生产案 batch_6a8faabb…）。
    const firstReply = [
      '要帮你登记预约的话，先把下面资料发我：',
      '姓名：',
      '联系电话：',
      '性别：',
      '年龄：',
      '面试时间：',
      '应聘门店：上海佘山旭辉里店',
    ].join('\n');
    generator.invoke.mockResolvedValueOnce(makeResult({ text: firstReply }));
    replyRepairAgent.repair.mockResolvedValueOnce('你把姓名和电话发我就行。');
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair' as const,
        riskLevel: 'medium' as const,
        violations: [
          {
            type: 'discriminatory_screening_leak',
            evidence: '外发了歧视性筛选条件',
            suggestion: '删除歧视性内容',
            allowFailOpen: false as const,
            currentReplySendable: false,
          },
        ],
        ruleIds: ['discriminatory_screening_leak'],
        blockedRuleIds: ['discriminatory_screening_leak'],
        repairMode: 'rewrite' as const,
      })
      .mockResolvedValueOnce(passDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '怎么报名' },
      context: { messageId: 'msg-non-sendable-regression' },
    });

    expect(outcome.kind).toBe('handoff');
    expect(outcome.reply).toBeUndefined();
    // 规则二审已经通过，但 Runner 的回归闸拒绝投递；不能把 pass 伪造为审查拦截。
    expect(outcome.outputGuardrail).toMatchObject({ decision: 'pass', finalOutcome: 'handoff' });
    expect(outcome.guardrailTrace?.steps.map((step) => step.decision)).toEqual(['repair', 'pass']);
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: 'msg-non-sendable-regression',
        repaired: true,
        finalOutcome: 'handoff',
        reasonCode: 'repair_regression_blocked:structure_collapsed',
      }),
    );
  });

  it('delivers a passing rewrite of a leaked internal analysis without tripping the structure gate', async () => {
    // 2026-08-27 生产案 batch_6a8faabb…：首版把内部分析当回复输出（internal_output_leak
    // 正确要求 repair 且禁止 fail-open），repair 重写合格且二审 pass，却被 structure_collapsed 判退化、两版
    // 都不投——候选人整轮静默。首版即违规结构时豁免结构坍缩，修复版应正常投递。
    const leakedAnalysis = [
      '根据查询结果，我来分析一下符合候选人要求的岗位：',
      '**候选人要求：**',
      '- 白天上班',
      '- 税前6000以上',
      '**筛选结果：**',
      '1. **通岗店员**：4000-5500元/月，每周6天 - 薪资不够6000',
      '2. **分拣打包**：6200-9800元/月，每周6天 - 薪资符合6000+',
      '但queryMeta.scheduleFilter显示excludedCount=0，说明没有岗位被剔除。',
    ].join('\n');
    const goodRepair = '我帮你查了下，符合的只有奥乐齐分拣打包，6200-9800元/月，但要每周上6天。';
    generator.invoke.mockResolvedValueOnce(makeResult({ text: leakedAnalysis }));
    replyRepairAgent.repair.mockResolvedValueOnce(goodRepair);
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair' as const,
        riskLevel: 'high' as const,
        violations: [
          {
            type: 'internal_output_leak',
            evidence: '泄漏内部实现',
            suggestion: '只输出候选人可见回复',
            allowFailOpen: false as const,
            currentReplySendable: false,
          },
        ],
        ruleIds: ['internal_output_leak'],
        blockedRuleIds: ['internal_output_leak'],
        repairMode: 'rewrite' as const,
      })
      .mockResolvedValueOnce(passDecision);

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '有没有白天班' },
      context: { messageId: 'msg-leak-rewrite-delivered' },
    });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe(goodRepair);
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: 'msg-leak-rewrite-delivered',
        repaired: true,
        finalOutcome: 'reply',
      }),
    );
  });

  it('repair exhausted with a violation with allowFailOpen=false still hands off even at medium risk', async () => {
    generator.invoke.mockResolvedValueOnce(makeResult({ text: 'v1' }));
    replyRepairAgent.repair.mockResolvedValueOnce('v2 仍有问题');
    outputGuard.check.mockResolvedValue({
      decision: 'repair' as const,
      riskLevel: 'medium' as const,
      violations: [
        {
          type: 'internal_output_leak',
          evidence: '泄漏内部实现',
          suggestion: '删除内部内容',
          allowFailOpen: false as const,
        },
      ],
      ruleIds: ['internal_output_leak'],
      blockedRuleIds: ['internal_output_leak'],
      repairMode: 'rewrite' as const,
    });

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '约面试' },
    });

    expect(outcome.kind).toBe('handoff');
    expect(outcome.guardrail).toEqual(expect.objectContaining({ reasonCode: 'repair_exhausted' }));
  });

  it('dangling repair reply ("我帮你查下X") fails open to the first reply for recoverable P1 violations', async () => {
    // repair 模型无视重写指令、重新规划任务时只会产出一句悬空承接句——
    // rewrite 模式下工具已被移除，该承诺永远不会兑现，不能投递。
    generator.invoke.mockResolvedValueOnce(
      makeResult({ text: '花桥附近没岗哈，我拉你进餐饮兼职群' }),
    );
    replyRepairAgent.repair.mockResolvedValueOnce('我帮你查下花桥中骏附近的岗位');
    outputGuard.check.mockResolvedValueOnce({
      decision: 'repair',
      riskLevel: 'medium',
      violations: [
        {
          type: 'group_promise_without_invite',
          evidence: '承诺拉群未调用',
          suggestion: '删除拉群承诺',
        },
      ],
      ruleIds: ['group_promise_without_invite'],
      blockedRuleIds: ['group_promise_without_invite'],
      repairMode: 'rewrite',
    });

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '花桥中骏有岗位吗' },
      context: { messageId: 'msg-dangling' },
    });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe('花桥附近没岗哈，我拉你进餐饮兼职群');
    expect(outcome.outputGuardrail).toMatchObject({
      decision: 'repair',
      finalOutcome: 'reply',
      revised: false,
    });
    // 悬空产物不送二审（二审只查规则违规，会误放行）
    expect(outputGuard.check).toHaveBeenCalledTimes(1);
    // 审查档案落库，留存悬空文本供观测
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: 'msg-dangling',
        repaired: true,
        revisedReply: '我帮你查下花桥中骏附近的岗位',
        revised: undefined,
        finalOutcome: 'reply',
        reasonCode: 'repair_unusable_fail_open',
      }),
    );
  });

  it('dangling repair reply still hands off when the first violation is high risk', async () => {
    generator.invoke.mockResolvedValueOnce(makeResult({ text: '这个岗位不要某地户籍' }));
    replyRepairAgent.repair.mockResolvedValueOnce('我帮你查下其他岗位');
    outputGuard.check.mockResolvedValueOnce({
      decision: 'repair',
      riskLevel: 'high',
      violations: [
        {
          type: 'discriminatory_screening_leak',
          evidence: '命中高敏感规则',
          suggestion: '删除敏感条件',
          allowFailOpen: true,
        },
      ],
      ruleIds: ['discriminatory_screening_leak'],
      blockedRuleIds: ['discriminatory_screening_leak'],
      repairMode: 'rewrite',
    });

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '我能报名吗' },
      context: { messageId: 'msg-high-dangling' },
    });

    expect(outcome.kind).toBe('handoff');
    expect(outcome.guardrail).toEqual(expect.objectContaining({ reasonCode: 'revise_dangling' }));
    expect(outcome.outputGuardrail).toMatchObject({ decision: 'repair', finalOutcome: 'handoff' });
    expect(outputGuard.check).toHaveBeenCalledTimes(1);
    expect(outcome.guardrailTrace?.steps).toHaveLength(1);
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        repaired: true,
        revisedReply: '我帮你查下其他岗位',
        revised: undefined,
        finalOutcome: 'handoff',
      }),
    );
  });

  it('repair-created internal_output_leak fails open to the first reply for recoverable P1 violations', async () => {
    generator.invoke.mockResolvedValueOnce(
      makeResult({ text: '这边暂无合适岗位，我先帮你拉进兼职群。' }),
    );
    replyRepairAgent.repair.mockResolvedValueOnce('geocode(address="花桥")');
    outputGuard.check
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'medium',
        violations: [
          {
            type: 'group_promise_without_invite',
            evidence: '未调用拉群却承诺拉群',
            suggestion: '删除拉群承诺',
            allowFailOpen: true,
          },
        ],
        ruleIds: ['group_promise_without_invite'],
        blockedRuleIds: ['group_promise_without_invite'],
        repairMode: 'rewrite',
      })
      .mockResolvedValueOnce({
        decision: 'repair',
        riskLevel: 'high',
        violations: [
          {
            type: 'internal_output_leak',
            evidence: '工具调用文本',
            suggestion: '删除内部输出',
            allowFailOpen: false,
          },
        ],
        ruleIds: ['internal_output_leak'],
        blockedRuleIds: ['internal_output_leak'],
        repairMode: 'rewrite',
      });

    const outcome = await service.runInboundTurn({
      sessionRef,
      input: { text: '松江这边有吗' },
      context: { messageId: 'msg-leak-failopen' },
    });

    expect(outcome.kind).toBe('reply');
    expect(outcome.reply?.text).toBe('这边暂无合适岗位，我先帮你拉进兼职群。');
    expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: 'msg-leak-failopen',
        repaired: true,
        revisedReply: 'geocode(address="花桥")',
        finalOutcome: 'reply',
        reasonCode: 'repair_unusable_fail_open',
      }),
    );
  });

  it.each([
    ['medium', true, 'rewrite', 'reply', 'repair_unusable_fail_open'],
    ['high', true, 'rewrite', 'handoff', 'revise_empty'],
    ['medium', false, 'rewrite', 'handoff', 'revise_empty'],
    ['medium', true, 'replan', 'handoff', 'revise_empty'],
  ] as const)(
    'empty repair respects %s risk / allowFailOpen=%s / %s mode',
    async (riskLevel, allowFailOpen, repairMode, expectedKind, reasonCode) => {
      generator.invoke
        .mockResolvedValueOnce(makeResult({ text: '首版仍有可恢复措辞问题' }))
        .mockResolvedValueOnce(makeResult({ text: '' }));
      replyRepairAgent.repair.mockResolvedValueOnce('');
      outputGuard.check.mockResolvedValue({
        decision: repairMode === 'replan' ? 'replan' : 'repair',
        riskLevel,
        violations: [{ type: 'booking_receipt_mismatch', allowFailOpen }],
        ruleIds: ['booking_receipt_mismatch'],
        blockedRuleIds: ['booking_receipt_mismatch'],
        repairMode,
      });

      const outcome = await service.runInboundTurn({
        sessionRef,
        input: { text: '报名回执呢' },
        context: { messageId: 'msg-empty-recovery' },
      });

      expect(outcome.kind).toBe(expectedKind);
      expect(outcome.outputGuardrail).toMatchObject({
        decision: repairMode === 'replan' ? 'replan' : 'repair',
        finalOutcome: expectedKind,
      });
      if (expectedKind === 'reply') {
        expect(outcome.reply?.text).toBe('首版仍有可恢复措辞问题');
      }
      expect(outputGuard.check).toHaveBeenCalledTimes(1);
      expect(generator.invoke).toHaveBeenCalledTimes(repairMode === 'replan' ? 2 : 1);
      expect(replyRepairAgent.repair).toHaveBeenCalledTimes(repairMode === 'replan' ? 0 : 1);
      if (expectedKind !== 'reply') {
        expect(outcome.guardrail).toEqual(expect.objectContaining({ reasonCode }));
      }
      // 修复事实与空产物必须留档，但没有真正二审时不能伪造 revised 步骤。
      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({
          reasonCode,
          repaired: true,
          revisedReply: '',
          revised: undefined,
          finalOutcome: expectedKind,
        }),
      );
      expect(outcome.guardrailTrace?.steps).toHaveLength(1);
    },
  );

  describe('guardrail review record persistence (guardrail_review_records)', () => {
    const repairDecision = {
      decision: 'repair' as const,
      riskLevel: 'medium' as const,
      violations: [{ type: 'bad_tone', evidence: '僵硬', suggestion: '更自然' }],
      ruleIds: ['booking_receipt_mismatch'],
      blockedRuleIds: ['booking_receipt_mismatch'],
      repairMode: 'rewrite' as const,
      feedbackToGenerator: '不要给区级距离结论',
    };

    it('persists an off override hit with its marker even when the effective decision is pass', async () => {
      generator.invoke.mockResolvedValueOnce(
        makeResult({
          text: '[引用 候选人：现在还能报吗]\n名额放心，我帮你留着。\n[图片消息]\n[消息发送时间：2026-08-13 16:18:00]',
        }),
      );
      outputGuard.check.mockResolvedValueOnce({
        ...passDecision,
        overrideMarkers: ['override:off:quota_promise'],
      });

      await service.runInboundTurn({
        sessionRef,
        input: { text: '现在还能报吗' },
        context: { messageId: 'msg-hard-rule-override' },
      });

      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({
          traceId: 'msg-hard-rule-override',
          finalOutcome: 'reply',
          reasonCode: 'override:off:quota_promise',
        }),
      );
    });

    it('repair flow persists first draft full text, violations and revised reply', async () => {
      generator.invoke.mockResolvedValueOnce(makeResult({ text: '首版（含区级距离断言）' }));
      replyRepairAgent.repair.mockResolvedValueOnce('重写后的回复');
      outputGuard.check.mockResolvedValueOnce(repairDecision).mockResolvedValueOnce(passDecision);

      await service.runInboundTurn({
        sessionRef,
        input: { text: '西城区' },
        context: { messageId: 'msg-1' },
      });

      expect(guardrailReviews.recordReview).toHaveBeenCalledTimes(1);
      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({
          traceId: 'msg-1',
          chatId: 's1',
          userMessage: '西城区',
          firstReply: '首版（含区级距离断言）',
          first: expect.objectContaining({
            decision: 'repair',
            ruleIds: ['booking_receipt_mismatch'],
            violations: repairDecision.violations,
            feedback: '不要给区级距离结论',
          }),
          repaired: true,
          repairMode: 'rewrite',
          revisedReply: '重写后的回复',
          revised: expect.objectContaining({ decision: 'pass' }),
          finalOutcome: 'reply',
        }),
      );
    });

    it('strict first-review repair persists both first and rewritten replies when repair succeeds', async () => {
      generator.invoke.mockResolvedValueOnce(makeResult({ text: '违规首版' }));
      replyRepairAgent.repair.mockResolvedValueOnce('干净重写版');
      outputGuard.check
        .mockResolvedValueOnce({
          ...repairDecision,
          decision: 'repair' as const,
          riskLevel: 'high' as const,
        })
        .mockResolvedValueOnce(passDecision);

      await service.runInboundTurn({
        sessionRef,
        input: { text: 'hi' },
        context: { messageId: 'msg-2' },
      });

      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({
          traceId: 'msg-2',
          firstReply: '违规首版',
          repaired: true,
          revisedReply: '干净重写版',
          finalOutcome: 'reply',
        }),
      );
    });

    it('clean pass does not persist; missing traceId (debug/test traffic) does not persist', async () => {
      // pass 且无 rule 命中：不写档案
      generator.invoke.mockResolvedValueOnce(makeResult({ text: '正常回复' }));
      outputGuard.check.mockResolvedValueOnce(passDecision);
      await service.runInboundTurn({
        sessionRef,
        input: { text: 'hi' },
        context: { messageId: 'msg-3' },
      });
      expect(guardrailReviews.recordReview).not.toHaveBeenCalled();

      // 守卫命中但无 traceId（debug-chat / test-suite）：不写档案
      generator.invoke.mockResolvedValueOnce(makeResult({ text: '首版' }));
      replyRepairAgent.repair.mockResolvedValueOnce('重写版');
      outputGuard.check.mockResolvedValueOnce(repairDecision).mockResolvedValueOnce(passDecision);
      await service.runInboundTurn({ sessionRef, input: { text: 'hi' } });
      expect(guardrailReviews.recordReview).not.toHaveBeenCalled();
    });

    it('repair exhausted persists both steps with the separate handoff outcome (P0 高风险不 fail-open)', async () => {
      generator.invoke.mockResolvedValueOnce(makeResult({ text: 'v1' }));
      replyRepairAgent.repair.mockResolvedValueOnce('v2 仍有问题');
      outputGuard.check.mockResolvedValue({ ...repairDecision, riskLevel: 'high' as const });

      await service.runInboundTurn({
        sessionRef,
        input: { text: '约面试' },
        context: { messageId: 'msg-4' },
      });

      expect(guardrailReviews.recordReview).toHaveBeenCalledWith(
        expect.objectContaining({
          traceId: 'msg-4',
          firstReply: 'v1',
          repaired: true,
          revisedReply: 'v2 仍有问题',
          revised: expect.objectContaining({ decision: 'repair' }),
          finalOutcome: 'handoff',
          reasonCode: 'repair_exhausted',
        }),
      );
    });
  });
});
