import type { ToolExecutionObservations } from '@observability/context/tool-observation';
import { getToolCallLimit } from '@tools/tool-contracts';
/**
 * Agent 生成器：prepare → AI SDK 多步模型/工具循环 → 生成结果归一化。
 *
 * 本类只把 `runTurnEnd` 收尾闭包挂到结果上；它不在生成结束时立即写记忆。
 * Runner/渠道会在 replay 和投递结局确定后，通过 `TurnFinalizer` 只触发一次。
 */

import { RUNTIME_RETRY_LIMITS } from '@infra/config/constants/runtime-retry.constants';
import { hasReplayEvidence, attachReplayEvidence } from '@infra/utils/action-receipt.util';
import { toErrorMessage } from '@infra/utils/error.util';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { stepCountIs, type generateText } from 'ai';
import { LlmExecutorService } from '@/llm/llm-executor.service';
import { ModelRole, ReplyModelRoute } from '@/llm/llm.types';
import { MemoryService } from '@memory/memory.service';
import { containsSimulatedToolExchange } from './simulated-tool-exchange';
import { isCollectionAuthorized, verdictOf } from '@resolution/collection';
import { hasDeliveredCurrentRecapSnapshot } from '@resolution/notary/recap-confirmation';
import { isAffirmativeAnswer, normalizeShortAnswer } from '@resolution/signal/dialogue';
import { CollectionFormService } from '@tools/collection/collection-form.service';
import { projectDeliveryOrder } from './preparation/conversation-normalizer';
import { PreparationService, type WorkingMemory } from './preparation/preparation.service';
import type { AgentError } from '@shared-types/agent-error.types';
import type { TurnLedger } from '@shared-types/turn.types';
import {
  buildSideEffectBlockNotice,
  buildPrecheckProgressNotice,
  buildJobQueryNotice,
  buildToolCallLimitNotice,
  collectCalledToolNames,
  collectToolReplayEvidence,
  summarizeToolResult,
  findReplayBlockedSideEffectTools,
  replayBlockingStatus,
  replayBlockingComponents,
  SIDE_EFFECT_TOOLS,
  findToolsExceedingLimit,
  buildSkipReplyRejectedNotice,
  findRejectedSkipReplyErrorType,
  isShortCircuitedToolCall,
  isShortCircuitedToolResult,
} from './tool-call-analysis';

/**
 * 跳过本轮回复的沉默工具名。
 *
 * 约束：
 * - 仅允许无其他工具调用或只保存了本批确认表情（prepareStep 互斥）
 * - 一旦被调用，stopWhen 立即结束本轮 loop，不再进入下一步
 */
const SKIP_REPLY_TOOL_NAME = 'skip_reply';

/**
 * 模型把工具往返演在文本里之后的纠正指令（追加在 system prompt 末尾，只用于重生成那一次）。
 *
 * 只说明协议事实与后果，不教具体该调哪个工具——该调什么由本轮上下文自行决定。
 */
const TEXTUAL_TOOL_CALL_RETRY_NOTICE =
  '⚠️ 系统拦截：上一次生成在思考或正文里模拟了工具的调用或返回结果，没有任何工具真正执行。' +
  '工具只能通过 tool call 通道发起，写在正文或思考里的调用、回执一律不算数，对应的动作没有发生、' +
  '数据没有查到。请重新作答：需要执行动作或查询就真正发起 tool call，不需要就直接写候选人可见回复。' +
  '严禁在工具未执行的情况下宣称报名/预约/取消/拉群已完成或报出岗位薪资/距离/班次。';

/**
 * 零工具空响应的带工具重试指令。生产实测（0909～0916）空文本恢复 198 次里 195 次是
 * "第一步就 0 输出 token、没调任何工具"，不是恢复模式设想的"工具跑完没写终文本"。
 */
const EMPTY_RESPONSE_RETRY_NOTICE =
  '⚠️ 系统提示：上一次生成没有产出任何内容，也没有调用任何工具。请重新作答：' +
  '需要查岗位/报名/拉群等动作就真正发起 tool call，不需要就直接写一条候选人可见的中文回复。' +
  '严禁在工具未执行的情况下报出岗位薪资/距离/班次或宣称动作已完成。';

/**
 * 空响应恢复闸的"确认词"口径：候选人整句就是一个肯定表态。
 *
 * 复用 `@resolution/signal/dialogue` 的肯定短答词表（全库唯一居所，不另立副本），只在它之外
 * 剥掉口语尾缀（"没问题的 / 好的呀 / 行啦"）并补几个在 recap 确认语境下无歧义的短答。
 * 本函数只服务恢复闸：命中后的结果是转人工而不是入账任何事实，误判代价是一次人工接手，
 * 因此允许比字段作证的词表略宽；不得被拿去给收资字段作证。
 */
const RECOVERY_CONFIRMATION_PARTICLES_RE = /(?:的|啦|呀|哈|了|呢|吧|哦|噢|嘞|呗|咯|哒)+$/u;
const RECOVERY_CONFIRMATION_EXTRA_RE = /^(?:可以|行|好|好嘞|好哒|ok|okay|嗯好|好好|没问题)$/iu;

export function isRecoveryConfirmationReply(text: string): boolean {
  const normalized = normalizeShortAnswer(text).replace(RECOVERY_CONFIRMATION_PARTICLES_RE, '');
  if (!normalized) return false;
  return isAffirmativeAnswer(normalized) || RECOVERY_CONFIRMATION_EXTRA_RE.test(normalized);
}

/** precheck 停在这两个节点时，候选人的下一句确认就该触发 booking 或转人工，不存在"补一句话"的出口。 */
const PENDING_SUBMISSION_PRECHECK_ACTIONS: ReadonlySet<string> = new Set([
  'confirm_collection',
  'ready_to_book',
]);

/**
 * stopWhen 条件：当任意工具的 toolResult 标记 `shortCircuited: true` 时结束本轮 loop。
 *
 * ⚠️ AI SDK 的 toolResult 取值用 `.output` 而非 `.result`（与 buildRunResult 中的取法一致）。
 */
const shortCircuitByAnyToolResult = ({
  steps,
}: {
  steps: Array<{ toolResults?: Array<{ output?: unknown }> }>;
}): boolean => {
  const lastStep = steps[steps.length - 1];
  return (lastStep?.toolResults ?? []).some((r) => isShortCircuitedToolResult(r.output));
};

function uniqueCallsById<T extends { toolCallId: string }>(
  entries: readonly T[],
): Map<string, T | null> {
  const unique = new Map<string, T | null>();
  for (const entry of entries) {
    if (entry.toolCallId) unique.set(entry.toolCallId, unique.has(entry.toolCallId) ? null : entry);
  }
  return unique;
}

/** prepareStep 函数类型（沿用 ai SDK，本地不必锁死 TOOLS 泛型）。 */
type PrepareStepFn = NonNullable<Parameters<typeof generateText>[0]['prepareStep']>;
import type {
  EmptyTextRecoveryDisposition,
  GeneratorThinkingConfig,
  GeneratorInvokeParams,
  GeneratorRunResult,
  AgentStepDetail,
  GeneratorStreamResult,
  AgentToolCall,
} from './generator.types';

type TurnEndLifecycleContext = Pick<
  Parameters<MemoryService['onTurnEnd']>[0],
  | 'corpId'
  | 'userId'
  | 'sessionId'
  | 'messageId'
  | 'logicalTurnId'
  | 'botUserId'
  | 'botImId'
  | 'normalizedMessages'
  | 'contactName'
> & { ledger: TurnLedger };
export type {
  GeneratorInputMessage,
  GeneratorInvokeParams,
  GeneratorRunResult,
  AgentStepDetail,
  GeneratorStreamResult,
  AgentToolCall,
  AgentToolCallStatus,
} from './generator.types';

@Injectable()
export class GeneratorAgent {
  private readonly logger = new Logger(GeneratorAgent.name);

  /** thinking token 预算，>0 时启用 extended thinking */
  private readonly thinkingBudgetTokens: number;
  /** 输出 token 上限 */
  private readonly maxOutputTokens: number;

  constructor(
    private readonly configService: ConfigService,
    private readonly preparation: PreparationService,
    private readonly memoryService: MemoryService,
    private readonly llm: LlmExecutorService,
    /** 空响应恢复闸只读窥视收资表单；缺省（debug/测试装配）时闸只看本轮 precheck 回执。 */
    @Optional() private readonly collectionForms?: CollectionFormService,
  ) {
    this.thinkingBudgetTokens = parseInt(
      this.configService.get('AGENT_THINKING_BUDGET_TOKENS', '0'),
      10,
    );
    this.maxOutputTokens = parseInt(this.configService.get('AGENT_MAX_OUTPUT_TOKENS', '4096'), 10);
    if (this.thinkingBudgetTokens > 0) {
      this.logger.log(`Extended thinking 已启用, budgetTokens=${this.thinkingBudgetTokens}`);
    }
    this.logger.log(`maxOutputTokens=${this.maxOutputTokens}`);
  }

  /** 非流式执行入口。 */
  async invoke(params: GeneratorInvokeParams): Promise<GeneratorRunResult> {
    params = { ...params, replyModelRoute: params.replyModelRoute ?? new ReplyModelRoute() };
    const enableVision = await this.llm.supportsVisionInput({
      role: ModelRole.Chat,
      modelId: params.modelId,
      replyModelRoute: params.replyModelRoute,
      disableFallbacks: params.disableFallbacks,
    });
    const ctx = await this.preparation.prepare(params, 'invoke', { enableVision });

    if (ctx.normalizedMessages.length === 0) {
      throw this.createEmptyMessagesError(ctx);
    }

    try {
      let result = await this.runGeneration(params, ctx);

      result = await this.retryTextualToolCall(result, ctx, params);
      result = await this.recoverEmptyTextResult(result, ctx, params);

      result.confirmationClosureEligible = ctx.confirmationClosureEligible === true;
      this.attachTurnEnd(result, ctx, params.messageId, result.text);

      return result;
    } catch (err) {
      const agentError = this.enrichAgentError(err, ctx);
      this.logger.error('Agent 执行失败', agentError);
      throw agentError;
    }
  }

  /** 流式执行入口。 */
  async stream(
    params: GeneratorInvokeParams & {
      onFinish?: (result: GeneratorRunResult) => Promise<void> | void;
    },
  ): Promise<GeneratorStreamResult> {
    params = { ...params, replyModelRoute: params.replyModelRoute ?? new ReplyModelRoute() };
    const enableVision = await this.llm.supportsVisionInput({
      role: ModelRole.Chat,
      modelId: params.modelId,
      replyModelRoute: params.replyModelRoute,
      disableFallbacks: params.disableFallbacks,
    });
    const ctx = await this.preparation.prepare(params, 'stream', { enableVision });

    if (ctx.normalizedMessages.length === 0) {
      throw this.createEmptyMessagesError(ctx);
    }

    try {
      let agentRequest: Record<string, unknown> | undefined;
      const stepStartMs = Date.now();
      const stepEndWallclocks: number[] = [];
      const streamResult = await this.llm.stream({
        ...this.buildLlmExecutionOptions(params, ctx),
        onStepFinish: () => {
          stepEndWallclocks.push(Date.now());
        },
        onPreparedRequest: async (request) => {
          agentRequest = request;
          if (params.onPreparedRequest) {
            await Promise.resolve(params.onPreparedRequest(request));
          }
        },
        onFinish: ({ usage, steps, text }) => {
          this.logger.log('流式完成, 步数: ' + steps.length + ', Tokens: ' + usage.totalTokens);
          const result = this.buildRunResult({
            text,
            reasoningText: undefined,
            steps,
            usage: {
              inputTokens: usage.inputTokens ?? 0,
              outputTokens: usage.outputTokens ?? 0,
              totalTokens: usage.totalTokens,
              cachedInputTokens: usage.inputTokenDetails?.cacheReadTokens,
            },
            agentRequest,
            memorySnapshot: ctx.memorySnapshot,
            turnLedger: ctx.ledger,
            stepStartMs,
            stepEndWallclocks,
            toolObservations: ctx.toolObservations,
          });
          result.confirmationClosureEligible = ctx.confirmationClosureEligible === true;
          this.attachTurnEnd(result, ctx, params.messageId, result.text);
          // stream 没有渠道层 TurnFinalizer；挂上闭包后立即触发，保持 SSE 交互链的收尾
          // 行为（runTurnEnd 幂等，调用方再触发一次是空操作）。
          void result
            .runTurnEnd?.()
            .catch((err) => this.logger.warn('流式回合记忆生命周期执行失败', err));
          if (params.onFinish) {
            Promise.resolve(params.onFinish(result)).catch((err) =>
              this.logger.warn('流式完成回调执行失败', err),
            );
          }
        },
      });

      return { streamResult, entryStage: ctx.entryStage, agentRequest };
    } catch (err) {
      const agentError = this.enrichAgentError(err, ctx);
      this.logger.error('Agent 流式执行失败', agentError);
      throw agentError;
    }
  }

  private resolveThinkingConfig(requestThinking?: GeneratorThinkingConfig) {
    if (requestThinking) return requestThinking;
    if (this.thinkingBudgetTokens <= 0) return undefined;
    return {
      type: 'enabled' as const,
      budgetTokens: this.thinkingBudgetTokens,
    };
  }

  private buildLlmExecutionOptions(params: GeneratorInvokeParams, ctx: WorkingMemory) {
    return {
      role: ModelRole.Chat,
      modelId: params.modelId,
      replyModelRoute: params.replyModelRoute,
      disableFallbacks: params.disableFallbacks,
      thinking: this.resolveThinkingConfig(params.thinking),
      instructions: ctx.finalPrompt,
      ...projectDeliveryOrder(ctx.normalizedMessages, ctx.deliveredReplyCount),
      tools: ctx.tools,
      toolReplayPolicy: {
        toolNames: [...SIDE_EFFECT_TOOLS],
        classify: replayBlockingStatus,
        classifyAll: replayBlockingComponents,
      },
      maxOutputTokens: this.maxOutputTokens,
      stopWhen: [
        stepCountIs(ctx.maxSteps),
        // skip_reply 被接受时返回 shortCircuited=true，与其他短路工具走同一判据；
        // 被拒绝的 skip_reply（真人并未在沟通）不短路，模型必须继续正常回复。
        shortCircuitByAnyToolResult, // 任意工具 shortCircuited=true 即短路
      ],
      prepareStep: this.buildPrepareStep(ctx),
    };
  }

  /**
   * 构造 prepareStep 钩子：动态屏蔽工具以收敛本轮行为。
   *
   * 三类屏蔽规则：
   * 1. **同名工具调用超限**：单轮同一工具 ≥ MAX_SAME_TOOL_CALLS_PER_TURN 次时屏蔽
   *    （典型如 duliday_job_list 用不稳定字段反复扩面）。
   * 2. **skip_reply 互斥**：有其他工具调用即屏蔽，仅豁免已完成的纯表情描述保存。
   * 3. **外部动作屏蔽**：已成功、在途/未知、未获授权的动作禁止重复调用；
   *    明确无副作用的失败仍保留原有调用上限内的参数自纠机会。
   *
   * 屏蔽方式 = activeTools 白名单移除 + instructions 末尾拼拦截说明。备选方案 stopWhen
   * 会直接结束整轮，可能导致没有最终回复输出；prepareStep 让模型仍能用其他工具或
   * 文本完成本轮。
   */
  private buildPrepareStep(ctx: WorkingMemory): PrepareStepFn | undefined {
    const baseTools = Object.keys(ctx.tools ?? {});
    if (baseTools.length === 0) return undefined;
    const baseInstructions = ctx.finalPrompt;
    const sessionId = ctx.sessionId;
    const logger = this.logger;

    return ({ steps }) => {
      const overused = findToolsExceedingLimit(steps, undefined, ctx.toolCallCounts);

      // 本轮已调用过业务工具（非 skip_reply 自身）→ 屏蔽 skip_reply
      const called = collectCalledToolNames(steps);
      const hasBusinessAction = [...called].some(
        (name) =>
          name !== SKIP_REPLY_TOOL_NAME &&
          !(name === 'save_image_description' && ctx.confirmationClosureEligible === true),
      );
      // skip_reply 已被 runtime 拒绝（真人并未在沟通 / 首句 / 非短确认词）→ 同样屏蔽，
      // 防止换 scene 再申请沉默；拦截说明按工具错误码分支
      const skipReplyRejectedErrorType = findRejectedSkipReplyErrorType(steps);
      const skipReplyRejected = skipReplyRejectedErrorType !== null;
      const skipReplyBlocked =
        (hasBusinessAction || skipReplyRejected) && baseTools.includes(SKIP_REPLY_TOOL_NAME)
          ? [SKIP_REPLY_TOOL_NAME]
          : [];

      // 成功/在途/未知/阻断动作 → 屏蔽，避免同轮盲重做
      const sideEffectBlocked = findReplayBlockedSideEffectTools(steps).filter((name) =>
        baseTools.includes(name),
      );
      const blocked = Array.from(new Set([...overused, ...skipReplyBlocked, ...sideEffectBlocked]));
      const precheckNotice = buildPrecheckProgressNotice(steps);
      const jobQueryNotice = buildJobQueryNotice(steps);
      if (blocked.length === 0 && !precheckNotice && !jobQueryNotice) return {};

      const activeTools = baseTools.filter((name) => !blocked.includes(name));
      const noticeParts: string[] = [];
      for (const name of overused.filter((toolName) => !sideEffectBlocked.includes(toolName))) {
        noticeParts.push(buildToolCallLimitNotice([name], getToolCallLimit(name)));
      }
      if (skipReplyBlocked.length > 0) {
        noticeParts.push(
          skipReplyRejectedErrorType !== null
            ? buildSkipReplyRejectedNotice(skipReplyRejectedErrorType)
            : `⚠️ 系统拦截：本轮已发生业务工具调用，不可再调用 \`${SKIP_REPLY_TOOL_NAME}\`。沉默仅适用于本轮完全无业务动作且候选人仅发确认词或确认表情的场景。`,
        );
      }
      const sideEffectNotice = buildSideEffectBlockNotice(sideEffectBlocked, steps);
      if (sideEffectNotice) noticeParts.push(sideEffectNotice);
      if (jobQueryNotice) noticeParts.push(jobQueryNotice);
      if (precheckNotice) noticeParts.push(precheckNotice);
      const instructions =
        noticeParts.length > 0
          ? `${baseInstructions}\n\n${noticeParts.join('\n')}`
          : baseInstructions;

      if (blocked.length > 0) {
        logger.warn(
          `工具调用硬截断: blocked=${blocked.join(',')} stepCount=${steps.length} sessionId=${sessionId}`,
        );
      }

      return {
        activeTools,
        instructions,
      };
    };
  }

  /**
   * 统一触发回合结束收尾。
   *
   * 记忆收尾不阻塞主响应；失败只记日志，避免把模型成功回复拖慢或放大成整轮失败。
   */
  private async runTurnEndLifecycle(
    ctx: TurnEndLifecycleContext,
    assistantText?: string,
  ): Promise<void> {
    const ledger = ctx.ledger.drain();
    await this.memoryService.onTurnEnd(
      {
        corpId: ctx.corpId,
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        messageId: ctx.messageId,
        logicalTurnId: ctx.logicalTurnId,
        botUserId: ctx.botUserId,
        botImId: ctx.botImId,
        normalizedMessages: ctx.normalizedMessages,
        candidatePool: ledger.jobs.fetchedJobs.length > 0 ? [...ledger.jobs.fetchedJobs] : null,
        contactName: ctx.contactName,
        imageBrandResolutions: ledger.visual.brandResolutions.flatMap((entry) => entry.resolutions),
        lastJobListQuery: ledger.jobs.lastQuery ?? null,
        cityAttestation: ledger.geo.cityAttestation ?? null,
        invalidatedJobIds: [...ledger.jobs.invalidatedJobIds],
        attestedFocusJob: ledger.jobs.attestedFocusJob,
        turnHints: ledger.facts.turnHints,
        laborFormIntent: ledger.facts.laborFormIntent,
      },
      assistantText,
    );
  }

  /**
   * 把 turn-end 触发器挂到结果上，交给调用方在本轮结局定局时触发。
   *
   * 延迟触发是唯一语义：
   * 首次生成结果可能被后续合并消息丢弃（replay），也可能被出站守卫拦下或投递失败；
   * 生成结束就 fire-and-forget 会把「本应丢弃 / 用户根本没看到」的回复写进 session 记忆，
   * 污染下一轮 recall 与复聊判定。
   *
   * ⚠️ 代价：没有兜底了。新调用方忘记触发 runTurnEnd = 本轮记忆写入静默丢失。
   * 契约写在 GeneratorRunResult.runTurnEnd 的注释里。
   */
  private attachTurnEnd(
    result: GeneratorRunResult,
    ctx: Omit<TurnEndLifecycleContext, 'messageId'>,
    messageId: string | undefined,
    assistantText: string,
  ): void {
    const lifecycleCtx = { ...ctx, messageId };
    let consumed = false;
    result.runTurnEnd = async (opts?: {
      includeAssistantText?: boolean;
      assistantTextOverride?: string;
    }) => {
      if (consumed) return;
      consumed = true;
      // includeAssistantText=false：回复未真实送达（守卫拦截/沉默/投递失败），
      // 只跑用户侧收尾（事实提取等），不把未送达文本投影成助手轮次。
      const includeAssistantText = opts?.includeAssistantText !== false;
      const projectedAssistantText =
        opts && 'assistantTextOverride' in opts ? opts.assistantTextOverride : assistantText;
      await this.runTurnEndLifecycle(
        lifecycleCtx,
        includeAssistantText ? projectedAssistantText : undefined,
      );
    };
  }

  private buildRunResult(params: {
    text: string;
    reasoningText?: string;
    responseMessages?: Array<Record<string, unknown>>;
    steps: Array<{
      text?: string;
      reasoningText?: string;
      finishReason?: string;
      usage?: {
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
        inputTokenDetails?: { cacheReadTokens?: number };
      };
      response?: { timestamp?: Date | string | number };
      toolCalls?: Array<{ toolCallId: string; toolName: string; input?: unknown }>;
      toolResults?: Array<{ toolCallId: string; output?: unknown }>;
    }>;
    usage: GeneratorRunResult['usage'];
    agentRequest?: Record<string, unknown>;
    memorySnapshot?: GeneratorRunResult['memorySnapshot'];
    turnLedger?: TurnLedger;
    /**
     * 本轮 generate/stream 开始的 wallclock 时间（`Date.now()`）。
     * 作为第 0 步的"上一步结束时间"锚点。
     */
    stepStartMs?: number;
    /**
     * 每个 step 结束的 wallclock 时间（通过 Vercel AI SDK `onStepFinish` 记录）。
     * 提供毫秒级精度；若不提供，回退到 `step.response.timestamp`（可能是秒级精度，
     * 导致 durationMs 出现 1000ms 整数倍的假象）。
     */
    stepEndWallclocks?: number[];
    /** 按 SDK 调用 ID 读取工具实测值，步骤墙钟单独保留在步骤上。 */
    toolObservations?: ToolExecutionObservations;
    /**
     * 与 steps 等长：每步由 llm-executor 第几次尝试产出。executor 重试续接了前次已完成
     * 工具步时不全相同，此时 agent_steps/tool_calls 逐条标注 attempt，让流水能看出
     * 哪些工具调用在首次尝试里已真实执行、重试轮没有重放。
     */
    stepAttempts?: number[];
  }): GeneratorRunResult {
    const agentSteps: AgentStepDetail[] = [];
    const toolCalls: AgentToolCall[] = [];
    const attemptOf = (stepIndex: number): number | undefined => {
      const attempts = params.stepAttempts;
      if (!attempts || attempts.length === 0) return undefined;
      if (!attempts.some((value) => value !== attempts[0])) return undefined;
      return attempts[stepIndex];
    };

    let prevStepEndMs: number | undefined = params.stepStartMs;
    params.steps.forEach((step, stepIndex) => {
      const attempt = attemptOf(stepIndex);
      const wallclockEnd = params.stepEndWallclocks?.[stepIndex];
      const stepEndMs = wallclockEnd ?? this.extractTimestampMs(step.response?.timestamp);
      const stepDurationMs =
        prevStepEndMs !== undefined && stepEndMs !== undefined
          ? Math.max(stepEndMs - prevStepEndMs, 0)
          : undefined;

      const stepToolCalls: AgentToolCall[] = [];
      if (step.toolCalls) {
        const callsById = uniqueCallsById(step.toolCalls);
        const resultsById = uniqueCallsById(step.toolResults ?? []);
        for (const tc of step.toolCalls) {
          const uniqueInStep = callsById.get(tc.toolCallId) === tc;
          const result = uniqueInStep ? resultsById.get(tc.toolCallId)?.output : undefined;
          const captured = params.toolObservations?.get(tc.toolCallId);
          const measured =
            uniqueInStep && captured?.toolName === tc.toolName ? captured : undefined;
          const summary = measured ?? summarizeToolResult(tc.toolName, result);
          const call: AgentToolCall = {
            ...(tc.toolCallId && captured !== null && uniqueInStep
              ? { toolCallId: tc.toolCallId }
              : {}),
            toolName: tc.toolName,
            args: (tc.input ?? {}) as Record<string, unknown>,
            result,
            resultCount: summary.resultCount,
            status: summary.status,
            durationMs: measured?.durationMs,
            ...(measured?.decisions?.length ? { decisions: measured.decisions } : {}),
            ...(attempt !== undefined ? { attempt } : {}),
          };
          stepToolCalls.push(call);
          toolCalls.push(call);
        }
      }

      agentSteps.push({
        stepIndex,
        ...(attempt !== undefined ? { attempt } : {}),
        text: step.text || undefined,
        reasoning: step.reasoningText || undefined,
        toolCalls: stepToolCalls,
        usage:
          step.usage && step.usage.totalTokens !== undefined
            ? {
                inputTokens: step.usage.inputTokens ?? 0,
                outputTokens: step.usage.outputTokens ?? 0,
                totalTokens: step.usage.totalTokens,
                cachedInputTokens: step.usage.inputTokenDetails?.cacheReadTokens,
              }
            : undefined,
        durationMs: stepDurationMs,
        finishReason: step.finishReason,
      });

      if (stepEndMs !== undefined) prevStepEndMs = stepEndMs;
    });

    return {
      text: params.text,
      reasoning: params.reasoningText || undefined,
      responseMessages: params.responseMessages,
      steps: params.steps.length,
      agentSteps,
      toolCalls,
      usage: params.usage,
      agentRequest: params.agentRequest,
      memorySnapshot: params.memorySnapshot,
      turnLedger: params.turnLedger,
    };
  }

  /**
   * 一次完整的 agent 生成：步末墙钟锚点 + agentRequest 捕获 + 归一成 GeneratorRunResult。
   *
   * @param options.extraInstructions 追加到 system prompt 末尾的临时指令（重试纠正用）。
   * @param options.emitPreparedRequest 是否把本次 prompt 透给调用方；重试传 false，
   *        让流水里留存的始终是本回合首版 prompt，与 agent_steps 的起点对齐。
   * @param options.purpose llm_execution 事件的用途标签；缺省 generation（首步生成）。
   */
  private async runGeneration(
    params: GeneratorInvokeParams,
    ctx: WorkingMemory,
    options?: { extraInstructions?: string; emitPreparedRequest?: boolean; purpose?: string },
  ): Promise<GeneratorRunResult> {
    let agentRequest: Record<string, unknown> | undefined;
    let stepStartMs = Date.now();
    const stepEndWallclocks: number[] = [];
    const executionOptions = this.buildLlmExecutionOptions(params, ctx);
    const r = await this.llm.generate({
      ...executionOptions,
      purpose: options?.purpose ?? 'generation',
      instructions: options?.extraInstructions
        ? `${executionOptions.instructions}\n\n${options.extraInstructions}`
        : executionOptions.instructions,
      onStepFinish: () => {
        stepEndWallclocks.push(Date.now());
      },
      // 失败尝试（结果校验不过/多步中途断）同样触发 onStepFinish。executor 重试时把上次
      // 已完成的工具步续接进来（不重放副作用），这些步的墙钟原样保留、其后的孤儿墙钟
      // 截掉；没有可续接步骤（从头重跑）时重置锚点，agent_steps 只计成功尝试，
      // 失败尝试耗时由 llm_execution 事件承接。
      onAttemptStart: ({ resumedStepCount }) => {
        if (resumedStepCount === 0) stepStartMs = Date.now();
        stepEndWallclocks.length = resumedStepCount;
      },
      onPreparedRequest: async (request) => {
        agentRequest = request;
        if (params.onPreparedRequest && options?.emitPreparedRequest !== false) {
          await Promise.resolve(params.onPreparedRequest(request));
        }
      },
    });

    try {
      if (r.reasoningText) {
        this.logger.debug(`Thinking: ${r.reasoningText.substring(0, 200)}...`);
      }
      this.logger.log(
        `Loop 完成: steps=${r.steps.length}, tokens=${r.usage.totalTokens}, cached=${r.usage.inputTokenDetails?.cacheReadTokens ?? 'n/a'}`,
      );

      return this.buildRunResult({
        text: r.text,
        reasoningText: r.reasoningText,
        responseMessages: r.response?.messages as Array<Record<string, unknown>> | undefined,
        steps: r.steps,
        usage: {
          inputTokens: r.usage.inputTokens ?? 0,
          outputTokens: r.usage.outputTokens ?? 0,
          totalTokens: r.usage.totalTokens,
          cachedInputTokens: r.usage.inputTokenDetails?.cacheReadTokens,
        },
        agentRequest,
        memorySnapshot: ctx.memorySnapshot,
        turnLedger: ctx.ledger,
        stepStartMs,
        stepEndWallclocks,
        toolObservations: ctx.toolObservations,
        stepAttempts: r.stepAttempts,
      });
    } catch (error) {
      throw attachReplayEvidence(
        error,
        collectToolReplayEvidence(
          r.steps.flatMap((step) =>
            step.toolResults.map((item) => ({
              toolName: item.toolName,
              toolCallId: item.toolCallId,
              result: item.output,
            })),
          ),
        ),
      );
    }
  }

  /**
   * 模型在文本里模拟工具往返后的一次带工具重生成（hard cap 1）。
   *
   * 模型偶发不走 tool-call 通道，把整段工具往返演在 reasoning 里——JSON/XML 调用、
   * `[API 调用…][API 返回…]`、乃至一整份 `{"jobList":[…]}` 假回执——正文只留一句想当然的
   * 回执或一串编造的岗位，结果是零工具调用 + 凭空的成功宣称/岗位事实。判据
   * containsSimulatedToolExchange 同时认调用与回执形态。
   *
   * 前置条件是**本轮零工具调用**：此时不存在任何已提交的副作用，带工具重跑不会重复
   * 预约/拉群。出站守卫治不了这一形态——它的入参里没有 reasoning，且 repair 只能改文本、
   * 变不出没发生过的工单，所以修复点必须落在定稿之前（守卫 replan 档只兜岗位事实这一种症状）。
   *
   * 重试产物一律取代首版（更新的一次尝试），首版 steps 前置保留，让泄漏在流水里可见。
   */
  private async retryTextualToolCall(
    result: GeneratorRunResult,
    ctx: WorkingMemory,
    params: GeneratorInvokeParams,
  ): Promise<GeneratorRunResult> {
    if (RUNTIME_RETRY_LIMITS.textualToolRetries < 1 || result.toolCalls.length > 0) return result;

    const leaked = [result.text, result.reasoning, ...result.agentSteps.map((s) => s.reasoning)]
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
      .some((value) => containsSimulatedToolExchange(value));
    if (!leaked) return result;

    this.logger.warn(
      `模型在文本里模拟了工具往返且本轮零工具调用，带工具重生成一次: sessionId=${ctx.sessionId}`,
    );

    try {
      const retry = await this.runGeneration(params, ctx, {
        extraInstructions: TEXTUAL_TOOL_CALL_RETRY_NOTICE,
        emitPreparedRequest: false,
        purpose: 'textual_tool_retry',
      });

      if (retry.toolCalls.length === 0 && containsSimulatedToolExchange(retry.reasoning ?? '')) {
        this.logger.warn(
          `重生成后工具调用仍为文本形态: sessionId=${ctx.sessionId}——回复交出站守卫与哨兵接手`,
        );
      } else {
        this.logger.log(
          `工具调用文本化已纠正: sessionId=${ctx.sessionId}, toolCalls=${retry.toolCalls.length}`,
        );
      }

      return this.mergeRegeneration(result, retry);
    } catch (error) {
      if (hasReplayEvidence(error)) throw error;
      this.logger.warn(
        `工具调用文本化重生成失败: sessionId=${ctx.sessionId}; ${toErrorMessage(error)}`,
      );
      return result;
    }
  }

  /**
   * 带工具重生成产物取代首版：首版 steps 前置保留（泄漏/空响应在流水里可见）、
   * stepIndex 顺延、usage 两次相加；prompt 快照仍取首版（重试只在末尾多一段指令）。
   */
  private mergeRegeneration(
    first: GeneratorRunResult,
    retry: GeneratorRunResult,
  ): GeneratorRunResult {
    return {
      ...retry,
      agentRequest: first.agentRequest ?? retry.agentRequest,
      steps: first.steps + retry.steps,
      agentSteps: [
        ...first.agentSteps,
        ...retry.agentSteps.map((step, index) => ({
          ...step,
          stepIndex: first.agentSteps.length + index,
        })),
      ],
      usage: {
        inputTokens: first.usage.inputTokens + retry.usage.inputTokens,
        outputTokens: first.usage.outputTokens + retry.usage.outputTokens,
        totalTokens: first.usage.totalTokens + retry.usage.totalTokens,
        cachedInputTokens:
          (first.usage.cachedInputTokens ?? 0) + (retry.usage.cachedInputTokens ?? 0),
      },
    };
  }

  /**
   * 零工具空响应的带工具重试（hard cap 1）：模型第一步既没写文本也没调工具时，
   * 无工具恢复只能逼它凭空补话——要么编岗位事实（0910 M Stand 编造首版），要么留一句
   * "我帮你查下"的空头承诺（同 trace 的 replan 产物）。零工具 = 无既成副作用，带工具重跑安全。
   */
  private async retryEmptyZeroToolResult(
    result: GeneratorRunResult,
    ctx: WorkingMemory,
    params: GeneratorInvokeParams,
  ): Promise<GeneratorRunResult> {
    if (RUNTIME_RETRY_LIMITS.emptyZeroToolRetries < 1) return result;
    this.logger.warn(`Agent 首步空响应且零工具调用，带工具重生成一次: sessionId=${ctx.sessionId}`);
    try {
      const retry = await this.runGeneration(params, ctx, {
        extraInstructions: EMPTY_RESPONSE_RETRY_NOTICE,
        emitPreparedRequest: false,
        purpose: 'empty_text_retry',
      });
      return this.mergeRegeneration(result, retry);
    } catch (error) {
      if (hasReplayEvidence(error)) throw error;
      this.logger.warn(
        `零工具空响应重生成失败: sessionId=${ctx.sessionId}; ${toErrorMessage(error)}`,
      );
      return result;
    }
  }

  /**
   * 工具链偶发会以“有 reasoning / 有 tool results，但最终 text 为空”结束。
   *
   * 这类结果直接抛给上层会导致用户只收到兜底话术；这里做一次无工具文本恢复：
   * - 不再开放工具，避免重复预约/拉群等副作用
   * - 把已执行工具结果压缩成 transcript，让模型只补一条候选人可见回复
   * - 恢复失败时保留原空结果，让上层按既有异常链路处理
   */
  private async recoverEmptyTextResult(
    initial: GeneratorRunResult,
    ctx: WorkingMemory,
    params: GeneratorInvokeParams,
  ): Promise<GeneratorRunResult> {
    if (initial.text.trim().length > 0) return initial;
    if (this.didShortCircuit(initial)) return initial;

    // 零工具空响应先带工具重试一次；补出文本或工具短路即定稿，仍空才落到无工具恢复。
    const result =
      initial.toolCalls.length === 0
        ? await this.retryEmptyZeroToolResult(initial, ctx, params)
        : initial;
    if (result.text.trim().length > 0) return result;
    if (this.didShortCircuit(result)) return result;

    // 待提交节点的确定性闸：候选人刚确认报名资料/时间、模型两次零产出，无工具恢复补出来的只能是
    // "这就帮你提交 / 约的是周三下午两点"这类空头承诺——候选人据此真去了门店
    // （trace batch_6accb41bce406a6aee72e009_1791805375446）。这里不补文本，交 Runner 转人工。
    const pendingSubmission = await this.detectPendingSubmissionConfirmation(result, ctx);
    if (pendingSubmission) {
      this.logger.warn(
        `空文本恢复遇待提交确认节点，不补文本改转人工: sessionId=${ctx.sessionId}, ` +
          `precheckNextAction=${pendingSubmission.precheckNextAction}, jobId=${pendingSubmission.jobId ?? '-'}`,
      );
      return { ...result, recoveryDisposition: pendingSubmission };
    }

    this.logger.warn(
      `Agent 返回空文本，尝试无工具恢复: sessionId=${ctx.sessionId}, steps=${result.steps}`,
    );

    try {
      const recoveryUsage: GeneratorRunResult['usage'] = {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
      };
      const recovery = await this.llm.generate({
        role: ModelRole.Chat,
        modelId: params.modelId,
        replyModelRoute: params.replyModelRoute,
        disableFallbacks: params.disableFallbacks,
        thinking: { type: 'disabled', budgetTokens: 0 },
        instructions: `${ctx.finalPrompt}\n\n[空响应恢复模式]\n只输出一条候选人可见的中文回复。不要提系统、工具、模型、thinking、恢复或异常。不要调用工具。`,
        prompt: this.buildEmptyTextRecoveryPrompt(result, ctx),
        maxOutputTokens: Math.min(this.maxOutputTokens, 800),
        purpose: 'empty_text_recovery',
      });

      const text = recovery.text?.trim() ?? '';
      recoveryUsage.inputTokens = recovery.usage.inputTokens ?? 0;
      recoveryUsage.outputTokens = recovery.usage.outputTokens ?? 0;
      recoveryUsage.totalTokens = recovery.usage.totalTokens ?? 0;
      recoveryUsage.cachedInputTokens = recovery.usage.inputTokenDetails?.cacheReadTokens ?? 0;

      if (!text) {
        this.logger.warn(`空文本恢复仍未产出回复: sessionId=${ctx.sessionId}`);
        return result;
      }

      this.logger.log(
        `空文本恢复成功: sessionId=${ctx.sessionId}, tokens=${recoveryUsage.totalTokens}`,
      );

      return {
        ...result,
        text,
        responseMessages: [
          ...(result.responseMessages ?? []),
          ...((recovery.response?.messages as Array<Record<string, unknown>> | undefined) ?? []),
        ],
        steps: result.steps + 1,
        agentSteps: [
          ...result.agentSteps,
          {
            stepIndex: result.agentSteps.length,
            text,
            reasoning: recovery.reasoningText || undefined,
            toolCalls: [],
            usage: recoveryUsage,
            finishReason: 'empty-text-recovery',
          },
        ],
        usage: {
          inputTokens: result.usage.inputTokens + recoveryUsage.inputTokens,
          outputTokens: result.usage.outputTokens + recoveryUsage.outputTokens,
          totalTokens: result.usage.totalTokens + recoveryUsage.totalTokens,
          cachedInputTokens:
            (result.usage.cachedInputTokens ?? 0) + (recoveryUsage.cachedInputTokens ?? 0),
        },
      };
    } catch (error) {
      const message = toErrorMessage(error);
      let stack: string | undefined;
      if (error instanceof Error) {
        stack = error.stack;
      }
      this.logger.warn(`空文本恢复失败: sessionId=${ctx.sessionId}; ${message}`, stack);
      return result;
    }
  }

  /**
   * 短路语义 = 本轮不再对外投递回复，不做空文本恢复：
   * - skip_reply：仅被接受（skipped=true）时短路；被拒绝时模型必须继续回复
   * - 其他工具：仅当返回值标记 shortCircuited 时算短路；HANDOFF_NO_BOOKING（false）
   *   不算短路，booking gate hard-reject（true）算短路。
   */
  private didShortCircuit(result: GeneratorRunResult): boolean {
    return result.toolCalls.some((call) => isShortCircuitedToolCall(call));
  }

  /**
   * 候选人本轮是否在对"待提交"的收资表单说确认词。
   *
   * 两路判据取其一：本轮 precheck 回执停在 confirm_collection / ready_to_book；或本轮没调 precheck 时，
   * 焦点岗位的持久化表单已 ready 且仍待确认复述（confirm_collection）或已授权并选定时段（ready_to_book）。
   * 表单只读窥视，读失败按"无此状态"处理——闸关掉只是退回原有无工具恢复，不改变其它行为。
   */
  private async detectPendingSubmissionConfirmation(
    result: GeneratorRunResult,
    ctx: WorkingMemory,
  ): Promise<EmptyTextRecoveryDisposition | null> {
    const lastUserText = this.lastUserMessageText(ctx.normalizedMessages);
    if (!lastUserText || !isRecoveryConfirmationReply(lastUserText)) return null;

    const lastPrecheckIndex = result.toolCalls
      .map((call) => call.toolName)
      .lastIndexOf('duliday_interview_precheck');
    // 本轮已有 precheck 时以其最终状态为准，不能用旧表单覆盖 already_booked 等终态。
    const pending =
      lastPrecheckIndex >= 0
        ? this.readLatestPrecheckState(result.toolCalls)
        : await this.readPersistedCollectionState(ctx);
    if (!pending) return null;
    // precheck 之后的同岗位成功提交已经兑现承诺，空正文应恢复真实回执。
    // 旧的成功提交或其它岗位的成功不能替后续待提交表单销账。
    const submitted = result.toolCalls.slice(lastPrecheckIndex + 1).some((call) => {
      if (call.toolName !== 'duliday_interview_booking') return false;
      const output = call.result as { success?: unknown } | null;
      const args = call.args as { jobId?: unknown } | undefined;
      return output?.success === true && args?.jobId === pending.jobId;
    });
    if (submitted) return null;

    const nodeText =
      pending.nextAction === 'confirm_collection'
        ? '待候选人确认报名信息复述'
        : '资料已授权、可提交报名';
    return {
      outcome: 'handoff',
      reasonCode: 'empty_recovery_pending_submission',
      precheckNextAction: pending.nextAction,
      jobId: pending.jobId,
      reason:
        `候选人对报名资料/面试时间回复了确认（"${lastUserText.slice(0, 40)}"），` +
        `收资表单停在「${nodeText}」节点（precheck nextAction=${pending.nextAction}` +
        `${pending.jobId ? `，岗位 ${pending.jobId}` : ''}），但 Agent 连续两次没有生成回复，也没有提交报名。` +
        '系统已停止自动补话，避免给出"这就帮你提交 / 约的是 X"类未兑现承诺。',
    };
  }

  /** 本轮最后一次成功 precheck 回执；停在待提交节点才返回，其它节点明确返回 null 让闸不触发。 */
  private readLatestPrecheckState(
    toolCalls: readonly AgentToolCall[],
  ): { nextAction: EmptyTextRecoveryDisposition['precheckNextAction']; jobId?: number } | null {
    for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
      const call = toolCalls[index];
      if (call.toolName !== 'duliday_interview_precheck') continue;
      const record =
        call.result && typeof call.result === 'object' && !Array.isArray(call.result)
          ? (call.result as Record<string, unknown>)
          : null;
      if (!record || record.success !== true) return null;
      const nextAction = typeof record.nextAction === 'string' ? record.nextAction : '';
      if (!PENDING_SUBMISSION_PRECHECK_ACTIONS.has(nextAction)) return null;
      const args = call.args as { jobId?: unknown } | undefined;
      return {
        nextAction: nextAction as EmptyTextRecoveryDisposition['precheckNextAction'],
        jobId: typeof args?.jobId === 'number' ? args.jobId : undefined,
      };
    }
    return null;
  }

  /** 焦点岗位的持久化收资表单是否停在待提交节点（上一轮 precheck 的结果）。 */
  private async readPersistedCollectionState(ctx: WorkingMemory): Promise<{
    nextAction: EmptyTextRecoveryDisposition['precheckNextAction'];
    jobId: number;
  } | null> {
    const jobId = ctx.memorySnapshot?.currentFocusJob?.jobId;
    const botUserId = ctx.botUserId?.trim();
    if (!this.collectionForms || !jobId || !botUserId) return null;
    try {
      const form = await this.collectionForms.peekActive({
        corpId: ctx.corpId,
        userId: ctx.userId,
        botUserId,
        jobId,
      });
      if (!form || verdictOf(form) !== 'ready') return null;
      // 旧表单状态不能把对其它话题的「好的」解释为报名确认。恢复闸只接受紧邻
      // 当前候选人消息的真实复述快照；不改变收资授权本身允许跨轮追认的规则。
      const messages = ctx.normalizedMessages;
      let end = messages.length;
      while (end > 0 && messages[end - 1].role === 'user') end -= 1;
      let start = end;
      while (start > 0 && messages[start - 1].role === 'assistant') start -= 1;
      if (
        !form.lastRecap?.labelIds.length ||
        !form.contractSnapshot?.fields.length ||
        !hasDeliveredCurrentRecapSnapshot({
          form,
          contract: form.contractSnapshot.fields,
          messages: messages.slice(start),
        })
      ) {
        return null;
      }
      if (!isCollectionAuthorized(form)) return { nextAction: 'confirm_collection', jobId };
      if (form.scheduleDraft?.selectedInterviewTime) return { nextAction: 'ready_to_book', jobId };
      return null;
    } catch (error) {
      this.logger.warn(
        `空响应恢复闸读取收资表单失败，按无待提交状态处理: sessionId=${ctx.sessionId}; ${toErrorMessage(error)}`,
      );
      return null;
    }
  }

  private lastUserMessageText(messages: WorkingMemory['normalizedMessages']): string {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role !== 'user') continue;
      return this.stringifyMessageContent(message.content).trim();
    }
    return '';
  }

  private buildEmptyTextRecoveryPrompt(result: GeneratorRunResult, ctx: WorkingMemory): string {
    const ranTools = result.toolCalls.length > 0;
    // 长 precheck/阶段说明会把摘要尾部截掉；成功副作用单独置顶，不能丢失真实办理结果。
    const completedActions = result.toolCalls
      .filter(
        (call) =>
          [
            'duliday_interview_booking',
            'duliday_modify_interview_time',
            'duliday_cancel_work_order',
          ].includes(call.toolName) &&
          (call.result as { success?: unknown } | null)?.success === true,
      )
      .map((call) => ({
        toolName: call.toolName,
        args: call.args,
        result: this.truncateForPrompt(this.safeJsonStringify(call.result), 5000),
      }));
    const transcript = result.agentSteps.map((step) => ({
      stepIndex: step.stepIndex,
      finishReason: step.finishReason,
      text: step.text ? this.truncateForPrompt(step.text, 1000) : undefined,
      reasoning: step.reasoning ? this.truncateForPrompt(step.reasoning, 1200) : undefined,
      toolCalls: step.toolCalls.map((call) => ({
        toolName: call.toolName,
        args: call.args,
        status: call.status,
        resultCount: call.resultCount,
        result: this.truncateForPrompt(this.safeJsonStringify(call.result), 5000),
      })),
    }));

    return [
      ranTools
        ? '上一轮工具链已经执行完，但最终没有产出可发送文本。'
        : '上一轮模型没有调用任何工具，也没有产出可发送文本。',
      '下面是候选人与招募经理的当前对话上下文，以及刚执行过的工具调用摘要。',
      '请基于当前对话和下面的工具调用摘要，直接补一条候选人可见回复。',
      '要求：',
      '- 只输出回复正文，不要解释内部过程。',
      '- 如果工具结果显示 requestedDate.status=unavailable，必须明确说明不可约原因，并给最近可选替代时间。',
      '- 不要编造工具结果或提交进度。只有 duliday_interview_booking success=true 才能声称新预约已成功；' +
        'duliday_modify_interview_time success=true 可以确认改期结果，precheck 的 already_booked 可以复述已有预约。',
      '- 已完成动作中有 booking success=true 时，必须明确告知报名成功并照实复述安排；' +
        '禁止再说“这就提交/稍等结果”，也不得把前序 precheck 的待提交状态当作最终状态。',
      '- 工具返回的可选面试时间、地点可以如实转述，但必须区分“可选择”和“已预约”；' +
        'requestedDate.status=unavailable 的替代时段不代表已预约。只复述工具已证实的事实，不补造缺失的时间或地点。',
      '- 没有对应成功结果时，禁止写“这就帮你提交/马上帮你报名/已经约好”等暗示报名已办好或即将办好的话；' +
        '候选人刚确认资料但尚未提交的，只能如实说明还需要再核对一次、稍后答复。',
      ...(ranTools
        ? []
        : [
            '- 本轮没有执行任何工具：不得报出任何岗位名称、薪资、距离、班次等岗位事实，' +
              '也不要写"我帮你查下/稍后告诉你"这类无法兑现的承诺；直接顺着对话回应，或询问候选人还需要什么信息。',
          ]),
      '',
      '本轮已完成的业务动作（真实成功回执，优先于前序待提交状态）：',
      this.safeJsonStringify(completedActions),
      '',
      '对话上下文：',
      this.truncateForPrompt(this.formatMessagesForRecovery(ctx.normalizedMessages), 8000),
      '',
      '工具调用摘要：',
      this.truncateForPrompt(this.safeJsonStringify(transcript), 14000),
    ].join('\n');
  }

  private formatMessagesForRecovery(messages: WorkingMemory['normalizedMessages']): string {
    return messages
      .map((message) => {
        const content = this.stringifyMessageContent(message.content);
        return `${message.role}: ${content}`;
      })
      .join('\n');
  }

  private stringifyMessageContent(content: unknown): string {
    if (typeof content === 'string') return content;

    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === 'string') return part;
          if (typeof part !== 'object' || part === null) return String(part);

          const typedPart = part as Record<string, unknown>;
          if (typeof typedPart.text === 'string') return typedPart.text;
          if (typeof typedPart.content === 'string') return typedPart.content;
          if (typeof typedPart.type === 'string') return `[${typedPart.type}]`;
          return this.safeJsonStringify(typedPart);
        })
        .join('');
    }

    if (content === undefined || content === null) return '';
    return this.safeJsonStringify(content);
  }

  private safeJsonStringify(value: unknown): string {
    try {
      const json = JSON.stringify(value, null, 2);
      return json === undefined ? String(value) : json;
    } catch {
      return String(value);
    }
  }

  private truncateForPrompt(value: string, maxChars: number): string {
    if (value.length <= maxChars) return value;
    return `${value.slice(0, maxChars)}\n...[truncated ${value.length - maxChars} chars]`;
  }

  private extractTimestampMs(value: unknown): number | undefined {
    if (!value) return undefined;
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
  }

  private createEmptyMessagesError(
    ctx: Pick<WorkingMemory, 'sessionId' | 'userId' | 'normalizedMessages' | 'memoryLoadWarning'>,
  ): AgentError {
    return this.enrichAgentError(
      new Error(
        `messages 为空，无法调用 LLM | sessionId=${ctx.sessionId}` +
          ` | memoryWarning=${ctx.memoryLoadWarning ?? 'none'}`,
      ),
      ctx,
    );
  }

  private enrichAgentError(
    err: unknown,
    ctx: Pick<WorkingMemory, 'sessionId' | 'userId' | 'normalizedMessages' | 'memoryLoadWarning'>,
  ): AgentError {
    let error: AgentError;
    if (err instanceof Error) {
      error = err as AgentError;
    } else {
      error = new Error(String(err)) as AgentError;
    }

    error.isAgentError = true;
    error.agentMeta = {
      ...(error.agentMeta ?? {}),
      sessionId: ctx.sessionId,
      userId: ctx.userId,
      messageCount: ctx.normalizedMessages.length,
      memoryLoadWarning: ctx.memoryLoadWarning,
      modelsAttempted: error.agentMeta?.modelsAttempted,
      lastCategory: error.agentMeta?.lastCategory,
    };

    return error;
  }
}
