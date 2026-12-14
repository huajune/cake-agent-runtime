import { ReplyDeferredError } from '@biz/reply-execution/reply-execution.types';
import { toErrorMessage } from '@infra/utils/error.util';
import { Injectable, Logger, HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MessageTrackingService } from '@biz/monitoring/services/tracking/message-tracking.service';
import { AlertNotifierService } from '@notification/services/alert-notifier.service';
import { AlertLevel } from '@infra/feishu/interfaces/interface';
import { HostingMemberConfigService } from '@biz/hosting-config/services/hosting-member-config.service';
import { maskApiKey } from '@infra/utils/string.util';
import { ScenarioType } from '@enums/agent.enum';
import { MessageDeduplicationService } from '../runtime/deduplication.service';
import { MessageDeliveryService } from '../delivery/delivery.service';
import { WecomMessageObservabilityService } from '../telemetry/wecom-message-observability.service';
import { MessageParser } from '../utils/message-parser.util';
import {
  DeliveryContext,
  AlertErrorType,
  FallbackMessageOptions,
  DeliveryFailureError,
} from '../contracts';
import type { AgentError } from '@shared-types/agent-error.types';
import {
  TOOL_REPLAY_STATUS,
  UNRESOLVED_TOOL_REPLAY_STATUSES,
} from '@shared-types/tool-replay.types';

@Injectable()
export class MessageProcessingFailureService {
  private readonly logger = new Logger(MessageProcessingFailureService.name);

  private readonly defaultFallbackMessages: string[] = [
    '我确认下哈，马上回你~',
    '我这边查一下，稍等~',
    '让我看看哈，很快~',
    '这块我再核实下，确认好马上告诉你哈~',
    '这个涉及几个细节，我确认下再回你',
    '这块资料我这边暂时没看到，我先帮你记下来，确认好回你~',
  ];

  constructor(
    private readonly configService: ConfigService,
    private readonly deduplicationService: MessageDeduplicationService,
    private readonly deliveryService: MessageDeliveryService,
    private readonly monitoringService: MessageTrackingService,
    private readonly alertService: AlertNotifierService,
    private readonly wecomObservability: WecomMessageObservabilityService,
    private readonly hostingMemberConfig: HostingMemberConfigService,
  ) {}

  inferErrorType(error: unknown, defaultErrorType: 'message' | 'merge'): AlertErrorType {
    if (this.isAgentError(error)) {
      return 'agent';
    }

    if (this.isDeliveryError(error)) {
      return 'delivery';
    }

    return defaultErrorType;
  }

  async handleProcessingError(
    error: unknown,
    parsed: ReturnType<typeof MessageParser.parse>,
    options?: {
      errorType?: AlertErrorType;
      scenario?: ScenarioType;
      traceId?: string;
      batchId?: string;
      dispatchMode?: 'direct' | 'merged';
      processedMessageIds?: string[];
      deliveryContext?: DeliveryContext;
    },
  ): Promise<void> {
    if (error instanceof ReplyDeferredError) throw error;
    const {
      chatId,
      content,
      contactName,
      messageId,
      token,
      imBotId,
      imContactId,
      imRoomId,
      _apiType,
    } = parsed;
    const scenario = options?.scenario || MessageParser.determineScenario();
    const errorType: AlertErrorType = options?.errorType || 'message';
    const traceId = options?.traceId ?? messageId;
    const processedMessageIds = options?.processedMessageIds ?? [messageId];
    const errorMessage = toErrorMessage(error);
    let diagnosticError: Error;
    if (error instanceof Error) {
      diagnosticError = error;
    } else {
      diagnosticError = new Error(errorMessage);
    }
    const deliveryError = this.isDeliveryError(error) ? error : null;
    const alertCode = errorType === 'agent' ? 'agent.invoke_failed' : 'message.processing_failed';

    this.logger.error(`[${contactName}] 请求处理失败 [${traceId}]: ${errorMessage}`);

    const fallbackMessage = this.getActionAwareFallback(error) ?? this.getFallbackMessage();
    const alertLevel = this.getAlertLevelFromError(error);

    const agentError = error as AgentError | null;
    const agentMeta = agentError?.agentMeta;
    const apiKey = agentError?.apiKey;
    const maskedApiKey = maskApiKey(apiKey);
    const diagnosticPayload: Record<string, unknown> = {};
    if (maskedApiKey) diagnosticPayload.apiKey = maskedApiKey;
    if (agentMeta?.replayBlockedBy?.length)
      diagnosticPayload.replayBlockedBy = agentMeta.replayBlockedBy;

    const errorReceiver = await this.hostingMemberConfig.resolveFeishuReceiver(imBotId);

    if (!deliveryError) {
      this.alertService
        .sendAlert(
          {
            code: alertCode,
            severity: alertLevel,
            source: {
              subsystem: 'wecom',
              component: 'MessagePipelineService',
              action: 'handleProcessingFailure',
              trigger: 'http',
            },
            scope: {
              scenario,
              contactName,
              managerName: parsed.managerName,
              chatId,
              sessionId: agentMeta?.sessionId,
              messageId: traceId,
              batchId: options?.batchId,
              userId: imContactId,
              corpId: parsed.orgId,
            },
            impact: {
              userMessage: content,
              fallbackMessage,
              userVisible: true,
              deliveryState: 'fallback_sent',
              requiresHumanIntervention: true,
            },
            diagnostics: {
              error: diagnosticError,
              category: agentMeta?.lastCategory,
              modelChain: agentMeta?.modelsAttempted,
              totalAttempts: agentMeta?.totalAttempts,
              messageCount: agentMeta?.messageCount,
              memoryWarning: agentMeta?.memoryLoadWarning,
              dispatchMode: options?.dispatchMode,
              payload: Object.keys(diagnosticPayload).length > 0 ? diagnosticPayload : undefined,
            },
            routing: errorReceiver ? { atUsers: [errorReceiver] } : undefined,
            dedupe: {
              key: `${alertCode}:${scenario}`,
            },
            // 本路径稍后会 recordFailure→saveErrorLog 落库，告警不重复持久化避免双计数
          },
          { persist: false },
        )
        .catch((alertError) => {
          const alertErrorMessage = toErrorMessage(alertError);
          this.logger.error(`告警发送失败: ${alertErrorMessage}`);
        });
    }

    if (deliveryError) {
      await this.alertService
        .sendAlert(
          {
            code: 'message.delivery_failed',
            summary: deliveryError.result.unknownSegments
              ? '回复发送结果未知，未自动重发'
              : '回复未完整处理，请核实',
            severity: AlertLevel.ERROR,
            source: {
              subsystem: 'wecom',
              component: 'MessageProcessingFailureService',
              action: 'finishReply',
              trigger: 'http',
            },
            scope: { chatId, messageId: traceId, scenario },
            impact: {
              userVisible: (deliveryError.result.deliveredSegments ?? 0) > 0,
              requiresHumanIntervention: true,
            },
            diagnostics: { error: diagnosticError, payload: { delivery: deliveryError.result } },
            routing: errorReceiver ? { atUsers: [errorReceiver] } : undefined,
            dedupe: { key: `message.delivery_failed:${traceId}` },
          },
          { persist: false },
        )
        .catch((alertError: unknown) => {
          this.logger.error(`回复异常告警失败: ${toErrorMessage(alertError)}`);
        });
      this.logger.warn(`[${contactName}] 回复投递已结束，保留结果并跳过降级回复 [${traceId}]`);
      const failureMetadata = await this.wecomObservability.buildFailureMetadata(traceId, {
        scenario,
        errorType,
        errorMessage,
        batchId: options?.batchId,
        extraResponse: {
          phase: deliveryError.result.unknownSegments ? 'delivery-unknown' : 'delivery-incomplete',
          dispatchMode: options?.dispatchMode,
          delivery: deliveryError?.result,
        },
      });
      this.monitoringService.recordFailure(traceId, errorMessage, failureMetadata);
      await this.markMessagesAsProcessed(processedMessageIds);
      return;
    }

    try {
      const deliveryContext: DeliveryContext = options?.deliveryContext ?? {
        connectionId: parsed.connectionId,
        token,
        imBotId,
        imContactId,
        imRoomId,
        contactName,
        messageId: traceId,
        chatId,
        _apiType,
      };

      await this.wecomObservability.markFallbackStart(traceId, fallbackMessage);
      await this.deliveryService.deliverReply({ content: fallbackMessage }, deliveryContext, false);
      await this.wecomObservability.markFallbackEnd(traceId, {
        success: true,
        deliveredSegments: 1,
        failedSegments: 0,
      });

      this.logger.log(`[${contactName}] 已发送降级回复: "${fallbackMessage}"`);
      await this.markMessagesAsProcessed(processedMessageIds);

      const failureMetadata = await this.wecomObservability.buildFailureMetadata(traceId, {
        scenario,
        errorType,
        errorMessage,
        batchId: options?.batchId,
        extraResponse: {
          phase: 'fallback-delivered',
          dispatchMode: options?.dispatchMode,
        },
      });
      this.monitoringService.recordFailure(traceId, errorMessage, failureMetadata);
    } catch (sendError) {
      if (sendError instanceof ReplyDeferredError) throw sendError;
      const sendErrorMessage = toErrorMessage(sendError);
      let diagnosticSendError: Error;
      if (sendError instanceof Error) {
        diagnosticSendError = sendError;
      } else {
        diagnosticSendError = new Error(sendErrorMessage);
      }
      const deliveryFailure = this.isDeliveryError(sendError) ? sendError.result : undefined;
      await this.wecomObservability.markFallbackEnd(traceId, {
        success: false,
        totalTime: deliveryFailure?.totalTime,
        deliveredSegments: deliveryFailure?.deliveredSegments,
        failedSegments: deliveryFailure?.failedSegments,
        error: sendErrorMessage,
      });
      this.logger.error(`[${contactName}] 发送降级回复失败: ${sendErrorMessage}`);

      this.alertService
        .sendAlert(
          {
            code: 'message.delivery_failed',
            summary: '消息发送失败 - 用户无响应',
            severity: AlertLevel.CRITICAL,
            source: {
              subsystem: 'wecom',
              component: 'MessagePipelineService',
              action: 'deliverFallbackReply',
              trigger: 'http',
            },
            scope: {
              scenario,
              contactName,
              managerName: parsed.managerName,
              chatId,
              messageId: traceId,
              batchId: options?.batchId,
              userId: imContactId,
              corpId: parsed.orgId,
            },
            impact: {
              userMessage: content,
              fallbackMessage,
              userVisible: false,
              deliveryState: 'failed',
              requiresHumanIntervention: true,
            },
            diagnostics: {
              error: diagnosticSendError,
              payload: {
                originalError: errorMessage,
              },
            },
            dedupe: {
              key: `message.delivery_failed:${scenario}`,
            },
            // 本路径稍后会 recordFailure→saveErrorLog 落库，告警不重复持久化避免双计数
          },
          { persist: false },
        )
        .catch((alertError) => {
          const alertErrorMessage = toErrorMessage(alertError);
          this.logger.error(`CRITICAL 告警发送失败: ${alertErrorMessage}`);
        });

      const failureMetadata = await this.wecomObservability.buildFailureMetadata(traceId, {
        scenario,
        errorType,
        errorMessage,
        batchId: options?.batchId,
        extraResponse: {
          phase: 'fallback-failed',
          fallbackSendError: sendErrorMessage,
          dispatchMode: options?.dispatchMode,
        },
      });
      this.monitoringService.recordFailure(traceId, errorMessage, failureMetadata);
      await this.markMessagesAsProcessed(processedMessageIds);
    }
  }

  async sendFallbackAlert(params: {
    contactName: string;
    botUserName?: string;
    userMessage: string;
    fallbackMessage: string;
    fallbackReason: string;
    scenario: ScenarioType;
    chatId: string;
    imBotId?: string;
  }): Promise<void> {
    const {
      contactName,
      botUserName,
      userMessage,
      fallbackMessage,
      fallbackReason,
      scenario,
      chatId,
      imBotId,
    } = params;

    this.logger.warn(`[${contactName}] Agent 降级响应，原因: ${fallbackReason}，需要人工介入`);

    const receiver = await this.hostingMemberConfig.resolveFeishuReceiver(imBotId);

    this.alertService
      .sendAlert({
        code: 'agent.fallback_required',
        summary: '需要人工介入',
        severity: AlertLevel.WARNING,
        source: {
          subsystem: 'wecom',
          component: 'MessagePipelineService',
          action: 'sendFallbackAlert',
          trigger: 'http',
        },
        scope: {
          scenario,
          contactName,
          managerName: botUserName,
          chatId,
        },
        impact: {
          userMessage,
          fallbackMessage,
          userVisible: true,
          deliveryState: 'fallback_sent',
          requiresHumanIntervention: true,
        },
        diagnostics: {
          error: new Error(fallbackReason),
        },
        routing: receiver ? { atUsers: [receiver] } : { atAll: true },
        dedupe: {
          key: `agent.fallback_required:${scenario}`,
        },
      })
      .catch((alertError) => {
        const alertErrorMessage = toErrorMessage(alertError);
        this.logger.error(`降级告警发送失败: ${alertErrorMessage}`);
      });
  }

  /** Action evidence outranks generic/env fallback prose; it cannot invite blind resubmission. */
  private getActionAwareFallback(error: unknown): string | undefined {
    const evidence = (error as AgentError | null)?.agentMeta?.replayBlockedBy;
    if (!evidence?.length) return undefined;
    const bookingSucceeded = evidence.some(
      (item) =>
        item.toolName === 'duliday_interview_booking' &&
        !item.component &&
        item.status === TOOL_REPLAY_STATUS.SUCCEEDED,
    );
    const invitePending = evidence.some(
      (item) =>
        item.component === 'groupInvite' && UNRESOLVED_TOOL_REPLAY_STATUSES.has(item.status),
    );
    if (bookingSucceeded && invitePending) {
      return '报名已有成功回执，进群邀请的结果还需要核实，先不用重复报名或重复邀请。';
    }
    if (evidence.every((item) => item.status === TOOL_REPLAY_STATUS.SUCCEEDED)) {
      return '刚才的操作已有成功回执，详细情况还需要确认，先不用重复提交。';
    }
    if (evidence.some((item) => item.status === TOOL_REPLAY_STATUS.SUCCEEDED)) {
      return '部分操作已有成功回执，其余还需要确认，先不用重复提交。';
    }
    if (evidence.some((item) => UNRESOLVED_TOOL_REPLAY_STATUSES.has(item.status))) {
      return '刚才的操作结果暂时还不能确认，先不用重复提交，请等核实后的结果。';
    }
    return '这次操作暂时没有执行，请等确认后再处理。';
  }

  private getFallbackMessage(options?: FallbackMessageOptions): string {
    if (options?.customMessage) return options.customMessage;

    const envMessage = this.configService.get<string>('AGENT_FALLBACK_MESSAGE', '');
    if (envMessage) return envMessage;

    if (options?.random === false) return this.defaultFallbackMessages[0];

    const index = Math.floor(Math.random() * this.defaultFallbackMessages.length);
    return this.defaultFallbackMessages[index];
  }

  private async markMessagesAsProcessed(messageIds: string[]): Promise<void> {
    await Promise.all(
      messageIds.map(async (messageId) => {
        await this.deduplicationService.markMessageAsProcessedAsync(messageId).catch((err) => {
          const errorMessage = toErrorMessage(err);
          this.logger.warn(`[请求流水] 去重标记失败 [${messageId}]: ${errorMessage}`);
        });
      }),
    );
  }

  private isAgentError(error: unknown): boolean {
    const agentError = error as AgentError | null;
    return Boolean(agentError?.isAgentError || agentError?.agentMeta);
  }

  private isDeliveryError(error: unknown): error is DeliveryFailureError {
    return error instanceof DeliveryFailureError;
  }

  private getAlertLevelFromError(error: unknown): AlertLevel {
    if (error instanceof HttpException) {
      const status = error.getStatus();
      if (status === HttpStatus.TOO_MANY_REQUESTS) return AlertLevel.WARNING;
    }
    if ((error as AgentError | null)?.agentMeta?.lastCategory === 'rate_limited') {
      return AlertLevel.WARNING;
    }
    return AlertLevel.ERROR;
  }
}
