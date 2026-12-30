import { STRIDE_PRIMARY_CONNECTION } from '@/types/hosting-route';
import {
  REPLY_DELIVERY_OUTCOME,
  REPLY_TURN_STATUS,
} from '@biz/reply-execution/reply-execution.constants';
import { ReplySendError, classifyReplySendError } from './reply-send-error';
import {
  ReplyDeferredError,
  ReplyDeliveryDeferredError,
  type ReplyTurn,
} from '@biz/reply-execution/reply-execution.types';
import { DurableReplyDeliveryService } from './durable-reply-delivery.service';
import { RUNTIME_RETRY_LIMITS } from '@infra/config/constants/runtime-retry.constants';
import { toErrorMessage } from '@infra/utils/error.util';
import { sleep } from '@infra/utils/async.util';
import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import {
  ActionPermitService,
  type ActionDenialReason,
} from '@biz/action-permit/services/action-permit.service';
import { ChannelRouter } from '../routing/channel-router';
import { MessageTrackingService } from '@biz/monitoring/services/tracking/message-tracking.service';
import { MESSAGE_SPLIT_MAX_SEGMENTS } from '@infra/config/constants/message.constants';
import { MessageSplitter } from '../utils/message-splitter.util';
import {
  DeliveryContext,
  DeliveryResult,
  AgentReply,
  DeliveryFailureError,
  type RecoveryDeliveryContext,
} from '../contracts';
import { WecomMessageObservabilityService } from '../telemetry/wecom-message-observability.service';
import { TypingPolicyService } from './typing-policy.service';
import { PERMITTED_ACTION } from '@shared-types/action-permit.types';

/**
 * 消息发送服务
 * 统一处理消息分段发送、模拟打字延迟、监控埋点
 *
 * 职责：
 * - 根据配置决定是否分段发送
 * - 为每个片段计算智能延迟
 * - 记录发送监控指标
 * - 处理发送失败重试
 */
/** 单段发送瞬时失败后的重试次数与退避（WeCom 接口偶发抖动,一次重试即可覆盖绝大多数）。 */
const SEGMENT_SEND_RETRIES = RUNTIME_RETRY_LIMITS.deliverySegmentRetries;
const SEGMENT_SEND_RETRY_DELAY_MS = 800;

@Injectable()
export class MessageDeliveryService implements OnModuleInit {
  private readonly logger = new Logger(MessageDeliveryService.name);

  constructor(
    private readonly router: ChannelRouter,
    private readonly monitoringService: MessageTrackingService,
    private readonly typingPolicy: TypingPolicyService,
    private readonly wecomObservability: WecomMessageObservabilityService,
    private readonly actionPermit: ActionPermitService,
    @Optional() private readonly durable?: DurableReplyDeliveryService,
  ) {}

  async onModuleInit() {
    const typingConfig = this.typingPolicy.getSnapshot();
    this.logger.log(
      `消息发送运行时配置已就绪: splitSend=${typingConfig.splitSend}, typingSpeed=${typingConfig.typingSpeedCharsPerSec}字符/秒, paragraphGap=${typingConfig.paragraphGapMs}ms`,
    );
  }

  /**
   * 发送回复消息给用户
   * 统一处理直发和聚合两种场景
   */
  async deliverReply(
    reply: AgentReply,
    context: DeliveryContext,
    recordMonitoring: boolean = true,
  ): Promise<DeliveryResult> {
    // Proactive tasks own their lifecycle; ordinary replies first persist delivery ownership.
    const turn =
      context.action === PERMITTED_ACTION.PROACTIVE ? undefined : await this.beginDelivery(context);
    return this.inTurn(context.connectionId, turn, () =>
      this.deliverOwned(
        reply,
        { ...context, replyTurn: turn ?? context.replyTurn },
        recordMonitoring,
        turn,
      ),
    );
  }

  // 在领取首段动作前排队，直至整轮结算。不同企微号不共享等待链。
  private readonly queues = new Map<string, Map<string, Promise<void>>>();
  private async inTurn<T>(
    connection: string | undefined,
    turn: ReplyTurn | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    if (!turn || !connection || connection === STRIDE_PRIMARY_CONNECTION) return run();
    const { accountId, logicalTurnId } = turn;
    const queue = this.queues.get(accountId) ?? new Map<string, Promise<void>>();
    if (queue.has(logicalTurnId)) throw new ReplyDeferredError('desktop_turn_pending');
    const previous = Array.from(queue.values()).at(-1);
    let release: () => void;
    queue.set(
      logicalTurnId,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    this.queues.set(accountId, queue);
    try {
      await previous;
      return await run();
    } finally {
      queue.delete(logicalTurnId);
      if (!queue.size) this.queues.delete(accountId);
      release();
    }
  }

  private async deliverOwned(
    reply: AgentReply,
    context: DeliveryContext,
    recordMonitoring: boolean,
    turn?: ReplyTurn,
  ): Promise<DeliveryResult> {
    const startTime = Date.now();
    const { messageId } = context;
    let knownResult: DeliveryResult | undefined;

    try {
      if (recordMonitoring) {
        await this.wecomObservability.markDeliveryStart(messageId);
      }

      // 入口/worker 复查后，Agent 推理 + 工具调用还会再消耗 10-30s。
      // 投递前重新判定行动许可，拒绝即整批回复一段不发，
      // 避免运营关托管后仍有"撤回很多条"的体验（1tsdimfg badcase）。
      const denied = await this.deniedActionReason(context);
      if (denied) {
        const totalTime = Date.now() - startTime;
        const skippedResult: DeliveryResult = {
          success: true,
          segmentCount: 0,
          failedSegments: 0,
          deliveredSegments: 0,
          totalTime,
          skipped: true,
          skipReason: denied,
        };
        if (recordMonitoring) {
          this.monitoringService.recordReplySkipped(messageId, denied);
          await this.wecomObservability.markDeliveryEnd(messageId, skippedResult);
        }
        this.logger.warn(
          `投递前行动许可拒绝（${denied}），${reply.content.length} 字符回复全部丢弃 (chatId=${context.chatId})`,
        );
        await this.finishOrdinary(turn, skippedResult, context.onSettled);
        return skippedResult;
      }

      const segments = turn?.recovery.replySegments ?? this.prepareSegments(reply.content);
      const result = (knownResult =
        segments.length === 1
          ? await this.deliverSingle(segments[0], context)
          : await this.deliverSegments(segments, context));

      const totalTime = Date.now() - startTime;

      if (recordMonitoring) {
        await this.wecomObservability.markDeliveryEnd(messageId, { ...result, totalTime });
      }
      this.logger.log(`消息发送完成，耗时 ${totalTime}ms，发送 ${result.segmentCount} 个片段`);

      await this.finishOrdinary(turn, result, context.onSettled);
      return { ...result, totalTime };
    } catch (error) {
      if (error instanceof ReplyDeferredError && turn?.recovery.replySegments) throw error;
      const totalTime = Date.now() - startTime;
      const errorMessage = toErrorMessage(error);
      const failureResult =
        error instanceof DeliveryFailureError
          ? { ...error.result, totalTime }
          : knownResult
            ? { ...knownResult, totalTime, error: errorMessage }
            : {
                success: false,
                segmentCount: 0,
                failedSegments: 1,
                deliveredSegments: 0,
                totalTime,
                error: errorMessage,
                unknownSegments: error instanceof ReplySendError && error.unknownResult ? 1 : 0,
              };

      if (recordMonitoring) {
        await Promise.resolve(
          this.wecomObservability.markDeliveryEnd(messageId, failureResult),
        ).catch(() => undefined);
      }

      try {
        await this.finishOrdinary(turn, failureResult, context.onSettled);
      } catch (settleError) {
        // Preserve accepted text even if its terminal summary still needs local acknowledgement repair.
        throw new DeliveryFailureError(toErrorMessage(settleError), failureResult);
      }
      this.logger.error(`消息发送失败: ${errorMessage}`);
      throw new DeliveryFailureError(errorMessage, failureResult);
    }
  }

  prepareSegments(content: string): string[] {
    return this.typingPolicy.shouldSplit(content)
      ? MessageSplitter.split(content, MESSAGE_SPLIT_MAX_SEGMENTS)
      : [MessageSplitter.stripTrailingPunctuation(content) || content.trim()];
  }

  async resumeDelivery(turn: ReplyTurn, context: RecoveryDeliveryContext): Promise<ReplyTurn> {
    if (!this.durable) throw new Error('reply_delivery_unavailable');
    return this.inTurn(context.connectionId, turn, () =>
      this.durable.resumeSegments(turn, context),
    );
  }

  private async beginDelivery(context: DeliveryContext): Promise<ReplyTurn | undefined> {
    const turn = await this.durable?.resolveTurn(context);
    if (!turn || !this.durable) return undefined;
    return turn.status === REPLY_TURN_STATUS.PREPARING
      ? this.durable.turns.startDelivery(turn)
      : turn;
  }

  private async deliverSingle(
    outboundContent: string,
    context: DeliveryContext,
  ): Promise<DeliveryResult> {
    try {
      await this.sendTextSegment(
        context,
        outboundContent,
        this.segmentExternalRequestId(context, 0, 1),
      );
      await Promise.resolve(this.wecomObservability.markFirstSegmentSent(context.messageId)).catch(
        () => undefined,
      );

      this.logger.log(`单条消息发送成功`);
      return {
        success: true,
        segmentCount: 1,
        failedSegments: 0,
        deliveredSegments: 1,
        acceptedText: outboundContent,
        totalTime: 0,
      };
    } catch (error) {
      if (error instanceof ReplyDeferredError && context.replyTurn?.recovery.replySegments)
        throw error;
      const errorMessage = toErrorMessage(error);
      this.logger.error(`单条消息发送失败: ${errorMessage}`);
      throw new DeliveryFailureError(errorMessage, {
        success: false,
        segmentCount: 1,
        deliveredSegments: 0,
        failedSegments: 1,
        unknownSegments: error instanceof ReplySendError && error.unknownResult ? 1 : 0,
        acceptedText: '',
        failureReason: error instanceof ReplySendError ? error.failureReason : undefined,
        totalTime: 0,
      });
    }
  }

  private async deliverSegments(
    segments: string[],
    context: DeliveryContext,
  ): Promise<DeliveryResult> {
    const { chatId } = context;

    this.logger.log(`消息触发分段发送，拆分为 ${segments.length} 条消息发送`);

    let successCount = 0;
    const accepted: string[] = [];
    let unknownSegments = 0;
    let failedCount = 0;
    let firstSegmentSent = false;
    let pauseInterrupted: ActionDenialReason | undefined;
    let failureReason: DeliveryResult['failureReason'];

    const isDesktopConnection = Boolean(
      context.connectionId && context.connectionId !== STRIDE_PRIMARY_CONNECTION,
    );

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const isFirstSegment = i === 0;

      // 桌面受管渠道单段本身含端侧核验、写稿与确认耗时，无需再叠加人工打字死等。
      const delayMs = isDesktopConnection ? 0 : this.calculateDelay(segment, isFirstSegment);
      if (delayMs > 0) {
        this.logger.debug(`等待 ${delayMs}ms 后发送第 ${i + 1}/${segments.length} 条消息`);
        await this.sleep(delayMs);
      }

      // 段间打字延迟 + 段间 paragraph gap 加起来可达数秒，运营在分段过程中点
      // 关托管时必须立刻止损，避免循环把后续段一段段发出。每段发送前复查
      // isUserPaused，命中则截断（已发出的段保留）。
      const denied = await this.deniedActionReason(context).catch((error: unknown) => {
        if (context.replyTurn?.recovery.replySegments)
          throw new ReplyDeliveryDeferredError(error, accepted.length);
        throw error;
      });
      if (denied) {
        pauseInterrupted = denied;
        this.logger.warn(
          `分段投递期间行动许可拒绝（${denied}），` +
            `已发 ${successCount}/${segments.length} 段，丢弃剩余 ${segments.length - i} 段 (chatId=${chatId})`,
        );
        break;
      }

      this.logger.log(`发送第 ${i + 1}/${segments.length} 条消息`);

      try {
        await this.sendTextSegment(
          context,
          segment,
          this.segmentExternalRequestId(context, i, segments.length),
          i,
        );
        successCount++;
        accepted.push(segment);
        if (!firstSegmentSent) {
          firstSegmentSent = true;
          await Promise.resolve(
            this.wecomObservability.markFirstSegmentSent(context.messageId),
          ).catch(() => undefined);
        }
      } catch (error) {
        if (error instanceof ReplyDeferredError && context.replyTurn?.recovery.replySegments)
          throw new ReplyDeliveryDeferredError(error, accepted.length);
        failedCount++;
        unknownSegments += error instanceof ReplySendError && error.unknownResult ? 1 : 0;
        failureReason = error instanceof ReplySendError ? error.failureReason : undefined;
        const errorMessage = toErrorMessage(error);
        this.logger.error(
          `第 ${i + 1}/${segments.length} 条消息发送失败（含重试）: ${errorMessage}`,
        );
        break;
      }
    }

    if (pauseInterrupted) {
      this.monitoringService.recordReplySkipped(context.messageId, pauseInterrupted);
    }

    this.logger.log(
      `分段发送完成，成功 ${successCount}/${segments.length}，失败 ${failedCount}` +
        (pauseInterrupted ? '，因关托管中断' : ''),
    );

    const result: DeliveryResult = {
      success: failedCount === 0,
      segmentCount: segments.length,
      failedSegments: failedCount,
      deliveredSegments: successCount,
      acceptedText: accepted.join('\n\n'),
      unknownSegments,
      failureReason,
      totalTime: 0,
      skipped: Boolean(pauseInterrupted) || undefined,
      skipReason: pauseInterrupted,
      error: failedCount > 0 ? `${failedCount}/${segments.length} 个消息片段发送失败` : undefined,
    };

    if (failedCount > 0) {
      throw new DeliveryFailureError(result.error!, result);
    }

    return result;
  }

  /** 投递前及每段发送前重新读取聊天级行动许可，长推理/打字期间的变更立即生效。 */
  private async deniedActionReason(
    context: DeliveryContext,
  ): Promise<ActionDenialReason | undefined> {
    const permit = await this.actionPermit.evaluate({
      chatId: context.chatId,
      action: context.action ?? PERMITTED_ACTION.REPLY,
      botImId: context.imBotId,
      groupId: context.groupId,
      candidateIds: [context.imContactId, context.externalUserId],
    });
    return permit.allowed ? undefined : permit.reason;
  }

  private calculateDelay(text: string, isFirstSegment: boolean = false): number {
    return this.typingPolicy.calculateDelay(text, isFirstSegment);
  }

  private sleep(ms: number): Promise<void> {
    return sleep(ms);
  }

  /**
   * 发送单段文本,瞬时失败后退避重试。
   *
   * 线上 14 天有 20 条「N/N 段全部发送失败」——Agent 算完、token 已花、候选人一字未收,
   * 多为 WeCom 接口瞬时抖动。补一次退避重试覆盖绝大多数瞬时失败;仍失败才上抛由调用方计入
   * failedCount,交后续 fallback / 告警链路兜底。
   */
  private async sendTextSegment(
    context: DeliveryContext,
    text: string,
    externalRequestId?: string,
    segmentIndex = 0,
  ): Promise<void> {
    if (context.action === PERMITTED_ACTION.PROACTIVE)
      return this.sendLegacySegment(context, text, externalRequestId);
    if (context.replyTurn && this.durable)
      return this.durable.sendOrdinarySegment(context.replyTurn, context, text, segmentIndex);
    if (this.durable)
      return this.durable.observeLegacy(context, text, segmentIndex, () =>
        this.sendLegacySegment(context, text, externalRequestId),
      );
    return this.sendLegacySegment(context, text, externalRequestId);
  }

  private async sendLegacySegment(
    context: DeliveryContext,
    text: string,
    externalRequestId?: string,
  ): Promise<void> {
    const { token, imBotId, imContactId, imRoomId, chatId, _apiType } = context;
    let lastError: unknown;
    for (let attempt = 0; attempt <= SEGMENT_SEND_RETRIES; attempt += 1) {
      try {
        await this.router.sendText(context.connectionId, {
          strideTarget: context.strideTarget,
          acceptedScope: context.acceptedScope,
          token,
          imBotId,
          imContactId,
          imRoomId,
          chatId,
          text,
          externalRequestId,
          _apiType,
        });
        if (attempt > 0) {
          this.logger.log(`单段重试第 ${attempt} 次发送成功`);
        }
        return;
      } catch (error) {
        lastError = classifyReplySendError(error);
        if (lastError instanceof ReplySendError && !lastError.retryable) throw lastError;
        if (attempt < SEGMENT_SEND_RETRIES) {
          const errorMessage = toErrorMessage(error);
          this.logger.warn(`单段发送失败,${SEGMENT_SEND_RETRY_DELAY_MS}ms 后重试: ${errorMessage}`);
          await this.sleep(SEGMENT_SEND_RETRY_DELAY_MS * 2 ** attempt);
        }
      }
    }
    throw lastError;
  }

  private async finishOrdinary(
    turn: ReplyTurn | undefined,
    result: DeliveryResult,
    onSettled?: DeliveryContext['onSettled'],
  ): Promise<void> {
    if (!turn || !this.durable) return;
    const settled = await this.durable.turns.settle(turn, {
      outcome: result.unknownSegments
        ? REPLY_DELIVERY_OUTCOME.UNKNOWN
        : !result.success
          ? REPLY_DELIVERY_OUTCOME.INCOMPLETE
          : result.skipped
            ? REPLY_DELIVERY_OUTCOME.SKIPPED
            : REPLY_DELIVERY_OUTCOME.COMPLETE,
      accepted: result.deliveredSegments ?? 0,
      total: result.segmentCount,
    });
    onSettled?.(settled);
  }

  /** 同一段重试复用同一 externalRequestId；多段则用稳定段序号避免渠道幂等误吞后续段。 */
  private segmentExternalRequestId(
    context: DeliveryContext,
    segmentIndex: number,
    segmentCount: number,
  ): string | undefined {
    const base = context.externalRequestId?.trim();
    if (!base) return undefined;
    return segmentCount === 1 ? base : `${base}:segment:${segmentIndex + 1}`;
  }
}
