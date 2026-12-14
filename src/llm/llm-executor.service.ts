import { boundedModelAttempts } from '@infra/config/constants/runtime-retry.constants';
import { toErrorMessage } from '@infra/utils/error.util';
import { attachReplayEvidence } from '@infra/utils/action-receipt.util';
import { currentExecutionSignal } from '@infra/utils/execution-signal';
import { setTimeout as delay } from 'node:timers/promises';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  Output,
  generateText,
  streamText,
  type ModelMessage,
  type StepResult,
  type ToolSet,
} from 'ai';
import { DEEPSEEK_FLASH_MODEL_ID, ModelProvider } from '@providers/models';
import { RegistryService } from '@providers/registry.service';
import { ReliableService } from '@providers/reliable.service';
import { RouterService } from '@providers/router.service';
import { supportsVision, type ReliableConfig } from '@providers/types';
import type { AgentError } from '@shared-types/agent-error.types';
import { AgentTracerService } from '@observability/agent-tracer.service';
import type { LlmAttemptTrace } from '@observability/observer.interface';
import { z } from 'zod';
import { type LlmThinkingConfig, ModelRole, type ReplyModelRoute } from './llm.types';
import { ROLE_MODEL_OVERRIDES, type RoleModelOverridesProvider } from './role-model-overrides';
import { snapshotToolDefinitions } from './tool-definition-snapshot';
import { ToolReplayFence, type ToolReplayPolicy } from './tool-replay-fence';
import type { ToolReplayEvidence } from '@shared-types/tool-replay.types';

export interface LlmGenerateOptions extends Omit<Parameters<typeof generateText>[0], 'model'> {
  replyModelRoute?: ReplyModelRoute;
  /** Caller-declared external action fence, retained through every provider attempt. */
  toolReplayPolicy?: ToolReplayPolicy;
  role?: ModelRole | string;
  modelId?: string;
  fallbacks?: string[];
  disableFallbacks?: boolean;
  config?: Partial<ReliableConfig>;
  thinking?: LlmThinkingConfig;
  onPreparedRequest?: (request: Record<string, unknown>) => Promise<void> | void;
  /**
   * Validate lazy result fields while still inside the retry/fallback loop.
   * AI SDK structured output can throw only when `result.output` is accessed.
   */
  validateResult?: (result: Awaited<ReturnType<typeof generateText>>) => void;
  /**
   * 每次真实 provider 尝试（含同模型重试与降级）发起前回调。
   *
   * 失败尝试同样触发 onStepFinish，调用方须借此校正步骤墙钟锚：`resumedStepCount`
   * 是本次尝试从上次失败尝试续接的已完成步数（见 {@link LlmGenerateResult.stepAttempts}），
   * 这些步的 onStepFinish 不会再次触发，调用方应保留它们的墙钟、丢弃其后的孤儿墙钟；
   * 为 0 时按从头重跑处理（重置锚点）。
   */
  onAttemptStart?: (info: { modelId: string; attempt: number; resumedStepCount: number }) => void;
  /** 观测用途标签，随 llm_execution 事件落库；不参与模型请求。 */
  purpose?: string;
}

export interface LlmGenerateStructuredOptions<TSchema extends z.ZodTypeAny>
  extends Omit<LlmGenerateOptions, 'output'> {
  schema: TSchema;
  outputName?: string;
  /**
   * schema 校验通过后的业务级校验：抛错即视为本次生成失败，走与 API 错误相同的
   * 重试/降级策略。用于拦截"结构合法但内容损坏"的输出（如约束解码截断）。
   */
  validateOutput?: (output: unknown) => void;
}

export interface LlmStreamOptions extends Omit<Parameters<typeof streamText>[0], 'model'> {
  replyModelRoute?: ReplyModelRoute;
  toolReplayPolicy?: ToolReplayPolicy;
  role?: ModelRole | string;
  modelId?: string;
  fallbacks?: string[];
  disableFallbacks?: boolean;
  thinking?: LlmThinkingConfig;
  onPreparedRequest?: (request: Record<string, unknown>) => Promise<void> | void;
  /** 观测用途标签，随 llm_execution 事件落库；不参与模型请求。 */
  purpose?: string;
}

export type LlmGenerateResult = Awaited<ReturnType<typeof generateText>> & {
  /** 经重试/降级后真正成功返回结果的模型，而非调用方请求的首选模型。 */
  modelId: string;
  /**
   * 与 `steps` 等长：每一步由本次 llm-executor 调用的第几次真实尝试（1 起，跨模型累计）产出。
   *
   * 多步循环中途失败（provider 超时/5xx/结果校验不过）时，重试**不从 step 0 重放**：
   * 上次尝试已完成的工具步（含工具结果）作为对话前缀续接，`steps` 里也原样保留，
   * 已提交的副作用（预约/拉群/发定位）不会被再次执行。只有全部来自同一次尝试时才全为 1。
   */
  stepAttempts: number[];
};

/** 多步循环里已完成、可作为下次尝试对话前缀续接的步骤。 */
type LoopStep = StepResult<ToolSet>;

interface ResumableSteps {
  steps: LoopStep[];
  /** 与 steps 等长：产出该步的尝试序号。 */
  attempts: number[];
  /** 产出这些步骤的模型；换模型续接时需剥离其 reasoning 段。 */
  modelId: string;
}

type StructuredGenerateResult<TSchema extends z.ZodTypeAny> = LlmGenerateResult & {
  output: z.infer<TSchema>;
};

type ProviderOptions = NonNullable<Parameters<typeof generateText>[0]['providerOptions']>;

const VISIBLE_THINK_TAG_PATTERN = /<\/?think\s*>/i;
const OPAQUE_NUMERIC_REPLY_PATTERN = /^\d{12,}$/;

interface ExecutionPlan {
  role: ModelRole | string;
  primaryModelId: string;
  fallbackModelIds: string[];
}

@Injectable()
export class LlmExecutorService {
  private readonly logger = new Logger(LlmExecutorService.name);

  constructor(
    private readonly router: RouterService,
    private readonly registry: RegistryService,
    private readonly reliable: ReliableService,
    @Optional()
    private readonly tracer?: AgentTracerService,
    @Optional()
    @Inject(ROLE_MODEL_OVERRIDES)
    private readonly roleModelOverrides?: RoleModelOverridesProvider,
  ) {}

  async generate(options: LlmGenerateOptions): Promise<LlmGenerateResult> {
    const {
      config,
      onPreparedRequest,
      onAttemptStart,
      thinking,
      validateResult,
      purpose,
      toolReplayPolicy,
      replyModelRoute,
      ...routeOptions
    } = options;
    const signal = currentExecutionSignal(routeOptions.abortSignal);
    signal?.throwIfAborted();
    if (signal) routeOptions.abortSignal = signal;
    const plan = await this.resolveExecutionPlanWithOverrides(routeOptions, replyModelRoute);
    const executionStartMs = Date.now();
    const trail: LlmAttemptTrace[] = [];
    let backoffTotalMs = 0;
    let lastRawError: unknown = null;
    const requiresVisionInput = this.hasVisionInput(routeOptions.messages);

    await this.emitPreparedRequest(plan, routeOptions, thinking, onPreparedRequest);

    let previousModelId: string | undefined;
    // 上次失败尝试留下的已完成步骤：下次尝试（同模型重试或降级）从这里续接，不从 step 0 重放。
    let carried: ResumableSteps | null = null;
    let attemptOrdinal = 0;
    const toolFence = new ToolReplayFence(toolReplayPolicy);
    const fencedTools = toolFence.wrap(routeOptions.tools, signal);
    const attemptedProviders = new Set<string>();
    for (const modelId of this.iterateCandidateModels(plan)) {
      signal?.throwIfAborted();
      const provider = modelId.split('/')[0];
      if (attemptedProviders.has(provider)) continue;
      if (replyModelRoute?.unavailableProviders.has(provider)) {
        trail.push(this.buildSkippedAttempt(modelId, executionStartMs, '本轮该供应商已不可用'));
        continue;
      }
      if (requiresVisionInput && !supportsVision(modelId)) {
        trail.push(this.buildSkippedAttempt(modelId, executionStartMs, '模型不支持图片输入'));
        continue;
      }
      if (!this.reliable.isModelAvailable(modelId)) {
        trail.push(this.buildSkippedAttempt(modelId, executionStartMs, 'provider未注册'));
        continue;
      }

      attemptedProviders.add(provider);
      if (replyModelRoute && modelId !== plan.primaryModelId)
        replyModelRoute.fallbackModelId = modelId;
      const model = this.registry.resolve(modelId);
      const effectiveThinking = this.resolveRequestThinking(modelId, thinking, requiresVisionInput);
      const providerOptions = this.buildProviderOptions(modelId, effectiveThinking);
      const params = this.buildGenerateParams(
        { ...routeOptions, tools: fencedTools },
        providerOptions,
      );
      const retryConfig = this.reliable.getRetryConfig(config);
      retryConfig.maxRetries = boundedModelAttempts(retryConfig.maxRetries);

      this.emitModelAttempt(plan, modelId, previousModelId, this.formatAttempt(trail.at(-1)));
      previousModelId = modelId;

      for (let attempt = 1; attempt <= retryConfig.maxRetries; attempt += 1) {
        signal?.throwIfAborted();
        const attemptStartMs = Date.now();
        attemptOrdinal += 1;
        const resumed = this.selectResumableSteps(carried);
        const completedSteps: LoopStep[] = [];
        onAttemptStart?.({ modelId, attempt, resumedStepCount: resumed.steps.length });
        try {
          signal?.throwIfAborted();
          const result = await generateText({
            ...this.buildAttemptParams(params, resumed, modelId, completedSteps),
            model,
            maxRetries: 0,
          } as Parameters<typeof generateText>[0]);
          signal?.throwIfAborted();
          this.assertUsableChatResult(result, plan.role);
          validateResult?.(result);
          trail.push({
            modelId,
            attempt,
            startOffsetMs: attemptStartMs - executionStartMs,
            durationMs: Date.now() - attemptStartMs,
            status: 'success',
            ...(resumed.steps.length > 0 ? { resumedSteps: resumed.steps.length } : {}),
          });
          this.emitLlmExecution(
            plan,
            'generate',
            modelId,
            trail,
            executionStartMs,
            backoffTotalMs,
            {
              purpose,
              inputTokens: result.usage?.inputTokens,
              outputTokens: result.usage?.outputTokens,
            },
          );
          // 结果对象由 AI SDK 创建；附加路由层实际 modelId，供业务观测区分首选与 fallback。
          // text/toolCalls/finishReason 等都是按 steps 派生的 getter，续接的前缀步并回 steps
          // 后它们自然覆盖整轮（最终文本取末步）。
          const newSteps = (result.steps ?? []) as LoopStep[];
          return Object.assign(result, {
            modelId,
            steps: [...resumed.steps, ...newSteps],
            stepAttempts: [...resumed.attempts, ...newSteps.map(() => attemptOrdinal)],
          });
        } catch (err) {
          lastRawError = err;
          carried = {
            steps: [...resumed.steps, ...completedSteps],
            attempts: [...resumed.attempts, ...completedSteps.map(() => attemptOrdinal)],
            modelId,
          };
          toolFence.observe(carried.steps);
          // Keep the outcome of any tool that started before the owner lost its lease.
          if (signal?.aborted) throw attachReplayEvidence(signal.reason, toolFence.snapshot());
          const category = this.reliable.classifyError(err);
          if (category === 'provider_unavailable' || category === 'rate_limited')
            replyModelRoute?.unavailableProviders.add(provider);
          const message = toErrorMessage(err);
          const entry: LlmAttemptTrace = {
            modelId,
            attempt,
            startOffsetMs: attemptStartMs - executionStartMs,
            durationMs: Date.now() - attemptStartMs,
            status: 'error',
            errorCategory: category,
            error: this.truncateErrorForTrace(message),
            ...(resumed.steps.length > 0 ? { resumedSteps: resumed.steps.length } : {}),
          };
          trail.push(entry);

          if (toolFence.hasUnresumableAction(this.selectResumableSteps(carried).steps)) {
            this.emitLlmExecution(plan, 'generate', null, trail, executionStartMs, backoffTotalMs, {
              purpose,
            });
            throw this.buildExhaustedError(plan, trail, lastRawError, toolFence.snapshot());
          }

          if (!this.reliable.shouldRetry(category, attempt, retryConfig)) {
            break;
          }

          const backoff = this.reliable.getBackoffMs(attempt, err, retryConfig);
          entry.backoffMs = backoff;
          backoffTotalMs += backoff;
          this.logger.warn(
            `${modelId} 重试 ${attempt}/${retryConfig.maxRetries}, 等待 ${backoff}ms` +
              (completedSteps.length > 0 ? `, 已完成 ${completedSteps.length} 步将续接` : ''),
          );
          try {
            await delay(backoff, undefined, { signal });
          } catch (error) {
            if (signal?.aborted) throw attachReplayEvidence(signal.reason, toolFence.snapshot());
            throw error;
          }
        }
      }
    }

    this.emitLlmExecution(plan, 'generate', null, trail, executionStartMs, backoffTotalMs, {
      purpose,
    });
    throw this.buildExhaustedError(plan, trail, lastRawError, toolFence.snapshot());
  }

  async generateStructured<TSchema extends z.ZodTypeAny>(
    options: LlmGenerateStructuredOptions<TSchema>,
  ): Promise<StructuredGenerateResult<TSchema>> {
    const { schema, outputName = 'StructuredOutput', validateOutput, ...rest } = options;
    const result = await this.generate({
      ...rest,
      output: Output.object({
        schema,
        name: outputName,
      }),
      // `output` is a lazy AI SDK getter. Access it before leaving generate() so
      // no-output failures use the same retry and model fallback policy as API errors.
      validateResult: (candidate) => {
        if (!candidate.output) throw new Error('No structured output returned');
        validateOutput?.(candidate.output);
      },
    });

    return result as StructuredGenerateResult<TSchema>;
  }

  async stream(options: LlmStreamOptions): Promise<ReturnType<typeof streamText>> {
    const {
      onPreparedRequest,
      thinking,
      purpose,
      toolReplayPolicy,
      replyModelRoute,
      ...routeOptions
    } = options;
    const signal = currentExecutionSignal(routeOptions.abortSignal);
    signal?.throwIfAborted();
    if (signal) routeOptions.abortSignal = signal;
    const toolFence = new ToolReplayFence(toolReplayPolicy);
    routeOptions.tools = toolFence.wrap(routeOptions.tools, signal);
    const plan = await this.resolveExecutionPlanWithOverrides(routeOptions, replyModelRoute);
    const executionStartMs = Date.now();
    const trail: LlmAttemptTrace[] = [];
    const requiresVisionInput = this.hasVisionInput(routeOptions.messages);
    await this.emitPreparedRequest(plan, routeOptions, thinking, onPreparedRequest);

    let lastError: Error | undefined;
    let previousModelId: string | undefined;
    const attemptedProviders = new Set<string>();
    for (const modelId of this.iterateCandidateModels(plan)) {
      signal?.throwIfAborted();
      const provider = modelId.split('/')[0];
      if (attemptedProviders.has(provider)) continue;
      if (replyModelRoute?.unavailableProviders.has(provider)) {
        trail.push(this.buildSkippedAttempt(modelId, executionStartMs, '本轮该供应商已不可用'));
        continue;
      }
      if (requiresVisionInput && !supportsVision(modelId)) {
        trail.push(this.buildSkippedAttempt(modelId, executionStartMs, '模型不支持图片输入'));
        lastError = new Error(`模型不支持图片输入: ${modelId}`);
        continue;
      }
      if (!this.reliable.isModelAvailable(modelId)) {
        trail.push(this.buildSkippedAttempt(modelId, executionStartMs, 'provider未注册'));
        lastError = new Error(`模型不可用: ${modelId}`);
        continue;
      }

      attemptedProviders.add(provider);
      if (replyModelRoute && modelId !== plan.primaryModelId)
        replyModelRoute.fallbackModelId = modelId;
      const attemptStartMs = Date.now();
      try {
        this.emitModelAttempt(plan, modelId, previousModelId, this.formatAttempt(trail.at(-1)));
        previousModelId = modelId;
        const effectiveThinking = this.resolveRequestThinking(
          modelId,
          thinking,
          requiresVisionInput,
        );
        const streamResult = streamText({
          ...this.buildStreamParams(
            routeOptions,
            this.buildProviderOptions(modelId, effectiveThinking),
          ),
          model: this.registry.resolve(modelId),
          maxRetries: 0,
        } as Parameters<typeof streamText>[0]);
        // streamText returns before the HTTP request. Probe its tee before exposing the stream
        // to the caller, so only failures before any output/tool execution can switch providers.
        const probe = streamResult.fullStream.getReader();
        try {
          for (;;) {
            const { value, done } = await probe.read();
            signal?.throwIfAborted();
            if (done) throw new Error('Model stream closed before producing a response');
            if (value.type === 'error') throw value.error;
            if (value.type === 'abort') throw new Error(value.reason ?? 'Model stream aborted');
            if (!['start', 'start-step', 'text-start', 'reasoning-start'].includes(value.type))
              break;
          }
        } finally {
          void probe.cancel().catch(() => undefined);
          probe.releaseLock();
        }
        trail.push({
          modelId,
          attempt: 1,
          startOffsetMs: attemptStartMs - executionStartMs,
          durationMs: Date.now() - attemptStartMs,
          status: 'success',
        });
        this.emitLlmExecution(plan, 'stream', modelId, trail, executionStartMs, 0, { purpose });
        return streamResult;
      } catch (error) {
        let err: Error;
        if (error instanceof Error) {
          err = error;
        } else {
          err = new Error(String(error));
        }
        lastError = err;
        if (signal?.aborted) throw attachReplayEvidence(signal.reason, toolFence.snapshot());
        const category = this.reliable.classifyError(err);
        if (category === 'provider_unavailable' || category === 'rate_limited')
          replyModelRoute?.unavailableProviders.add(provider);
        trail.push({
          modelId,
          attempt: 1,
          startOffsetMs: attemptStartMs - executionStartMs,
          durationMs: Date.now() - attemptStartMs,
          status: 'error',
          errorCategory: category,
          error: this.truncateErrorForTrace(err.message),
        });
        if (toolFence.snapshot().length > 0) {
          throw this.buildExhaustedError(plan, trail, lastError, toolFence.snapshot());
        }
        this.logger.warn(`流式初始化失败，尝试下一个模型: ${modelId}; ${err.message}`);
      }
    }

    this.emitLlmExecution(plan, 'stream', null, trail, executionStartMs, 0, { purpose });
    throw this.buildExhaustedError(plan, trail, lastError);
  }

  async generateSimple(params: {
    systemPrompt: string;
    userMessage: string;
    role?: ModelRole | string;
    modelId?: string;
    fallbacks?: string[];
    disableFallbacks?: boolean;
    thinking?: LlmThinkingConfig;
  }): Promise<string> {
    const { systemPrompt, userMessage, role, modelId, fallbacks, disableFallbacks, thinking } =
      params;
    const result = await this.generate({
      role,
      modelId,
      fallbacks,
      disableFallbacks,
      thinking,
      system: systemPrompt,
      messages: [{ role: 'user', content: userMessage }],
    });

    return result.text;
  }

  /**
   * 当前路由（primary + 降级链）是否有任一候选支持图片输入。
   *
   * 语义：只要链上存在认图候选就按多模态构建请求——纯文本主模型
   * （如 DeepSeek V4 Pro）会在生成时被 vision 闸门跳过，整轮落到链上首个认图候选亲眼看图，
   * 取代旧的「主模型不认图就预描述转文字」间接路径（信息保真更高、save_image_description
   * 回到一手描述）。链上全为纯文本模型时返回 false；该场景由 reply-workflow 的运行时
   * 兼容重跑兜底（入站预描述分支已于 废弃）。
   */
  async supportsVisionInput(options: {
    replyModelRoute?: ReplyModelRoute;
    role?: ModelRole | string;
    modelId?: string;
    fallbacks?: string[];
    disableFallbacks?: boolean;
  }): Promise<boolean> {
    const plan = await this.resolveExecutionPlanWithOverrides(options, options.replyModelRoute);
    return this.iterateCandidateModels(plan).some((modelId) => supportsVision(modelId));
  }

  /**
   * 带运行时角色覆盖的路由解析。优先级：调用方显式 modelId > Dashboard 角色覆盖
   * （ROLE_MODEL_OVERRIDES，如 agent_reply_config.repairModelId）> AGENT_{ROLE}_MODEL
   * 环境变量。覆盖读取失败回退环境变量链；Qwen 主聊在未配置降级链时以 Flash 保底。
   */
  private async resolveExecutionPlanWithOverrides(
    options: {
      role?: ModelRole | string;
      modelId?: string;
      fallbacks?: string[];
      disableFallbacks?: boolean;
    },
    replyModelRoute?: ReplyModelRoute,
  ): Promise<ExecutionPlan> {
    if (replyModelRoute?.fallbackModelId && !options.disableFallbacks) {
      return this.resolveExecutionPlan({
        role: options.role,
        modelId: replyModelRoute.fallbackModelId,
        disableFallbacks: true,
      });
    }
    const effective = { ...options };
    const role = String(options.role ?? ModelRole.Chat);

    // 降级链覆盖：调用方未显式传 fallbacks 时，Dashboard 配置的链优先于环境变量链。
    if (effective.fallbacks === undefined && !effective.disableFallbacks) {
      try {
        const chain = await this.roleModelOverrides?.getFallbackChainOverride?.(role);
        if (chain?.length) {
          effective.fallbacks = chain;
        }
      } catch (error) {
        this.logger.warn(`读取降级链覆盖失败，回退环境变量链: role=${role}`, error);
      }
    }

    if (!effective.modelId?.trim() && this.roleModelOverrides) {
      try {
        const override = await this.roleModelOverrides.getRoleModelOverride(role);
        if (override) {
          return this.resolveExecutionPlan({ ...effective, modelId: override }, replyModelRoute);
        }
      } catch (error) {
        this.logger.warn(`读取角色模型覆盖失败，回退环境变量路由: role=${role}`, error);
      }
    }
    return this.resolveExecutionPlan(effective, replyModelRoute);
  }

  private resolveExecutionPlan(
    options: {
      role?: ModelRole | string;
      modelId?: string;
      fallbacks?: string[];
      disableFallbacks?: boolean;
    },
    replyModelRoute?: ReplyModelRoute,
  ): ExecutionPlan {
    const role = options.role ?? ModelRole.Chat;
    const route = this.router.resolveRoute({
      role,
      overrideModelId: options.modelId,
      fallbacks: options.fallbacks,
      disableFallbacks: options.disableFallbacks,
    });

    return {
      role,
      primaryModelId: route.modelId,
      fallbackModelIds:
        replyModelRoute &&
        !options.disableFallbacks &&
        options.fallbacks === undefined &&
        !route.fallbacks?.length &&
        route.modelId.split('/')[0] === ModelProvider.Qwen
          ? [DEEPSEEK_FLASH_MODEL_ID]
          : (route.fallbacks ?? []),
    };
  }

  private iterateCandidateModels(plan: ExecutionPlan): string[] {
    return Array.from(new Set([plan.primaryModelId, ...plan.fallbackModelIds].filter(Boolean)));
  }

  private buildSkippedAttempt(
    modelId: string,
    executionStartMs: number,
    reason: string,
  ): LlmAttemptTrace {
    return {
      modelId,
      attempt: 0,
      startOffsetMs: Date.now() - executionStartMs,
      durationMs: 0,
      status: 'skipped',
      error: reason,
    };
  }

  /** 尝试轨迹条目 → 单行可读文本（耗尽错误信息与 model_fallback reason 复用）。 */
  private formatAttempt(entry?: LlmAttemptTrace): string | undefined {
    if (!entry) return undefined;
    if (entry.status === 'skipped') return `${entry.modelId}: ${entry.error}`;
    const category = entry.errorCategory ? `${entry.errorCategory}; ` : '';
    return `${entry.modelId} attempt ${entry.attempt}: ${category}${entry.error ?? entry.status}`;
  }

  /** provider 错误可能携带响应体片段；事件表只留可归因的头部，全文归日志/异常链路。 */
  private truncateErrorForTrace(message: string): string {
    const MAX_LENGTH = 300;
    return message.length <= MAX_LENGTH ? message : `${message.slice(0, MAX_LENGTH)}…`;
  }

  /** 一次 llm-executor 调用收尾（成功或耗尽）时无条件发射尝试轨迹事件。 */
  private emitLlmExecution(
    plan: ExecutionPlan,
    mode: 'generate' | 'stream',
    finalModelId: string | null,
    attempts: LlmAttemptTrace[],
    executionStartMs: number,
    backoffTotalMs: number,
    extra?: { purpose?: string; inputTokens?: number; outputTokens?: number },
  ): void {
    this.tracer?.emit({
      type: 'llm_execution',
      role: String(plan.role),
      mode,
      primaryModelId: plan.primaryModelId,
      finalModelId,
      status: finalModelId !== null ? 'success' : 'exhausted',
      attemptCount: attempts.filter((entry) => entry.status !== 'skipped').length,
      totalDurationMs: Date.now() - executionStartMs,
      backoffTotalMs,
      attempts,
      purpose: extra?.purpose,
      inputTokens: extra?.inputTokens,
      outputTokens: extra?.outputTokens,
    });
  }

  private emitModelAttempt(
    plan: ExecutionPlan,
    modelId: string,
    previousModelId: string | undefined,
    reason?: string,
  ): void {
    this.tracer?.emit({
      type: 'model_call',
      modelId,
      role: String(plan.role),
    });

    if (modelId === plan.primaryModelId) return;
    this.tracer?.emit({
      type: 'model_fallback',
      fromModel: previousModelId ?? plan.primaryModelId,
      toModel: modelId,
      reason: reason ?? 'previous_model_failed',
    });
  }

  private hasVisionInput(messages: LlmGenerateOptions['messages']): boolean {
    if (!Array.isArray(messages)) return false;
    return messages.some((message) => {
      const content = message.content;
      if (!Array.isArray(content)) return false;
      return content.some((part) => part && typeof part === 'object' && part.type === 'image');
    });
  }

  /**
   * DashScope 的标准 `reasoning_content` 已由 @ai-sdk/openai-compatible 分离。
   * 线上 badcase 表明 Qwen deep-thinking 图片回合仍可能把畸形 `<think>` 写进 content；
   * 在该组合稳定前仅关闭图片回合 thinking，文本回合保持原配置。
   */
  private resolveRequestThinking(
    modelId: string,
    thinking: LlmThinkingConfig | undefined,
    hasVisionInput: boolean,
  ): LlmThinkingConfig | undefined {
    if (hasVisionInput && modelId.startsWith('qwen/') && thinking?.type === 'enabled') {
      return { type: 'disabled', budgetTokens: 0 };
    }
    return thinking;
  }

  /**
   * Treat malformed candidate-facing chat completions as retryable provider failures so the
   * existing same-model retry/fallback chain can regenerate with the original images and tools.
   * Output guardrail keeps the same checks as defense in depth for any path that bypasses here.
   */
  private assertUsableChatResult(
    result: Awaited<ReturnType<typeof generateText>>,
    role: ModelRole | string,
  ): void {
    if (role !== ModelRole.Chat) return;
    const text = result.text?.trim() ?? '';
    if (!text) return;

    if (VISIBLE_THINK_TAG_PATTERN.test(text)) {
      throw new Error('Invalid model response: visible chat text contains <think> markup');
    }
    if (OPAQUE_NUMERIC_REPLY_PATTERN.test(text)) {
      throw new Error('Invalid model response: visible chat text is an opaque numeric identifier');
    }
  }

  private buildProviderOptions(
    modelId: string,
    thinking?: LlmThinkingConfig,
  ): ProviderOptions | undefined {
    const [provider] = modelId.split('/');
    if (!provider || !thinking) return undefined;

    const isDeepMode = thinking.type === 'enabled';
    const effort = thinking.effort ?? 'high';
    if (provider === 'qwen') {
      return {
        qwen: { enable_thinking: isDeepMode, ...(isDeepMode && { reasoningEffort: effort }) },
      };
    }
    if (provider === 'deepseek') {
      return {
        deepseek: {
          thinking: { type: thinking.type },
          ...(isDeepMode && { reasoningEffort: effort }),
        },
      };
    }
    return undefined;
  }

  private buildGenerateParams(
    options: Omit<LlmGenerateOptions, 'config' | 'onPreparedRequest' | 'thinking'>,
    providerOptions?: ProviderOptions,
  ): Omit<Parameters<typeof generateText>[0], 'model'> {
    const {
      role: _role,
      modelId: _modelId,
      fallbacks: _fallbacks,
      disableFallbacks: _disable,
      ...params
    } = options;
    return providerOptions ? { ...params, providerOptions } : params;
  }

  /**
   * 从上次失败尝试留下的步骤里挑出可续接的前缀：只保留到最后一个以工具结果收尾的步。
   *
   * 多步循环里 provider 中途失败时，已完成的步都以工具结果收尾，整段可续接；结果校验
   * 不过（可见 <think>、纯数字回复）时最后一步是坏的最终文本，必须丢掉让模型重写末步，
   * 前面的工具步照旧保留。全部是纯文本步（无工具）时返回空，退回从头重跑。
   */
  private selectResumableSteps(carried: ResumableSteps | null): ResumableSteps {
    if (!carried) return { steps: [], attempts: [], modelId: '' };
    let end = carried.steps.length;
    while (end > 0 && !this.endsWithToolResult(carried.steps[end - 1])) end -= 1;
    return {
      steps: carried.steps.slice(0, end),
      attempts: carried.attempts.slice(0, end),
      modelId: carried.modelId,
    };
  }

  private endsWithToolResult(step: LoopStep): boolean {
    const messages = step.response?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return false;
    return messages[messages.length - 1]?.role === 'tool';
  }

  /**
   * 单次尝试的 generateText 参数：登记本次完成的步骤，并在有续接前缀时把上次尝试的
   * assistant/tool 消息接到对话末尾续跑。
   *
   * 续接时 prepareStep / stopWhen 看到的 `steps` 同样带上前缀（stepNumber 顺延），
   * 调用方基于 prior steps 的屏蔽（副作用工具成功后禁用、同名工具限次、总步数上限）
   * 才能跨尝试生效——否则重试轮会把已成功的 booking 再放开一次。
   */
  private buildAttemptParams(
    params: Omit<Parameters<typeof generateText>[0], 'model'>,
    resumed: ResumableSteps,
    modelId: string,
    completedSteps: LoopStep[],
  ): Omit<Parameters<typeof generateText>[0], 'model'> {
    const { onStepFinish, prepareStep, stopWhen, prompt, messages, ...rest } = params;
    const withStepCapture = {
      ...rest,
      ...(prompt !== undefined ? { prompt } : {}),
      ...(messages !== undefined ? { messages } : {}),
      // 非续接路径必须原样带回：缺 stopWhen 时 SDK 默认 stepCountIs(1)，调完首个工具即结束；
      // 缺 prepareStep 时 generator 的限次/互斥/副作用屏蔽全部失效。仅在调用方传了才设，避免 undefined 覆盖默认。
      ...(prepareStep !== undefined ? { prepareStep } : {}),
      ...(stopWhen !== undefined ? { stopWhen } : {}),
      onStepFinish: (step: LoopStep) => {
        completedSteps.push(step);
        return onStepFinish?.(step);
      },
    } as Omit<Parameters<typeof generateText>[0], 'model'>;
    if (resumed.steps.length === 0) return withStepCapture;

    const baseMessages = this.resolveBaseMessages(prompt, messages);
    if (!baseMessages) return withStepCapture;

    const resumedMessages = resumed.steps.flatMap((step) => step.response.messages);
    const prefix =
      resumed.modelId === modelId ? resumedMessages : this.stripReasoningParts(resumedMessages);
    const offset = resumed.steps.length;
    const stopConditions =
      stopWhen === undefined ? [] : Array.isArray(stopWhen) ? stopWhen : [stopWhen];

    return {
      ...withStepCapture,
      prompt: undefined,
      messages: [...baseMessages, ...prefix],
      ...(prepareStep
        ? {
            prepareStep: (options: Parameters<typeof prepareStep>[0]) =>
              prepareStep({
                ...options,
                steps: [...resumed.steps, ...options.steps],
                stepNumber: options.stepNumber + offset,
              }),
          }
        : {}),
      ...(stopConditions.length > 0
        ? {
            stopWhen: stopConditions.map(
              (condition) => (options: { steps: LoopStep[] }) =>
                condition({ ...options, steps: [...resumed.steps, ...options.steps] }),
            ),
          }
        : {}),
    } as Omit<Parameters<typeof generateText>[0], 'model'>;
  }

  private resolveBaseMessages(
    prompt: Parameters<typeof generateText>[0]['prompt'],
    messages: Parameters<typeof generateText>[0]['messages'],
  ): ModelMessage[] | null {
    if (Array.isArray(messages)) return messages;
    if (typeof prompt === 'string') return [{ role: 'user', content: prompt }];
    if (Array.isArray(prompt)) return prompt as ModelMessage[];
    return null;
  }

  /**
   * 跨模型续接移除原供应商的推理内容，保留成对的工具调用与结果。
   */
  private stripReasoningParts(messages: ModelMessage[]): ModelMessage[] {
    return messages.map((message) => {
      if (message.role !== 'assistant' || !Array.isArray(message.content)) return message;
      return {
        ...message,
        content: message.content.filter((part) => part.type !== 'reasoning'),
      } as ModelMessage;
    });
  }

  private buildStreamParams(
    options: Omit<LlmStreamOptions, 'onPreparedRequest' | 'thinking'>,
    providerOptions?: ProviderOptions,
  ): Omit<Parameters<typeof streamText>[0], 'model'> {
    const {
      role: _role,
      modelId: _modelId,
      fallbacks: _fallbacks,
      disableFallbacks: _disable,
      ...params
    } = options;
    return providerOptions ? { ...params, providerOptions } : params;
  }

  private async emitPreparedRequest(
    plan: ExecutionPlan,
    options:
      | Omit<LlmGenerateOptions, 'config' | 'onPreparedRequest' | 'thinking'>
      | Omit<LlmStreamOptions, 'onPreparedRequest' | 'thinking'>,
    thinking: LlmThinkingConfig | undefined,
    handler?: (request: Record<string, unknown>) => Promise<void> | void,
  ): Promise<void> {
    if (!handler) return;

    const request: Record<string, unknown> = {
      modelId: plan.primaryModelId,
    };

    if (plan.fallbackModelIds.length > 0) {
      request.fallbackModelIds = plan.fallbackModelIds;
    }

    // 注意：多步循环早已从 maxSteps 迁移到 stopWhen，这里必须按 tools 是否存在分支；
    // 旧的 `'maxSteps' in options` 判断恒为 false，导致追溯快照永远缺 toolNames。
    const instructionSnapshot =
      options.instructions !== undefined
        ? { instructions: options.instructions }
        : { system: options.system };
    const params =
      options.tools && Object.keys(options.tools).length > 0
        ? {
            ...instructionSnapshot,
            messages: options.messages,
            maxOutputTokens: options.maxOutputTokens,
            toolNames: Object.keys(options.tools),
            toolDefinitions: await snapshotToolDefinitions(options.tools, options),
          }
        : {
            ...instructionSnapshot,
            messages: options.messages,
            prompt: 'prompt' in options ? options.prompt : undefined,
            maxOutputTokens: options.maxOutputTokens,
          };

    Object.assign(request, params);

    const effectiveThinking = this.resolveRequestThinking(
      plan.primaryModelId,
      thinking,
      this.hasVisionInput(options.messages),
    );
    const providerOptions = this.buildProviderOptions(plan.primaryModelId, effectiveThinking);
    if (providerOptions) {
      request.providerOptions = providerOptions;
    }

    await Promise.resolve(handler(request));
  }

  private buildExhaustedError(
    plan: ExecutionPlan,
    attempts: LlmAttemptTrace[],
    lastRawError: unknown,
    replayBlockedBy: ToolReplayEvidence[] = [],
  ): AgentError {
    const lines = attempts
      .map((entry) => this.formatAttempt(entry))
      .filter((line): line is string => Boolean(line));
    const trail = lines.length > 0 ? lines.join('\n  ') : '无可用模型';
    const error = new Error(`所有模型均失败:\n  ${trail}`) as AgentError;
    const lastCategory = lastRawError ? this.reliable.classifyError(lastRawError) : 'retryable';
    const failed = attempts.filter((attempt) => attempt.status === 'error');
    error.isAgentError = true;
    error.agentMeta = {
      ...(this.getExistingAgentMeta(lastRawError) ?? {}),
      modelsAttempted: this.iterateCandidateModels(plan),
      totalAttempts: attempts.length,
      lastCategory,
      providerOutage:
        failed.length > 0 &&
        failed.every(
          ({ errorCategory }) =>
            errorCategory === 'provider_unavailable' || errorCategory === 'rate_limited',
        ),
      ...(replayBlockedBy.length > 0 ? { replayBlockedBy } : {}),
    };
    error.apiKey = this.getApiKey(lastRawError);
    return error;
  }

  private getExistingAgentMeta(error: unknown): AgentError['agentMeta'] | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    const meta = (error as AgentError).agentMeta;
    return meta ? { ...meta } : undefined;
  }

  private getApiKey(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    return typeof (error as AgentError).apiKey === 'string'
      ? (error as AgentError).apiKey
      : undefined;
  }
}
