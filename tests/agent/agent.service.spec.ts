import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { GeneratorAgent } from '@agent/generator/generator.agent';
import { PreparationService } from '@agent/generator/preparation/preparation.service';
import { CallerKind } from '@enums/agent.enum';
import { LlmExecutorService } from '@/llm/llm-executor.service';
import { MemoryService } from '@memory/memory.service';
import { createTurnLedger } from '@agent/generator/preparation/turn-ledger';

jest.mock('ai', () => ({
  stepCountIs: jest.fn().mockReturnValue(() => false),
  hasToolCall: jest.fn().mockReturnValue(() => false),
}));

describe('GeneratorAgent', () => {
  let service: GeneratorAgent;

  const mockPreparation = {
    prepare: jest.fn(),
  };

  const mockMemoryService = {
    onTurnEnd: jest.fn().mockResolvedValue(undefined),
  };

  const mockLlm = {
    supportsVisionInput: jest.fn().mockReturnValue(true),
    generate: jest.fn(),
    stream: jest.fn(),
  };

  const mockConfigService = {
    get: jest.fn().mockImplementation((key: string, defaultValue?: string) => defaultValue),
  };

  const invokeParams = {
    callerKind: CallerKind.TEST_SUITE,
    messages: [{ role: 'user', content: 'Hello' }],
    userId: 'user-123',
    corpId: 'corp-1',
    sessionId: 'sess-1',
    messageId: 'msg-1',
  };

  const preparedContext = {
    finalPrompt: 'test system prompt',
    normalizedMessages: [{ role: 'user', content: 'Hello' }],
    tools: {},
    corpId: 'corp-1',
    userId: 'user-123',
    sessionId: 'sess-1',
    maxSteps: 5,
    entryStage: null,
    ledger: createTurnLedger(),
    memorySnapshot: undefined,
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GeneratorAgent,
        { provide: ConfigService, useValue: mockConfigService },
        { provide: PreparationService, useValue: mockPreparation },
        { provide: MemoryService, useValue: mockMemoryService },
        { provide: LlmExecutorService, useValue: mockLlm },
      ],
    }).compile();

    service = module.get<GeneratorAgent>(GeneratorAgent);
    jest.clearAllMocks();

    mockLlm.supportsVisionInput.mockReturnValue(true);
    mockPreparation.prepare.mockResolvedValue(preparedContext);
    mockMemoryService.onTurnEnd.mockResolvedValue(undefined);
    mockLlm.generate.mockImplementation(async (options: Record<string, unknown>) => {
      const onPreparedRequest = options.onPreparedRequest as
        | ((request: Record<string, unknown>) => Promise<void> | void)
        | undefined;
      await onPreparedRequest?.({
        modelId: 'openai/gpt-5.1',
        fallbackModelIds: ['openai/gpt-5-mini'],
        instructions: 'test system prompt',
        messages: [{ role: 'user', content: 'Hello' }],
        maxOutputTokens: 4096,
        maxSteps: 5,
      });

      return {
        text: 'Hello!',
        response: {
          messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Hello!' }] }],
        },
        steps: [{}],
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      };
    });
    mockLlm.stream.mockResolvedValue({ textStream: 'stream' });
  });

  it('should prepare with vision capability resolved from llm executor', async () => {
    await service.invoke(invokeParams);

    const route = mockLlm.generate.mock.calls[0][0].replyModelRoute;
    expect(route).toBeDefined();
    expect(mockLlm.supportsVisionInput).toHaveBeenCalledWith({
      role: 'chat',
      replyModelRoute: route,
      modelId: undefined,
      disableFallbacks: undefined,
    });
    expect(mockPreparation.prepare).toHaveBeenCalledWith(
      { ...invokeParams, replyModelRoute: route },
      'invoke',
      {
        enableVision: true,
      },
    );
  });

  it('should invoke llm executor and expose prepared request snapshot', async () => {
    const onPreparedRequest = jest.fn();

    const result = await service.invoke({
      ...invokeParams,
      onPreparedRequest,
      modelId: 'openai/gpt-5.1',
      disableFallbacks: true,
      thinking: { type: 'enabled', budgetTokens: 4000 },
    });

    expect(mockLlm.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'chat',
        modelId: 'openai/gpt-5.1',
        disableFallbacks: true,
        thinking: { type: 'enabled', budgetTokens: 4000 },
        instructions: 'test system prompt',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    );
    expect(onPreparedRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'openai/gpt-5.1',
        fallbackModelIds: ['openai/gpt-5-mini'],
      }),
    );
    expect(result.agentRequest).toEqual(
      expect.objectContaining({
        modelId: 'openai/gpt-5.1',
        fallbackModelIds: ['openai/gpt-5-mini'],
        instructions: 'test system prompt',
      }),
    );
    expect(result.responseMessages).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'Hello!' }] },
    ]);
  });

  it('should override multi-step tool instructions without reintroducing system messages', async () => {
    mockPreparation.prepare.mockResolvedValue({
      ...preparedContext,
      tools: {
        skip_reply: {},
        duliday_job_list: {},
      },
    });

    await service.invoke(invokeParams);

    const call = mockLlm.generate.mock.calls[0][0] as Record<string, unknown>;
    expect(call.instructions).toBe('test system prompt');
    expect(call).not.toHaveProperty('system');

    const prepareStep = call.prepareStep as (input: unknown) => unknown;
    const preparedStep = await Promise.resolve(
      prepareStep({
        steps: [
          {
            toolCalls: [{ toolName: 'duliday_job_list' }],
            toolResults: [],
          },
        ],
      }),
    );

    expect(preparedStep).toEqual(
      expect.objectContaining({
        activeTools: ['duliday_job_list'],
        instructions: expect.stringContaining('test system prompt'),
      }),
    );
    expect(preparedStep).not.toHaveProperty('system');
  });

  it('重新读取本轮表情保存状态，只有确认收尾可用且没有其它业务动作时才保留 skip_reply', async () => {
    const ctx = {
      ...preparedContext,
      tools: { save_image_description: {}, skip_reply: {}, duliday_job_list: {} },
      confirmationClosureEligible: false,
    };
    mockPreparation.prepare.mockResolvedValue(ctx);
    await service.invoke(invokeParams);
    const prepareStep = mockLlm.generate.mock.calls[0][0].prepareStep;
    const steps = [{ toolCalls: [{ toolName: 'save_image_description' }] }];
    expect((await prepareStep({ steps })).activeTools).not.toContain('skip_reply');
    ctx.confirmationClosureEligible = true;
    expect(await prepareStep({ steps })).toEqual({});
    steps.push({ toolCalls: [{ toolName: 'duliday_job_list' }] });
    expect((await prepareStep({ steps })).activeTools).not.toContain('skip_reply');
  });

  it('should block skip_reply for the rest of the turn once runtime rejected it', async () => {
    mockPreparation.prepare.mockResolvedValue({
      ...preparedContext,
      tools: {
        skip_reply: {},
        duliday_job_list: {},
      },
    });

    await service.invoke(invokeParams);

    const call = mockLlm.generate.mock.calls[0][0] as Record<string, unknown>;
    const prepareStep = call.prepareStep as (input: unknown) => unknown;
    const preparedStep = await Promise.resolve(
      prepareStep({
        steps: [
          {
            toolCalls: [{ toolName: 'skip_reply' }],
            toolResults: [
              {
                toolName: 'skip_reply',
                output: {
                  success: false,
                  skipped: false,
                  errorType: 'skip_reply.human_takeover_not_active',
                },
              },
            ],
          },
        ],
      }),
    );

    expect(preparedStep).toEqual(
      expect.objectContaining({
        activeTools: ['duliday_job_list'],
        instructions: expect.stringContaining('已被拒绝'),
      }),
    );
    expect((preparedStep as { instructions: string }).instructions).toContain('真人正在沟通');
  });

  // 2026-10-19 BadCase 复核 [05]：confirmation_closure 被 runtime 拒绝后，拦截文案不能再写死成
  // 真人接管口径，须按工具错误码说明「首句 / 非短确认词」。
  it.each([
    ['skip_reply.confirmation_no_prior_turn', '首句'],
    ['skip_reply.confirmation_not_short_ack', '运行时准入'],
  ])('should explain a rejected %s with its own wording', async (errorType, wording) => {
    mockPreparation.prepare.mockResolvedValue({
      ...preparedContext,
      tools: { skip_reply: {}, duliday_job_list: {} },
    });

    await service.invoke(invokeParams);

    const call = mockLlm.generate.mock.calls[0][0] as Record<string, unknown>;
    const prepareStep = call.prepareStep as (input: unknown) => unknown;
    const preparedStep = (await Promise.resolve(
      prepareStep({
        steps: [
          {
            toolCalls: [{ toolName: 'skip_reply' }],
            toolResults: [
              { toolName: 'skip_reply', output: { success: false, skipped: false, errorType } },
            ],
          },
        ],
      }),
    )) as { activeTools: string[]; instructions: string };

    expect(preparedStep.activeTools).toEqual(['duliday_job_list']);
    expect(preparedStep.instructions).toContain('已被拒绝');
    expect(preparedStep.instructions).toContain(wording);
    expect(preparedStep.instructions).not.toContain('真人正在沟通');
  });

  it('should not block skip_reply when it was accepted (round already short-circuits)', async () => {
    mockPreparation.prepare.mockResolvedValue({
      ...preparedContext,
      tools: {
        skip_reply: {},
        duliday_job_list: {},
      },
    });

    await service.invoke(invokeParams);

    const call = mockLlm.generate.mock.calls[0][0] as Record<string, unknown>;
    const prepareStep = call.prepareStep as (input: unknown) => unknown;
    const preparedStep = await Promise.resolve(
      prepareStep({
        steps: [
          {
            toolCalls: [{ toolName: 'skip_reply' }],
            toolResults: [
              { toolName: 'skip_reply', output: { skipped: true, shortCircuited: true } },
            ],
          },
        ],
      }),
    );

    expect(preparedStep).toEqual({});
  });

  it('should use env thinking budget when request does not override thinking', async () => {
    mockConfigService.get.mockImplementation((key: string, defaultValue?: string) => {
      if (key === 'AGENT_THINKING_BUDGET_TOKENS') return '3000';
      return defaultValue;
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GeneratorAgent,
        { provide: ConfigService, useValue: mockConfigService },
        { provide: PreparationService, useValue: mockPreparation },
        { provide: MemoryService, useValue: mockMemoryService },
        { provide: LlmExecutorService, useValue: mockLlm },
      ],
    }).compile();
    service = module.get<GeneratorAgent>(GeneratorAgent);

    await service.invoke(invokeParams);

    expect(mockLlm.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        thinking: { type: 'enabled', budgetTokens: 3000 },
      }),
    );
  });

  it('should never concatenate intermediate tool-step text into the final reply', async () => {
    const jobText =
      '松江这边有在招的兼职岗位，暑期可以做～\n\n' +
      '奥乐齐（1049 开元地中海店）- 晚班补货，1km\n' +
      '班次：22:00-07:00，每天至少8小时\n' +
      '薪资：30元/时，综合5500-6500元/月\n' +
      '要求：18-45岁';
    const ctaText = '你看哪家方便？可以帮你直接约面试。';

    mockLlm.generate.mockResolvedValueOnce({
      text: ctaText,
      response: {
        messages: [{ role: 'assistant', content: [{ type: 'text', text: ctaText }] }],
      },
      steps: [
        {
          finishReason: 'tool-calls',
          toolCalls: [
            {
              toolCallId: 'tool-1',
              toolName: 'duliday_job_list',
              input: { cityNameList: ['上海'], regionNameList: ['松江区'] },
            },
          ],
          toolResults: [
            {
              toolCallId: 'tool-1',
              output: { success: true, result: [{ basicInfo: { jobId: 1 } }], total: 1 },
            },
          ],
          usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        },
        {
          text: jobText,
          finishReason: 'tool-calls',
          toolCalls: [
            {
              toolCallId: 'tool-2',
              toolName: 'advance_stage',
              input: { nextStage: 'job_consultation' },
            },
          ],
          toolResults: [
            {
              toolCallId: 'tool-2',
              output: { success: true, newStage: 'job_consultation' },
            },
          ],
          usage: { inputTokens: 40, outputTokens: 80, totalTokens: 120 },
        },
        {
          text: ctaText,
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        },
      ],
      usage: { inputTokens: 130, outputTokens: 105, totalTokens: 235 },
    });

    const result = await service.invoke(invokeParams);

    expect(result.text).toBe(ctaText);
    expect(result.text).not.toContain(jobText);
    expect(mockLlm.generate).toHaveBeenCalledTimes(1);
    // turn-end 由调用方在结局定局时触发（deferTurnEnd 开关删除后是唯一语义，议题 5-1）
    await result.runTurnEnd?.();
    expect(mockMemoryService.onTurnEnd).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-1' }),
      ctaText,
    );
  });

  it('should prefer a longer final reply when it subsumes an earlier tool-call step text', async () => {
    const jobText =
      '松江区附近有这些岗位比较合适：\n\n' +
      '奥乐齐（开元地中海店）- 晚班补货，1km\n' +
      '班次：22:00-07:00，每天至少8小时\n' +
      '薪资：30元/时，综合5500-6500元/月\n' +
      '要求：18-45岁，能稳定出勤';
    const finalText = `${jobText}\n\n你看这个距离可以吗？可以的话我帮你约面试。`;

    mockLlm.generate.mockResolvedValueOnce({
      text: finalText,
      response: {
        messages: [{ role: 'assistant', content: [{ type: 'text', text: finalText }] }],
      },
      steps: [
        {
          text: jobText,
          finishReason: 'tool-calls',
          toolCalls: [
            {
              toolCallId: 'tool-1',
              toolName: 'advance_stage',
              input: { nextStage: 'job_consultation' },
            },
          ],
          toolResults: [
            {
              toolCallId: 'tool-1',
              output: { success: true, newStage: 'job_consultation' },
            },
          ],
          usage: { inputTokens: 40, outputTokens: 80, totalTokens: 120 },
        },
        {
          text: finalText,
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        },
      ],
      usage: { inputTokens: 50, outputTokens: 90, totalTokens: 140 },
    });

    const result = await service.invoke(invokeParams);

    expect(result.text).toBe(finalText);
    expect(result.text.match(/松江区附近有这些岗位/g)).toHaveLength(1);
  });

  it('should discard provisional text before a side-effect tool when the final reply revises it', async () => {
    const provisionalText =
      '理解，6公里确实稍微有点远。目前你这边5公里内确实暂时没有空位，最近的就是之前提到的万达店那家。\n\n' +
      '要不我先帮你进兼职群？后续有更近的新岗位上线，我第一时间@你。';
    const finalText =
      '理解，6公里确实稍微有点远。目前你这边5公里内确实暂时没有更近的岗位，最近的就是之前提到的万达店那家。\n\n' +
      '你已经在我们的餐饮兼职群里了，后续有更近的新岗位上线，群里会第一时间通知，你也可以随时留意群消息。';

    mockLlm.generate.mockResolvedValueOnce({
      text: finalText,
      response: {
        messages: [{ role: 'assistant', content: [{ type: 'text', text: finalText }] }],
      },
      steps: [
        {
          text: provisionalText,
          finishReason: 'tool-calls',
          toolCalls: [
            {
              toolCallId: 'tool-1',
              toolName: 'invite_to_group',
              input: { city: '上海', industry: '餐饮' },
            },
          ],
          toolResults: [
            {
              toolCallId: 'tool-1',
              output: { success: true, alreadyInGroup: true },
            },
          ],
          usage: { inputTokens: 40, outputTokens: 80, totalTokens: 120 },
        },
        {
          text: finalText,
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        },
      ],
      usage: { inputTokens: 50, outputTokens: 90, totalTokens: 140 },
    });

    const result = await service.invoke(invokeParams);

    expect(result.text).toBe(finalText);
    expect(result.text).not.toContain('要不我先帮你进兼职群');
    expect(result.text.match(/理解，6公里确实稍微有点远/g)).toHaveLength(1);
  });

  it('should recover empty final text without sending a short intermediate filler', async () => {
    mockLlm.generate
      .mockResolvedValueOnce({
        text: '',
        response: {
          messages: [{ role: 'assistant', content: [{ type: 'reasoning', text: 'need answer' }] }],
        },
        steps: [
          {
            text: '我先看看附近岗位',
            finishReason: 'tool-calls',
            toolCalls: [
              {
                toolCallId: 'tool-1',
                toolName: 'duliday_job_list',
                input: { cityNameList: ['上海'] },
              },
            ],
            toolResults: [
              {
                toolCallId: 'tool-1',
                output: { success: true, result: [{ basicInfo: { jobId: 1 } }], total: 1 },
              },
            ],
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          },
          {
            text: '',
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
          },
        ],
        usage: { inputTokens: 90, outputTokens: 20, totalTokens: 110 },
      })
      .mockResolvedValueOnce({
        text: '附近有岗位在招，我把距离和薪资发你看下。',
        response: {
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'text', text: '附近有岗位在招，我把距离和薪资发你看下。' }],
            },
          ],
        },
        steps: [
          {
            text: '附近有岗位在招，我把距离和薪资发你看下。',
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ],
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      });

    const result = await service.invoke(invokeParams);

    expect(mockLlm.generate).toHaveBeenCalledTimes(2);
    expect(result.text).toBe('附近有岗位在招，我把距离和薪资发你看下。');
    expect(result.text).not.toBe('我先看看附近岗位');
    expect(result.agentSteps.at(-1)).toEqual(
      expect.objectContaining({ finishReason: 'empty-text-recovery' }),
    );
  });

  it('should accept an advance_stage-first sequence without recovery', async () => {
    const jobText =
      '顺德大良附近有这几个门店在招：\n\n' +
      '必胜客（大信PH店）- 餐厅服务员，0.7km\n' +
      '班次：10:00-23:00，目前需要中晚班\n' +
      '薪资：基础12.8元/时，满190小时17.2元/时';
    const finalText = `${jobText}\n\n你先看下这几个岗位，方便的话我再继续帮你约面试。`;

    mockLlm.generate.mockResolvedValueOnce({
      text: finalText,
      response: {
        messages: [{ role: 'assistant', content: [{ type: 'text', text: finalText }] }],
      },
      steps: [
        {
          finishReason: 'tool-calls',
          toolCalls: [
            {
              toolCallId: 'tool-1',
              toolName: 'advance_stage',
              input: { nextStage: 'job_consultation' },
            },
          ],
          toolResults: [
            {
              toolCallId: 'tool-1',
              output: { success: true, newStage: 'job_consultation' },
            },
          ],
          usage: { inputTokens: 40, outputTokens: 80, totalTokens: 120 },
        },
        {
          finishReason: 'tool-calls',
          toolCalls: [
            {
              toolCallId: 'tool-2',
              toolName: 'duliday_job_list',
              input: { cityNameList: ['佛山'], regionNameList: ['顺德区'] },
            },
          ],
          toolResults: [
            {
              toolCallId: 'tool-2',
              output: { success: true, result: [{ basicInfo: { jobId: 1 } }], total: 1 },
            },
          ],
          usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50 },
        },
        {
          text: finalText,
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        },
      ],
      usage: { inputTokens: 50, outputTokens: 90, totalTokens: 140 },
    });

    const result = await service.invoke(invokeParams);

    expect(result.text).toBe(finalText);
    expect(mockLlm.generate).toHaveBeenCalledTimes(1);
  });

  it('should not concatenate intermediate tool-step text in stream results', async () => {
    const jobText =
      '保利中悦广场附近有几家必胜客在招：\n\n' +
      '必胜客（顺德大信PH）- 餐厅服务员，0.7km\n' +
      '班次：10:00-23:00，目前需要中晚班\n' +
      '薪资：基础12.8元/时，月累计满100小时14.9元/时，满190小时17.2元/时';
    const ctaText = '你看哪家方便？可以帮你直接约面试。';
    const onFinish = jest.fn();

    mockLlm.stream.mockImplementationOnce(async (options: Record<string, unknown>) => {
      const finish = options.onFinish as (event: Record<string, unknown>) => void;
      finish({
        text: ctaText,
        steps: [
          {
            text: jobText,
            finishReason: 'tool-calls',
            toolCalls: [
              {
                toolCallId: 'tool-1',
                toolName: 'advance_stage',
                input: { nextStage: 'job_consultation' },
              },
            ],
            toolResults: [
              {
                toolCallId: 'tool-1',
                output: { success: true, newStage: 'job_consultation' },
              },
            ],
            usage: { inputTokens: 40, outputTokens: 80, totalTokens: 120 },
          },
          {
            text: ctaText,
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          },
        ],
        usage: { inputTokens: 50, outputTokens: 90, totalTokens: 140 },
      });

      return { textStream: 'stream' };
    });

    await service.stream({ ...invokeParams, onFinish });

    expect(mockLlm.stream).toHaveBeenCalledWith(
      expect.objectContaining({
        instructions: 'test system prompt',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    );
    expect(mockLlm.stream.mock.calls[0][0]).not.toHaveProperty('system');
    expect(onFinish).toHaveBeenCalledWith(
      expect.objectContaining({
        text: ctaText,
      }),
    );
    expect(mockMemoryService.onTurnEnd).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-1' }),
      ctaText,
    );
  });

  it('should recover empty model text with a no-tool follow-up', async () => {
    mockLlm.generate
      .mockResolvedValueOnce({
        text: '',
        response: {
          messages: [{ role: 'assistant', content: [{ type: 'reasoning', text: 'need answer' }] }],
        },
        steps: [
          {
            reasoningText: 'checked interview date',
            finishReason: 'tool-calls',
            toolCalls: [
              {
                toolCallId: 'tool-1',
                toolName: 'duliday_interview_precheck',
                input: { jobId: 522935, requestedDate: 'today' },
              },
            ],
            toolResults: [
              {
                toolCallId: 'tool-1',
                output: {
                  success: true,
                  interview: {
                    requestedDate: {
                      status: 'unavailable',
                      reason: '已超过报名截止时间',
                    },
                    upcomingTimeOptions: ['明天下午 1 点半到 5 点'],
                  },
                },
              },
            ],
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          },
        ],
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      })
      .mockResolvedValueOnce({
        text: '今天已经过了报名截止，明天下午 1 点半到 5 点可以。',
        reasoningText: undefined,
        response: {
          messages: [
            {
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: '今天已经过了报名截止，明天下午 1 点半到 5 点可以。',
                },
              ],
            },
          ],
        },
        steps: [
          {
            text: '今天已经过了报名截止，明天下午 1 点半到 5 点可以。',
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ],
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      });

    const result = await service.invoke(invokeParams);
    const recoveryCall = mockLlm.generate.mock.calls[1][0] as Record<string, unknown>;

    expect(mockLlm.generate).toHaveBeenCalledTimes(2);
    expect(recoveryCall).toEqual(
      expect.objectContaining({
        thinking: { type: 'disabled', budgetTokens: 0 },
        instructions: expect.stringContaining('[空响应恢复模式]'),
      }),
    );
    expect(recoveryCall).not.toHaveProperty('tools');
    expect(recoveryCall).not.toHaveProperty('stopWhen');
    expect(recoveryCall).not.toHaveProperty('prepareStep');
    expect(recoveryCall).not.toHaveProperty('messages');
    expect(recoveryCall.prompt).toContain('对话上下文');
    expect(recoveryCall.prompt).toContain('requestedDate.status=unavailable');
    expect(result.text).toBe('今天已经过了报名截止，明天下午 1 点半到 5 点可以。');
    expect(result.usage.totalTokens).toBe(115);
    expect(result.agentSteps.at(-1)).toEqual(
      expect.objectContaining({
        text: '今天已经过了报名截止，明天下午 1 点半到 5 点可以。',
        finishReason: 'empty-text-recovery',
      }),
    );
    await result.runTurnEnd?.();
    expect(mockMemoryService.onTurnEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-1',
      }),
      '今天已经过了报名截止，明天下午 1 点半到 5 点可以。',
    );
  });

  it('should recover empty text after request_handoff when the tool did not short-circuit', async () => {
    mockLlm.generate
      .mockResolvedValueOnce({
        text: '',
        response: {
          messages: [{ role: 'assistant', content: [{ type: 'reasoning', text: 'need answer' }] }],
        },
        steps: [
          {
            reasoningText: '候选人要改期，但没有预约记录',
            finishReason: 'tool-calls',
            toolCalls: [
              {
                toolCallId: 'tool-1',
                toolName: 'request_handoff',
                input: { reasonCode: 'modify_appointment' },
              },
            ],
            toolResults: [
              {
                toolCallId: 'tool-1',
                output: {
                  dispatched: false,
                  errorType: 'handoff.no_booking',
                  shortCircuited: false,
                },
              },
            ],
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          },
        ],
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      })
      .mockResolvedValueOnce({
        text: '你这边还没有已确认的面试，我先帮你重新约一次。',
        response: {
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'text', text: '你这边还没有已确认的面试，我先帮你重新约一次。' }],
            },
          ],
        },
        steps: [
          {
            text: '你这边还没有已确认的面试，我先帮你重新约一次。',
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ],
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      });

    const result = await service.invoke(invokeParams);

    expect(mockLlm.generate).toHaveBeenCalledTimes(2);
    expect(result.text).toBe('你这边还没有已确认的面试，我先帮你重新约一次。');
    expect(result.agentSteps.at(-1)).toEqual(
      expect.objectContaining({ finishReason: 'empty-text-recovery' }),
    );
  });

  it('should not recover empty text after request_handoff when the tool short-circuited', async () => {
    mockLlm.generate.mockResolvedValueOnce({
      text: '',
      response: {
        messages: [{ role: 'assistant', content: [{ type: 'reasoning', text: 'handoff' }] }],
      },
      steps: [
        {
          reasoningText: '候选人办理入职，需要人工接管',
          finishReason: 'tool-calls',
          toolCalls: [
            {
              toolCallId: 'tool-1',
              toolName: 'request_handoff',
              input: { reasonCode: 'onboarding_paperwork' },
            },
          ],
          toolResults: [
            {
              toolCallId: 'tool-1',
              output: {
                dispatched: true,
                shortCircuited: true,
              },
            },
          ],
          usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        },
      ],
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    });

    const result = await service.invoke(invokeParams);

    expect(mockLlm.generate).toHaveBeenCalledTimes(1);
    expect(result.text).toBe('');
    expect(result.toolCalls).toEqual([
      expect.objectContaining({
        toolName: 'request_handoff',
        result: expect.objectContaining({ shortCircuited: true }),
      }),
    ]);
  });

  it('should not recover empty text after any tool returns shortCircuited=true', async () => {
    mockLlm.generate.mockResolvedValueOnce({
      text: '',
      response: {
        messages: [{ role: 'assistant', content: [{ type: 'reasoning', text: 'gate reject' }] }],
      },
      steps: [
        {
          reasoningText: 'booking gate rejected hard',
          finishReason: 'tool-calls',
          toolCalls: [
            {
              toolCallId: 'tool-1',
              toolName: 'duliday_interview_booking',
              input: { jobId: 123 },
            },
          ],
          toolResults: [
            {
              toolCallId: 'tool-1',
              output: {
                shortCircuited: true,
                gateRejected: true,
                reasonCode: 'job_id_not_recalled',
              },
            },
          ],
          usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        },
      ],
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    });

    const result = await service.invoke(invokeParams);

    expect(mockLlm.generate).toHaveBeenCalledTimes(1);
    expect(result.text).toBe('');
    expect(result.toolCalls).toEqual([
      expect.objectContaining({
        toolName: 'duliday_interview_booking',
        result: expect.objectContaining({ shortCircuited: true, gateRejected: true }),
      }),
    ]);
  });

  it('should enrich thrown model errors with agent metadata', async () => {
    mockLlm.generate.mockRejectedValue(new Error('Network timeout'));

    const error = await service.invoke(invokeParams).catch((err) => err);

    expect(error).toMatchObject({
      message: 'Network timeout',
      isAgentError: true,
      agentMeta: expect.objectContaining({
        sessionId: 'sess-1',
        userId: 'user-123',
        messageCount: 1,
      }),
    });
  });

  it('should include memory warning when messages are empty', async () => {
    mockPreparation.prepare.mockResolvedValue({
      ...preparedContext,
      normalizedMessages: [],
      memoryLoadWarning: 'shortTerm: Connection timeout',
    });

    const error = await service.invoke(invokeParams).catch((err) => err);

    expect(error.message).toContain('sessionId=sess-1');
    expect(error.message).toContain('memoryWarning=shortTerm: Connection timeout');
    expect(error).toMatchObject({
      isAgentError: true,
      agentMeta: expect.objectContaining({
        sessionId: 'sess-1',
        userId: 'user-123',
        messageCount: 0,
        memoryLoadWarning: 'shortTerm: Connection timeout',
      }),
    });
  });

  it('attaches a turn-end trigger that invoke never fires itself', async () => {
    const ledger = createTurnLedger();
    ledger.recordFetchedJobs([
      {
        jobId: 519709,
        brandName: '奥乐齐',
        jobName: null,
        storeName: '长白',
        cityName: null,
        regionName: null,
        laborForm: null,
        salaryDesc: null,
        jobCategoryName: null,
      },
    ]);
    mockPreparation.prepare.mockResolvedValue({
      ...preparedContext,
      normalizedMessages: [
        { role: 'assistant', content: '之前给你推荐了长白门店。' },
        { role: 'user', content: '我想报名长白' },
      ],
      ledger,
    });
    mockMemoryService.onTurnEnd.mockRejectedValue(new Error('memory lifecycle failed'));

    const result = await service.invoke({
      ...invokeParams,
      messages: [
        { role: 'assistant', content: '之前给你推荐了长白门店。' },
        { role: 'user', content: '我想报名长白' },
      ],
    });

    expect(result).toEqual(expect.objectContaining({ text: 'Hello!', steps: 1 }));
    // invoke 自身不再触发记忆收尾（fire-and-forget 默认分支已删，议题 5-1）
    expect(mockMemoryService.onTurnEnd).not.toHaveBeenCalled();

    // 触发权归调用方；生命周期失败沿闭包抛给调用方（生产由 TurnFinalizer 捕获），
    // 不会影响已经返回的 invoke 结果。
    await expect(result.runTurnEnd?.()).rejects.toThrow('memory lifecycle failed');
    expect(mockMemoryService.onTurnEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        corpId: 'corp-1',
        userId: 'user-123',
        sessionId: 'sess-1',
        messageId: 'msg-1',
      }),
      'Hello!',
    );
  });
});
