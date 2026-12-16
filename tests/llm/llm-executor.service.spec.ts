import { generateText, Output, streamText } from 'ai';
import { z } from 'zod';
import { LlmExecutorService } from '@/llm/llm-executor.service';
import { currentExecutionSignal, withExecutionSignal } from '@infra/utils/execution-signal';
import { AgentTracerService } from '@observability/agent-tracer.service';
import type { AgentEvent } from '@observability/observer.interface';
import { RegistryService } from '@providers/registry.service';
import { ReliableService } from '@providers/reliable.service';
import { RouterService } from '@providers/router.service';
import { ModelRole, supportsVision } from '@providers/types';

jest.mock('ai', () => ({
  asSchema: jest.requireActual('ai').asSchema,
  generateText: jest.fn(),
  streamText: jest.fn(),
  Output: {
    object: jest.fn().mockImplementation((opts: unknown) => opts),
  },
}));

jest.mock('@providers/types', () => {
  const actual = jest.requireActual('@providers/types');
  return {
    ...actual,
    supportsVision: jest.fn(),
  };
});

const mockGenerateText = generateText as jest.MockedFunction<typeof generateText>;
function testStream(parts: object[]) {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

const mockStreamText = streamText as jest.MockedFunction<typeof streamText>;
const mockOutputObject = Output.object as unknown as jest.MockedFunction<typeof Output.object>;
const mockSupportsVision = supportsVision as jest.MockedFunction<typeof supportsVision>;

type MockRouter = {
  resolveRoute: jest.Mock;
};

type MockRegistry = {
  resolve: jest.Mock;
};

type MockReliable = {
  isModelAvailable: jest.Mock;
  getRetryConfig: jest.Mock;
  classifyError: jest.Mock;
  shouldRetry: jest.Mock;
  getBackoffMs: jest.Mock;
};

describe('LlmExecutorService', () => {
  let service: LlmExecutorService;
  let mockRouter: MockRouter;
  let mockRegistry: MockRegistry;
  let mockReliable: MockReliable;

  const primaryModelId = 'qwen/qwen4-max';
  const fallbackModelId = 'deepseek/deepseek-flash';
  const primaryModel = { modelId: primaryModelId };
  const fallbackModel = { modelId: fallbackModelId };

  beforeEach(() => {
    jest.clearAllMocks();

    mockRouter = {
      resolveRoute: jest.fn(
        ({
          overrideModelId,
          fallbacks,
          disableFallbacks,
        }: {
          overrideModelId?: string;
          fallbacks?: string[];
          disableFallbacks?: boolean;
        }) => ({
          modelId: overrideModelId ?? primaryModelId,
          fallbacks: disableFallbacks ? undefined : (fallbacks ?? [fallbackModelId]),
        }),
      ),
    };

    mockRegistry = {
      resolve: jest.fn((modelId: string) =>
        modelId === fallbackModelId ? fallbackModel : primaryModel,
      ),
    };

    mockReliable = {
      isModelAvailable: jest.fn().mockReturnValue(true),
      getRetryConfig: jest.fn((config?: Partial<{ maxRetries: number }>) => ({
        maxRetries: 3,
        baseBackoffMs: 0,
        maxBackoffMs: 0,
        ...config,
      })),
      classifyError: jest.fn((error: unknown) => {
        if (error instanceof Error && error.message.includes('401')) {
          return 'non_retryable';
        }
        return 'retryable';
      }),
      shouldRetry: jest.fn(
        (category: string, attempt: number, config: { maxRetries: number }) =>
          category !== 'non_retryable' && attempt < config.maxRetries,
      ),
      getBackoffMs: jest.fn().mockReturnValue(0),
    };

    service = new LlmExecutorService(
      mockRouter as unknown as RouterService,
      mockRegistry as unknown as RegistryService,
      mockReliable as unknown as ReliableService,
    );

    mockOutputObject.mockImplementation(
      (opts: unknown) => opts as unknown as ReturnType<typeof Output.object>,
    );
    mockSupportsVision.mockReturnValue(true);
  });

  function makeGenerateResult(overrides: Record<string, unknown> = {}) {
    return {
      text: 'mock response',
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      ...overrides,
    } as Awaited<ReturnType<typeof generateText>>;
  }

  function getGenerateModelIds(): string[] {
    return mockGenerateText.mock.calls.map(
      ([options]) => (options as { model: { modelId: string } }).model.modelId,
    );
  }

  function getStreamModelIds(): string[] {
    return mockStreamText.mock.calls.map(
      ([options]) => (options as { model: { modelId: string } }).model.modelId,
    );
  }

  describe('live turn cancellation', () => {
    it('combines caller and turn cancellation and rejects late text before validation', async () => {
      const owner = new AbortController();
      const caller = new AbortController();
      const validateResult = jest.fn();
      const lost = new Error('lease lost');
      mockGenerateText.mockImplementationOnce(async () => {
        owner.abort(lost);
        return makeGenerateResult();
      });
      await expect(
        withExecutionSignal(owner.signal, () =>
          service.generate({ prompt: 'input', abortSignal: caller.signal, validateResult }),
        ),
      ).rejects.toBe(lost);
      expect(validateResult).not.toHaveBeenCalled();
      expect(mockGenerateText).toHaveBeenCalledTimes(1);
      expect(mockGenerateText.mock.calls[0][0].abortSignal?.reason).toBe(lost);
      expect(caller.signal.aborted).toBe(false);
      expect(currentExecutionSignal()).toBeUndefined();
    });

    it('blocks late SDK tool calls even without a replay policy', async () => {
      const owner = new AbortController();
      const execute = jest.fn().mockResolvedValue('done');
      const lost = new Error('lease lost');
      mockGenerateText.mockImplementationOnce(async (options) => {
        owner.abort(lost);
        await options.tools!.send.execute!({}, { toolCallId: 'late', messages: [], context: {} });
        return makeGenerateResult();
      });
      await expect(
        withExecutionSignal(owner.signal, () =>
          service.generate({
            prompt: 'input',
            tools: { send: { inputSchema: z.object({}), execute } },
          }),
        ),
      ).rejects.toBe(lost);
      expect(execute).not.toHaveBeenCalled();
      expect(mockGenerateText).toHaveBeenCalledTimes(1);
    });

    it('keeps receipts for a completed action when the provider finishes after cancellation', async () => {
      const owner = new AbortController();
      const execute = jest.fn().mockResolvedValue({ actionStatus: 'succeeded' });
      mockGenerateText.mockImplementationOnce(async (options) => {
        await options.tools!.send.execute!({}, { toolCallId: 'sent', messages: [], context: {} });
        owner.abort(new Error('lease lost'));
        return makeGenerateResult();
      });
      await expect(
        withExecutionSignal(owner.signal, () =>
          service.generate({
            prompt: 'input',
            tools: { send: { inputSchema: z.object({}), execute } },
            toolReplayPolicy: { toolNames: ['send'], classify: () => 'succeeded' },
          }),
        ),
      ).rejects.toMatchObject({
        agentMeta: {
          replayBlockedBy: [{ toolName: 'send', toolCallId: 'sent', status: 'succeeded' }],
        },
      });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(mockGenerateText).toHaveBeenCalledTimes(1);
    });

    it('stops a retry during backoff without switching provider or leaking into another turn', async () => {
      const owner = new AbortController();
      const lost = new Error('lease lost');
      let waiting!: () => void;
      const backoff = new Promise<void>((resolve) => {
        waiting = resolve;
      });
      mockReliable.getBackoffMs.mockImplementationOnce(() => {
        waiting();
        return 60_000;
      });
      mockGenerateText
        .mockRejectedValueOnce(new Error('retryable'))
        .mockResolvedValueOnce(makeGenerateResult());
      const pending = withExecutionSignal(owner.signal, () =>
        service.generate({ prompt: 'first' }),
      );
      await backoff;
      owner.abort(lost);
      await expect(pending).rejects.toBe(lost);
      await expect(service.generate({ prompt: 'second' })).resolves.toMatchObject({
        text: 'mock response',
      });
      expect(getGenerateModelIds()).toEqual([primaryModelId, primaryModelId]);
    });

    it('refuses an already cancelled scope before provider dispatch', async () => {
      const cancelled = AbortSignal.abort(new Error('cancelled'));
      await withExecutionSignal(cancelled, async () => {
        await expect(service.generate({ prompt: 'input' })).rejects.toThrow('cancelled');
        await expect(service.stream({ prompt: 'input' })).rejects.toThrow('cancelled');
      });
      expect(mockGenerateText).not.toHaveBeenCalled();
      expect(mockStreamText).not.toHaveBeenCalled();
    });

    it('does not expose a late stream or start a fallback after caller cancellation', async () => {
      const owner = new AbortController();
      const caller = new AbortController();
      mockStreamText.mockImplementationOnce(() => {
        caller.abort(new Error('cancelled'));
        return {
          fullStream: testStream([{ type: 'text-delta', text: 'late' }]),
        } as unknown as ReturnType<typeof streamText>;
      });
      await expect(
        withExecutionSignal(owner.signal, () =>
          service.stream({ prompt: 'input', abortSignal: caller.signal }),
        ),
      ).rejects.toThrow('cancelled');
      expect(mockStreamText).toHaveBeenCalledTimes(1);
      expect(owner.signal.aborted).toBe(false);
    });
  });

  describe('generate', () => {
    it('includes serializable tool definitions in the prepared request without changing execution tools', async () => {
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult());
      const onPreparedRequest = jest.fn();
      const tools = {
        geocode: {
          description: '执行时地理工具说明',
          inputSchema: z.object({ address: z.string().describe('地址原文') }),
          execute: jest.fn(),
        },
      };
      await service.generate({
        prompt: 'hello',
        tools,
        disableFallbacks: true,
        onPreparedRequest,
      });

      const request = onPreparedRequest.mock.calls[0][0];
      expect(request.toolNames).toEqual(['geocode']);
      expect(request.toolDefinitions[0]).toMatchObject({
        name: 'geocode',
        description: '执行时地理工具说明',
        inputSchema: { properties: { address: { description: '地址原文' } } },
      });
      expect(request.toolDefinitions[0]).not.toHaveProperty('execute');
      expect(mockGenerateText.mock.calls[0][0].tools).toBe(tools);
    });

    it('passes instructions through to AI SDK and the prepared request snapshot', async () => {
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult());
      const onPreparedRequest = jest.fn();

      await service.generate({
        role: ModelRole.Chat,
        instructions: '主聊系统指令',
        messages: [{ role: 'user', content: '你好' }],
        disableFallbacks: true,
        onPreparedRequest,
      });

      expect(mockGenerateText).toHaveBeenCalledWith(
        expect.objectContaining({
          instructions: '主聊系统指令',
          messages: [{ role: 'user', content: '你好' }],
        }),
      );
      expect(mockGenerateText.mock.calls[0][0]).not.toHaveProperty('system');
      expect(onPreparedRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          instructions: '主聊系统指令',
          messages: [{ role: 'user', content: '你好' }],
        }),
      );
    });

    it('passes DeepSeek thinking mode and effort to Flash', async () => {
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult());
      await service.generate({
        modelId: fallbackModelId,
        prompt: 'hello',
        thinking: { type: 'enabled', budgetTokens: 2048, effort: 'high' },
      });
      expect(mockGenerateText.mock.calls[0][0].providerOptions).toEqual({
        deepseek: { thinking: { type: 'enabled' }, reasoningEffort: 'high' },
      });
    });

    it('disables Qwen deep thinking for multimodal requests while keeping the image input', async () => {
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult());

      const imageMessage = {
        role: 'user' as const,
        content: [
          { type: 'image' as const, image: new URL('https://example.com/image.jpg') },
          { type: 'text' as const, text: '看下这张图' },
        ],
      };
      await service.generate({
        role: ModelRole.Chat,
        modelId: 'qwen/qwen3.7-plus',
        messages: [imageMessage],
        disableFallbacks: true,
        thinking: { type: 'enabled', budgetTokens: 4000 },
      });

      expect(mockGenerateText).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [imageMessage],
          providerOptions: { qwen: { enable_thinking: false } },
        }),
      );
    });

    it.each([
      ['malformed thinking text', '<think>\n<think>7144679778889'],
      ['opaque numeric text', '7144679778889'],
    ])(
      'retries an invalid chat completion before it can reach guardrail: %s',
      async (_name, text) => {
        mockGenerateText
          .mockResolvedValueOnce(makeGenerateResult({ text }))
          .mockResolvedValueOnce(
            makeGenerateResult({ text: '这张图是奥乐齐的晚班补货岗位，你是想问报名进度吗？' }),
          );

        const result = await service.generate({
          role: ModelRole.Chat,
          modelId: 'qwen/qwen3.6-plus',
          prompt: 'hello',
          disableFallbacks: true,
          config: { maxRetries: 2 },
        });

        expect(result.text).toContain('奥乐齐');
        expect(mockGenerateText).toHaveBeenCalledTimes(2);
        expect(mockReliable.classifyError).toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringContaining('Invalid model response') }),
        );
      },
    );

    it('does not apply chat reply-shape validation to extraction roles', async () => {
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult({ text: '7144679778889' }));

      const result = await service.generate({
        role: ModelRole.Extract,
        modelId: 'qwen/qwen3.6-plus',
        prompt: 'extract',
        disableFallbacks: true,
      });

      expect(result.text).toBe('7144679778889');
      expect(mockGenerateText).toHaveBeenCalledTimes(1);
    });

    it('should retry the primary model before falling back', async () => {
      mockGenerateText
        .mockRejectedValueOnce(new Error('Invalid model output: primary attempt 1'))
        .mockRejectedValueOnce(new Error('Invalid model output: primary attempt 2'))
        .mockRejectedValueOnce(new Error('Invalid model output: primary attempt 3'))
        .mockResolvedValueOnce(makeGenerateResult({ text: 'fallback response' }));

      const result = await service.generate({
        role: ModelRole.Chat,
        prompt: 'hello',
        config: { maxRetries: 3 },
      });

      expect(result.text).toBe('fallback response');
      expect(result.modelId).toBe(fallbackModelId);
      expect(getGenerateModelIds()).toEqual([
        primaryModelId,
        primaryModelId,
        primaryModelId,
        fallbackModelId,
      ]);
      expect(mockReliable.classifyError).toHaveBeenCalledTimes(3);
      expect(mockReliable.shouldRetry).toHaveBeenNthCalledWith(
        3,
        'retryable',
        3,
        expect.objectContaining({ maxRetries: 3 }),
      );
    });

    it('should stop retrying non-retryable errors and move to fallback immediately', async () => {
      mockGenerateText
        .mockRejectedValueOnce(new Error('HTTP 401 Unauthorized'))
        .mockResolvedValueOnce(makeGenerateResult({ text: 'fallback ok' }));

      const result = await service.generate({
        role: ModelRole.Chat,
        prompt: 'hello',
        config: { maxRetries: 3 },
      });

      expect(result.text).toBe('fallback ok');
      expect(getGenerateModelIds()).toEqual([primaryModelId, fallbackModelId]);
      expect(mockReliable.getBackoffMs).not.toHaveBeenCalled();
    });

    it('should skip text-only fallbacks for image input requests', async () => {
      mockSupportsVision.mockImplementation((modelId: string) => modelId === primaryModelId);
      mockGenerateText
        .mockRejectedValueOnce(new Error('Invalid model output: primary vision failed'))
        .mockRejectedValueOnce(new Error('Invalid model output: primary vision failed again'));

      await expect(
        service.generate({
          role: ModelRole.Chat,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'image', image: new URL('https://example.com/image.jpg') },
                { type: 'text', text: '看下这张图' },
              ],
            },
          ],
          config: { maxRetries: 2 },
        }),
      ).rejects.toMatchObject({
        isAgentError: true,
        agentMeta: expect.objectContaining({
          modelsAttempted: [primaryModelId, fallbackModelId],
        }),
      });

      expect(getGenerateModelIds()).toEqual([primaryModelId, primaryModelId]);
    });

    it('should not use fallbacks when disableFallbacks is true', async () => {
      mockGenerateText
        .mockRejectedValueOnce(new Error('Invalid model output: attempt 1'))
        .mockRejectedValueOnce(new Error('Invalid model output: attempt 2'));

      await expect(
        service.generate({
          role: ModelRole.Chat,
          prompt: 'hello',
          disableFallbacks: true,
          config: { maxRetries: 2 },
        }),
      ).rejects.toMatchObject({
        isAgentError: true,
        agentMeta: expect.objectContaining({
          modelsAttempted: [primaryModelId],
          totalAttempts: 2,
        }),
      });

      expect(mockRouter.resolveRoute).toHaveBeenCalledWith({
        role: ModelRole.Chat,
        overrideModelId: undefined,
        fallbacks: undefined,
        disableFallbacks: true,
      });
      expect(getGenerateModelIds()).toEqual([primaryModelId, primaryModelId]);
      expect(mockRegistry.resolve).toHaveBeenCalledTimes(1);
    });
  });

  describe('llm_execution 观测事件', () => {
    let mockTracer: { emit: jest.Mock };

    beforeEach(() => {
      mockTracer = { emit: jest.fn() };
      service = new LlmExecutorService(
        mockRouter as unknown as RouterService,
        mockRegistry as unknown as RegistryService,
        mockReliable as unknown as ReliableService,
        mockTracer as unknown as AgentTracerService,
      );
    });

    function getLlmExecutionEvents(): Array<Extract<AgentEvent, { type: 'llm_execution' }>> {
      return mockTracer.emit.mock.calls
        .map(([event]) => event as AgentEvent)
        .filter(
          (event): event is Extract<AgentEvent, { type: 'llm_execution' }> =>
            event.type === 'llm_execution',
        );
    }

    it('同模型重试后成功：无条件发射一条含完整尝试轨迹的事件', async () => {
      mockReliable.getBackoffMs.mockReturnValue(7);
      mockGenerateText
        .mockRejectedValueOnce(new Error('Invalid model output: flaky'))
        .mockResolvedValueOnce(makeGenerateResult({ text: '重试成功' }));
      const onAttemptStart = jest.fn();

      await service.generate({
        role: ModelRole.Chat,
        prompt: 'hello',
        disableFallbacks: true,
        config: { maxRetries: 3 },
        onAttemptStart,
      });

      const events = getLlmExecutionEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        mode: 'generate',
        status: 'success',
        primaryModelId,
        finalModelId: primaryModelId,
        attemptCount: 2,
        backoffTotalMs: 7,
      });
      expect(events[0].attempts).toHaveLength(2);
      expect(events[0].attempts[0]).toMatchObject({
        modelId: primaryModelId,
        attempt: 1,
        status: 'error',
        errorCategory: 'retryable',
        backoffMs: 7,
      });
      expect(events[0].attempts[0].error).toContain('Invalid model output: flaky');
      expect(events[0].attempts[1]).toMatchObject({ attempt: 2, status: 'success' });
      expect(onAttemptStart).toHaveBeenNthCalledWith(1, {
        modelId: primaryModelId,
        attempt: 1,
        resumedStepCount: 0,
      });
      expect(onAttemptStart).toHaveBeenNthCalledWith(2, {
        modelId: primaryModelId,
        attempt: 2,
        resumedStepCount: 0,
      });
    });

    it('成功事件带调用方 purpose 与 token 用量，purpose 不透传给 provider', async () => {
      mockGenerateText.mockResolvedValueOnce(
        makeGenerateResult({
          text: '',
          usage: { inputTokens: 44207, outputTokens: 0, totalTokens: 44207 },
        }),
      );

      await service.generate({
        role: ModelRole.Chat,
        prompt: 'hello',
        disableFallbacks: true,
        purpose: 'generation',
      });

      const events = getLlmExecutionEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        status: 'success',
        purpose: 'generation',
        inputTokens: 44207,
        outputTokens: 0,
      });
      expect(mockGenerateText.mock.calls[0][0]).not.toHaveProperty('purpose');
    });

    it('全链耗尽：抛错前发射 exhausted 事件，vision 预检跳过的候选以 skipped 入轨', async () => {
      mockSupportsVision.mockImplementation((modelId: string) => modelId === primaryModelId);
      mockGenerateText
        .mockRejectedValueOnce(new Error('Invalid model output: a'))
        .mockRejectedValueOnce(new Error('Invalid model output: b'));

      await expect(
        service.generate({
          role: ModelRole.Chat,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'image', image: new URL('https://example.com/image.jpg') },
                { type: 'text', text: '看下这张图' },
              ],
            },
          ],
          config: { maxRetries: 2 },
        }),
      ).rejects.toMatchObject({ isAgentError: true });

      const events = getLlmExecutionEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        status: 'exhausted',
        finalModelId: null,
        attemptCount: 2,
      });
      const skipped = events[0].attempts.find((entry) => entry.status === 'skipped');
      expect(skipped).toMatchObject({
        modelId: fallbackModelId,
        attempt: 0,
        error: '模型不支持图片输入',
      });
    });

    it('stream 初始化成功同样发射事件（耗时仅覆盖初始化窗口）', async () => {
      mockStreamText.mockReturnValueOnce({
        fullStream: testStream([{ type: 'text-delta' }]),
      } as unknown as ReturnType<typeof streamText>);

      await service.stream({ role: ModelRole.Chat, prompt: 'hi', disableFallbacks: true });

      const events = getLlmExecutionEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        mode: 'stream',
        status: 'success',
        finalModelId: primaryModelId,
        attemptCount: 1,
      });
    });
  });

  /**
   * 多步循环中途失败的续接（生产 batch …_1790057431146，2026-09-22）：attempt 1 的 step 0 已
   * 真实提交 booking（工单 467600），随后 provider "Headers Timeout" 失败；旧实现重试时整个
   * generateText 从 step 0 重放，booking 被再调一次并按"表单已 submitted"拒绝，候选人收到
   * 假失败且拉群没发。重试必须把已完成的工具步作为对话前缀续接，且不重放副作用。
   */
  describe('多步循环中途失败：从已完成步骤续接而非重放 step 0', () => {
    type StepLike = Record<string, unknown> & { response: { messages: unknown[] } };
    type GenerateOptions = {
      messages?: unknown[];
      prompt?: unknown;
      onStepFinish?: (step: unknown) => unknown;
      prepareStep?: (options: Record<string, unknown>) => unknown;
      stopWhen?: Array<(options: { steps: unknown[] }) => unknown>;
    };
    let mockTracer: { emit: jest.Mock };

    const toolStep: StepLike = {
      text: '',
      finishReason: 'tool-calls',
      toolCalls: [
        { toolCallId: 'call-1', toolName: 'duliday_interview_booking', input: { jobId: 1 } },
      ],
      toolResults: [
        {
          toolCallId: 'call-1',
          toolName: 'duliday_interview_booking',
          output: { success: true, workOrderId: 467600 },
        },
      ],
      response: {
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: '资料齐了，先提交预约' },
              {
                type: 'tool-call',
                toolCallId: 'call-1',
                toolName: 'duliday_interview_booking',
                input: { jobId: 1 },
              },
            ],
          },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'call-1',
                toolName: 'duliday_interview_booking',
                output: { type: 'json', value: { success: true, workOrderId: 467600 } },
              },
            ],
          },
        ],
      },
    };
    const textStep = (text: string): StepLike => ({
      text,
      finishReason: 'stop',
      response: { messages: [{ role: 'assistant', content: [{ type: 'text', text }] }] },
    });
    const userMessages = [{ role: 'user', content: '帮我报名' }];

    beforeEach(() => {
      mockTracer = { emit: jest.fn() };
      service = new LlmExecutorService(
        mockRouter as unknown as RouterService,
        mockRegistry as unknown as RegistryService,
        mockReliable as unknown as ReliableService,
        mockTracer as unknown as AgentTracerService,
      );
    });

    function getGenerateOptions(index: number): GenerateOptions {
      return mockGenerateText.mock.calls[index][0] as unknown as GenerateOptions;
    }

    function getLlmExecutionEvent(): Extract<AgentEvent, { type: 'llm_execution' }> {
      const events = mockTracer.emit.mock.calls
        .map(([event]) => event as AgentEvent)
        .filter(
          (event): event is Extract<AgentEvent, { type: 'llm_execution' }> =>
            event.type === 'llm_execution',
        );
      expect(events).toHaveLength(1);
      return events[0];
    }

    it('结果校验失败：重试把已完成工具步接到对话末尾续跑，steps 合并且逐步标注尝试序号', async () => {
      const finalStep = textStep('预约成功啦');
      mockGenerateText
        .mockImplementationOnce(async (options) => {
          await (options as GenerateOptions).onStepFinish?.(toolStep);
          throw new Error('Invalid model output after tool completion');
        })
        .mockImplementationOnce(async (options) => {
          await (options as GenerateOptions).onStepFinish?.(finalStep);
          return makeGenerateResult({ text: '预约成功啦', steps: [finalStep] });
        });
      const onStepFinish = jest.fn();
      const onAttemptStart = jest.fn();
      const prepareStep = jest.fn().mockReturnValue({});
      const stopWhen = jest.fn().mockReturnValue(false);

      const result = await service.generate({
        role: ModelRole.Chat,
        messages: userMessages as never,
        disableFallbacks: true,
        config: { maxRetries: 3 },
        onStepFinish,
        onAttemptStart,
        prepareStep,
        stopWhen: [stopWhen],
      });

      // 尝试 1 从头跑：只有用户消息
      expect(getGenerateOptions(0).messages).toEqual(userMessages);
      // 尝试 2 续接：用户消息 + 尝试 1 已完成工具步的 assistant/tool 消息，reasoning 同模型保留
      expect(getGenerateOptions(1).messages).toEqual([
        ...userMessages,
        ...toolStep.response.messages,
      ]);
      expect(onAttemptStart).toHaveBeenNthCalledWith(1, {
        modelId: primaryModelId,
        attempt: 1,
        resumedStepCount: 0,
      });
      expect(onAttemptStart).toHaveBeenNthCalledWith(2, {
        modelId: primaryModelId,
        attempt: 2,
        resumedStepCount: 1,
      });
      // 调用方 onStepFinish 每个真实步只触发一次：续接步不重复触发
      expect(onStepFinish).toHaveBeenCalledTimes(2);
      expect(onStepFinish).toHaveBeenNthCalledWith(1, toolStep);
      expect(onStepFinish).toHaveBeenNthCalledWith(2, finalStep);

      // prepareStep / stopWhen 看到的 steps 带续接前缀，stepNumber 顺延——
      // generator 基于 prior steps 的副作用屏蔽才能跨尝试生效
      const resumedOptions = getGenerateOptions(1);
      await resumedOptions.prepareStep?.({ steps: [], stepNumber: 0, messages: [] });
      expect(prepareStep).toHaveBeenCalledWith(
        expect.objectContaining({ steps: [toolStep], stepNumber: 1 }),
      );
      await resumedOptions.stopWhen?.[0]({ steps: [finalStep] });
      expect(stopWhen).toHaveBeenCalledWith({ steps: [toolStep, finalStep] });

      expect(result.text).toBe('预约成功啦');
      expect(result.steps).toEqual([toolStep, finalStep]);
      expect(result.stepAttempts).toEqual([1, 2]);

      const event = getLlmExecutionEvent();
      expect(event.attemptCount).toBe(2);
      expect(event.attempts[0]).toMatchObject({ attempt: 1, status: 'error' });
      expect(event.attempts[0].resumedSteps).toBeUndefined();
      expect(event.attempts[1]).toMatchObject({ attempt: 2, status: 'success', resumedSteps: 1 });
    });

    it('结果校验不过：丢掉坏的末步文本、保留其前的工具步续接', async () => {
      const badFinal = textStep('<think>想一想</think>预约成功');
      const goodFinal = textStep('预约成功啦');
      mockGenerateText
        .mockImplementationOnce(async (options) => {
          await (options as GenerateOptions).onStepFinish?.(toolStep);
          await (options as GenerateOptions).onStepFinish?.(badFinal);
          return makeGenerateResult({ text: badFinal.text, steps: [toolStep, badFinal] });
        })
        .mockImplementationOnce(async (options) => {
          await (options as GenerateOptions).onStepFinish?.(goodFinal);
          return makeGenerateResult({ text: '预约成功啦', steps: [goodFinal] });
        });

      const result = await service.generate({
        role: ModelRole.Chat,
        messages: userMessages as never,
        disableFallbacks: true,
        config: { maxRetries: 3 },
      });

      expect(getGenerateOptions(1).messages).toEqual([
        ...userMessages,
        ...toolStep.response.messages,
      ]);
      expect(result.steps).toEqual([toolStep, goodFinal]);
      expect(result.stepAttempts).toEqual([1, 2]);
    });

    it('降级到另一个模型时续接工具步但剥离 reasoning 段', async () => {
      const finalStep = textStep('预约成功啦');
      mockGenerateText
        .mockImplementationOnce(async (options) => {
          await (options as GenerateOptions).onStepFinish?.(toolStep);
          throw new Error('HTTP 401 Unauthorized');
        })
        .mockImplementationOnce(async (options) => {
          await (options as GenerateOptions).onStepFinish?.(finalStep);
          return makeGenerateResult({ text: '预约成功啦', steps: [finalStep] });
        });

      const result = await service.generate({
        role: ModelRole.Chat,
        messages: userMessages as never,
        config: { maxRetries: 3 },
      });

      expect(getGenerateModelIds()).toEqual([primaryModelId, fallbackModelId]);
      const [assistant, toolMessage] = toolStep.response.messages as Array<{
        role: string;
        content: Array<{ type: string }>;
      }>;
      expect(getGenerateOptions(1).messages).toEqual([
        ...userMessages,
        { ...assistant, content: assistant.content.filter((part) => part.type !== 'reasoning') },
        toolMessage,
      ]);
      expect(result.modelId).toBe(fallbackModelId);
      expect(result.steps).toEqual([toolStep, finalStep]);
      expect(result.stepAttempts).toEqual([1, 2]);
    });

    it('失败前没有以工具结果收尾的步骤时从头重跑，不带前缀', async () => {
      const finalStep = textStep('你好');
      mockGenerateText
        .mockImplementationOnce(async (options) => {
          await (options as GenerateOptions).onStepFinish?.(textStep('<think>x</think>你好'));
          return makeGenerateResult({ text: '<think>x</think>你好' });
        })
        .mockResolvedValueOnce(makeGenerateResult({ text: '你好', steps: [finalStep] }));
      const onAttemptStart = jest.fn();

      const result = await service.generate({
        role: ModelRole.Chat,
        prompt: 'hello',
        disableFallbacks: true,
        config: { maxRetries: 3 },
        onAttemptStart,
      });

      expect(getGenerateOptions(1).prompt).toBe('hello');
      expect(getGenerateOptions(1).messages).toBeUndefined();
      expect(onAttemptStart).toHaveBeenNthCalledWith(2, {
        modelId: primaryModelId,
        attempt: 2,
        resumedStepCount: 0,
      });
      expect(result.steps).toEqual([finalStep]);
      expect(result.stepAttempts).toEqual([2]);
    });

    it('首次尝试（无续接）原样透传调用方的 stopWhen 与 prepareStep，多步循环不被 SDK 默认单步截断', async () => {
      const finalStep = textStep('你好');
      mockGenerateText.mockResolvedValueOnce(
        makeGenerateResult({ text: '你好', steps: [finalStep] }),
      );
      const prepareStep = jest.fn().mockReturnValue({});
      const stopWhen = jest.fn().mockReturnValue(false);

      await service.generate({
        role: ModelRole.Chat,
        messages: userMessages as never,
        disableFallbacks: true,
        prepareStep,
        stopWhen: [stopWhen],
      });

      expect(mockGenerateText).toHaveBeenCalledTimes(1);
      const options = getGenerateOptions(0);
      // 无续接前缀时不需要包装：必须是同一引用，缺失即退化为 stepCountIs(1) 单步
      expect(options.prepareStep).toBe(prepareStep);
      expect(options.stopWhen).toEqual([stopWhen]);
    });
  });

  describe('generateStructured', () => {
    it('should retry and fall back when the lazy structured output is empty', async () => {
      const schema = z.object({ score: z.number() });
      const emptyResult = makeGenerateResult({ output: undefined });
      const fallbackResult = makeGenerateResult({ output: { score: 0.9 } });
      mockGenerateText
        .mockResolvedValueOnce(emptyResult)
        .mockResolvedValueOnce(emptyResult)
        .mockResolvedValueOnce(fallbackResult);

      const result = await service.generateStructured({
        role: ModelRole.Extract,
        prompt: 'extract',
        schema,
        config: { maxRetries: 2 },
      });

      expect(result.output).toEqual({ score: 0.9 });
      expect(result.modelId).toBe(fallbackModelId);
      expect(getGenerateModelIds()).toEqual([primaryModelId, primaryModelId, fallbackModelId]);
      expect(mockReliable.classifyError).toHaveBeenCalledTimes(2);
      expect(mockOutputObject).toHaveBeenCalledWith(
        expect.objectContaining({
          schema,
          name: 'StructuredOutput',
        }),
      );
    });
  });

  describe('stream', () => {
    it('should try the fallback model when the primary stream initialization fails', async () => {
      const streamResult = {
        textStream: 'fallback stream',
        fullStream: testStream([{ type: 'text-delta' }]),
      } as unknown as ReturnType<typeof streamText>;
      mockStreamText
        .mockReturnValueOnce({
          fullStream: testStream([{ type: 'start' }, { type: 'error', error: new Error('503') }]),
        } as unknown as ReturnType<typeof streamText>)
        .mockReturnValueOnce(streamResult);

      const result = await service.stream({
        role: ModelRole.Chat,
        prompt: 'hello',
      });

      expect(result).toBe(streamResult);
      expect(getStreamModelIds()).toEqual([primaryModelId, fallbackModelId]);
    });
  });

  describe('supportsVisionInput', () => {
    it('should return true when the primary model supports vision', async () => {
      mockSupportsVision.mockReturnValue(true);

      await expect(
        service.supportsVisionInput({
          role: ModelRole.Vision,
        }),
      ).resolves.toBe(true);

      expect(mockSupportsVision).toHaveBeenNthCalledWith(1, primaryModelId);
      expect(mockSupportsVision).toHaveBeenCalledTimes(1);
    });

    it('should ignore text-only fallbacks when the primary model supports vision', async () => {
      mockSupportsVision.mockImplementation((modelId: string) => modelId === primaryModelId);

      await expect(
        service.supportsVisionInput({
          role: ModelRole.Vision,
        }),
      ).resolves.toBe(true);

      expect(mockSupportsVision).toHaveBeenCalledTimes(1);
      expect(mockSupportsVision).toHaveBeenCalledWith(primaryModelId);
    });

    it('should return true when only a fallback supports vision (whole-turn switch)', async () => {
      // 2026-07-28 语义：链上任一候选认图即按多模态构建请求，
      // 纯文本主模型在生成时被 vision 闸门跳过，整轮落到认图 fallback。
      mockSupportsVision.mockImplementation((modelId: string) => modelId !== primaryModelId);

      await expect(
        service.supportsVisionInput({
          role: ModelRole.Vision,
        }),
      ).resolves.toBe(true);
    });

    it('should return false when no candidate on the route supports vision', async () => {
      mockSupportsVision.mockReturnValue(false);

      await expect(
        service.supportsVisionInput({
          role: ModelRole.Vision,
        }),
      ).resolves.toBe(false);
    });
  });

  describe('generateSimple', () => {
    it('should return only the text field from generate', async () => {
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult({ text: 'simple text' }));

      const result = await service.generateSimple({
        systemPrompt: 'system prompt',
        userMessage: 'user message',
        role: ModelRole.Chat,
      });

      expect(result).toBe('simple text');
      expect(mockGenerateText).toHaveBeenCalledWith(
        expect.objectContaining({
          system: 'system prompt',
          messages: [{ role: 'user', content: 'user message' }],
        }),
      );
    });
  });

  describe('role model overrides（运行时角色模型覆盖）', () => {
    const overrideModelId = 'deepseek/deepseek-v4-pro';

    function makeServiceWithOverrides(
      getRoleModelOverride: (role: string) => Promise<string | undefined>,
    ) {
      return new LlmExecutorService(
        mockRouter as unknown as RouterService,
        mockRegistry as unknown as RegistryService,
        mockReliable as unknown as ReliableService,
        undefined,
        { getRoleModelOverride },
      );
    }

    it('无显式 modelId 时应用角色覆盖', async () => {
      const getOverride = jest.fn().mockResolvedValue(overrideModelId);
      const overriddenService = makeServiceWithOverrides(getOverride);
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult());

      await overriddenService.generate({ role: ModelRole.Repair, prompt: 'hi' });

      expect(getOverride).toHaveBeenCalledWith('repair');
      expect(mockRouter.resolveRoute).toHaveBeenCalledWith(
        expect.objectContaining({ overrideModelId }),
      );
    });

    it('调用方显式 modelId 优先于角色覆盖，覆盖源不被查询', async () => {
      const getOverride = jest.fn().mockResolvedValue(overrideModelId);
      const overriddenService = makeServiceWithOverrides(getOverride);
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult());

      await overriddenService.generate({
        role: ModelRole.Repair,
        modelId: 'qwen/qwen3.7-plus',
        prompt: 'hi',
      });

      expect(getOverride).not.toHaveBeenCalled();
      expect(mockRouter.resolveRoute).toHaveBeenCalledWith(
        expect.objectContaining({ overrideModelId: 'qwen/qwen3.7-plus' }),
      );
    });

    it('覆盖源读取失败时回退环境变量角色路由，不阻塞生成', async () => {
      const overriddenService = makeServiceWithOverrides(
        jest.fn().mockRejectedValue(new Error('redis down')),
      );
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult());

      const result = await overriddenService.generate({ role: ModelRole.Repair, prompt: 'hi' });

      expect(result.text).toBe('mock response');
      expect(mockRouter.resolveRoute).toHaveBeenCalledWith(
        expect.objectContaining({ overrideModelId: undefined }),
      );
    });

    it('覆盖源返回 undefined（未配置）时走角色路由', async () => {
      const overriddenService = makeServiceWithOverrides(jest.fn().mockResolvedValue(undefined));
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult());

      await overriddenService.generate({ role: ModelRole.Evaluate, prompt: 'hi' });

      expect(getGenerateModelIds()).toEqual([primaryModelId]);
    });
  });

  describe('fallback chain overrides（运行时降级链覆盖）', () => {
    const dbChain = ['qwen/qwen3.7-plus', 'deepseek/deepseek-flash'];

    function makeServiceWithChainOverride(
      getFallbackChainOverride: (role: string) => Promise<string[] | undefined>,
    ) {
      return new LlmExecutorService(
        mockRouter as unknown as RouterService,
        mockRegistry as unknown as RegistryService,
        mockReliable as unknown as ReliableService,
        undefined,
        {
          getRoleModelOverride: jest.fn().mockResolvedValue(undefined),
          getFallbackChainOverride,
        },
      );
    }

    it('调用方未显式传 fallbacks 时应用 Dashboard 降级链覆盖', async () => {
      const getChain = jest.fn().mockResolvedValue(dbChain);
      const overriddenService = makeServiceWithChainOverride(getChain);
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult());

      await overriddenService.generate({ role: ModelRole.Chat, prompt: 'hi' });

      expect(getChain).toHaveBeenCalledWith('chat');
      expect(mockRouter.resolveRoute).toHaveBeenCalledWith(
        expect.objectContaining({ fallbacks: dbChain }),
      );
    });

    it('调用方显式 fallbacks 优先于降级链覆盖', async () => {
      const getChain = jest.fn().mockResolvedValue(dbChain);
      const overriddenService = makeServiceWithChainOverride(getChain);
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult());

      await overriddenService.generate({
        role: ModelRole.Chat,
        fallbacks: ['deepseek/deepseek-flash'],
        prompt: 'hi',
      });

      expect(getChain).not.toHaveBeenCalled();
      expect(mockRouter.resolveRoute).toHaveBeenCalledWith(
        expect.objectContaining({ fallbacks: ['deepseek/deepseek-flash'] }),
      );
    });

    it('覆盖源读取失败时回退环境变量链，不阻塞生成', async () => {
      const overriddenService = makeServiceWithChainOverride(
        jest.fn().mockRejectedValue(new Error('redis down')),
      );
      mockGenerateText.mockResolvedValueOnce(makeGenerateResult());

      const result = await overriddenService.generate({ role: ModelRole.Chat, prompt: 'hi' });

      expect(result.text).toBe('mock response');
      expect(mockRouter.resolveRoute).toHaveBeenCalledWith(
        expect.objectContaining({ fallbacks: undefined }),
      );
    });
  });
});
