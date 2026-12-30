import { StrideAdapter } from '@channels/adapters/wecom-stride/stride.adapter';
import { ChannelRouter } from '@channels/gateway/routing/channel-router';
import { withExecutionSignal } from '@infra/utils/execution-signal';
import {
  captureProviderFetch,
  takeModelInvocations,
} from '@observability/context/model-invocations';
import { ReplyDeferredError, type ReplyTurn } from '@biz/reply-execution/reply-execution.types';
import { ReplyWorkflowService } from '@channels/gateway/ingress/reply-workflow.service';
import { InboundMessage } from '@channels/gateway/contracts/inbound-message';
import { ContactType, MessageSource, MessageType } from '@enums/message-callback.enum';
import { CallerKind } from '@enums/agent.enum';
import { ReengagementAnchorService } from '@agent/reengagement/anchor.service';
import type { GeneratorInvokeParams } from '@agent/generator/generator.types';
import type { InboundTurnRequest, SessionRef } from '@agent/runner/agent-runner.types';
import { classifyReviewedOutcome } from '@agent/runner/turn-outcome';
import { STALE_INPUT_SHORT_CIRCUIT } from '@tools/shared/tool-error-types';
import { TurnFinalizer } from '@agent/runner/turn-finalizer';
import type { OutputResolution } from '@shared-types/guardrail.contract';
import { TurnOutcomeInterventionService } from '@agent/runner/turn-outcome-intervention.service';

describe('ReplyWorkflowService', () => {
  const deduplicationService = {
    markMessageAsProcessedAsync: jest.fn(),
  };
  const deliveryService = {
    prepareSegments: (content: string) => [content],
    deliverReply: jest.fn(),
  };
  const runner = {
    invoke: jest.fn(),
    invokeReviewed: jest.fn(),
    invokeReviewedTurn: jest.fn(),
    runInboundTurn: jest.fn(),
    precheckInboundOutcome: jest.fn(),
  };
  // 出站守卫裁决（reply-workflow 读 result.outputDecision）；默认 pass，个别用例改写。
  type OutputDecisionLike = {
    decision: 'pass' | 'observe' | 'repair' | 'replan';
    riskLevel: 'low' | 'medium' | 'high';
    violations: unknown[];
    ruleIds: string[];
    blockedRuleIds: string[];
    reasonCode?: string;
  };
  const passOutputDecision: OutputDecisionLike = {
    decision: 'pass',
    riskLevel: 'low',
    violations: [],
    ruleIds: [],
    blockedRuleIds: [],
  };
  let currentOutputDecision: OutputDecisionLike = passOutputDecision;
  let currentResolution: OutputResolution = { outcome: 'reply' };
  type RunTurnMockParams = InboundTurnRequest;
  const monitoringService = {
    recordSuccess: jest.fn(),
  };
  const wecomObservability = {
    hasTrace: jest.fn(),
    startRequestTrace: jest.fn(),
    mergePrepTimingsFromSources: jest.fn(),
    updateDispatch: jest.fn(),
    markWorkerStart: jest.fn(),
    markAiStart: jest.fn(),
    recordAgentRequest: jest.fn(),
    recordAgentResult: jest.fn(),
    updateRequestMessages: jest.fn(),
    markAiEnd: jest.fn(),
    markReplySkipped: jest.fn(),
    buildSuccessMetadata: jest.fn(),
    buildMergedRequestContent: jest.fn(),
  };
  const runtimeConfig = {
    resolveWecomChatModelSelection: jest.fn(),
    getMergeDelayMs: jest.fn(),
  };
  const processingFailureService = {
    inferErrorType: jest.fn(),
    handleProcessingError: jest.fn(),
    sendFallbackAlert: jest.fn(),
  };
  const simpleMergeService = {
    addMessage: jest.fn().mockResolvedValue(undefined),
    claimPendingSnapshot: jest.fn(),
    ackPendingMessageIds: jest.fn(),
  };
  const imageDescription = {
    describeAndUpdateAsync: jest.fn(),
    awaitVision: jest.fn().mockResolvedValue(undefined),
  };
  // 默认全链纯文本（预描述路径）：图片记忆兜底不触发，既有用例行为不变。
  const llm = {
    supportsVisionInput: jest.fn().mockResolvedValue(false),
  };
  const imageBrandBackfill = {
    detectMissingImages: jest.fn().mockReturnValue([]),
    scheduleBackfill: jest.fn(),
  };
  const opsEventsRecorder = {
    recordEvent: jest.fn(),
    recordEventDetailed: jest.fn(),
    recordOpeningDurably: jest.fn(),
    recordEventDurably: jest.fn(),
  };
  const interventionService = {
    dispatch: jest.fn(),
  };
  const handoffRecorder = {
    record: jest.fn(),
  };
  const followUpScheduler = {
    scheduleFollowUp: jest.fn(),
    scheduleBookingResolution: jest.fn(),
    removePendingJob: jest.fn(),
    removeSupersededPendingJobs: jest.fn(),
    stopPendingJobsForSessionScenario: jest.fn(),
  };
  const session = {
    getSessionState: jest.fn().mockResolvedValue({}),
    applyReplyJobProjection: jest.fn().mockResolvedValue(undefined),
    saveTerminalState: jest.fn(),
    recordCandidateActivity: jest.fn(),
    recordCandidateMessagesProcessed: jest.fn(),
  };
  const alertNotifier = {
    sendSimpleAlert: jest.fn().mockResolvedValue(true),
  };
  const botService = {
    resolveBotUserIdByImBotId: jest.fn(),
  };
  const oobReconcile = { reconcileAfterTurn: jest.fn() };

  const replyTurns = {
    withGenerationLease: jest.fn((_turn, _owned, work: () => Promise<void>) => work()),
    recordFailure: jest.fn().mockResolvedValue(undefined),
    open: jest.fn(),
    settle: jest.fn(),
    acked: jest.fn(),
    saveEffects: jest.fn(),
    completeProjection: jest.fn(),
    interrupt: jest.fn(),
    assertInputActive: jest.fn(),
  };
  const groupCredentials = { resolveForRecovery: jest.fn() };
  const config = { get: jest.fn() };
  let service: ReplyWorkflowService;
  let reengagementAnchors: ReengagementAnchorService;

  beforeEach(() => {
    jest.clearAllMocks();
    replyTurns.open.mockReset().mockResolvedValue(undefined);
    replyTurns.settle
      .mockReset()
      .mockImplementation(async (turn: ReplyTurn) => ({ ...turn, status: 'settled' }));
    replyTurns.interrupt
      .mockReset()
      .mockImplementation(async (turn: ReplyTurn) => ({ ...turn, status: 'settled' }));
    replyTurns.saveEffects
      .mockReset()
      .mockImplementation(async (turn: ReplyTurn, effects: object) => ({
        ...turn,
        projectionStatus: 'pending',
        recovery: { ...turn.recovery, effects },
      }));
    replyTurns.completeProjection.mockReset().mockResolvedValue(undefined);
    replyTurns.assertInputActive.mockReset().mockResolvedValue(undefined);
    replyTurns.acked.mockReset().mockResolvedValue(undefined);
    groupCredentials.resolveForRecovery.mockReset().mockResolvedValue({
      token: 'current-group-token',
      groupId: 'group-original',
    });
    config.get.mockReset().mockReturnValue('current-enterprise-token');
    simpleMergeService.ackPendingMessageIds.mockReset().mockResolvedValue(undefined);
    oobReconcile.reconcileAfterTurn.mockReset().mockResolvedValue(undefined);
    // invokeReviewedTurn 委托给 invoke（保留既有 runner.invoke 断言），并叠加统一 outcome/finalizer。
    currentOutputDecision = passOutputDecision;
    currentResolution = { outcome: 'reply' };
    runner.invokeReviewed.mockImplementation(async (params: GeneratorInvokeParams) => {
      const raw = await runner.invoke(params);
      return {
        ...raw,
        outputDecision: raw.outputDecision ?? currentOutputDecision,
        resolution: raw.resolution ?? {
          ...currentResolution,
          reasonCode: currentResolution.reasonCode ?? currentOutputDecision.reasonCode,
        },
        revised: raw.revised ?? false,
      };
    });
    type ReviewedTurnMockParams = {
      invoke: GeneratorInvokeParams;
      sessionRef: SessionRef;
      messageId?: string;
      onTurnEndError?: (error: unknown) => void;
    };
    runner.invokeReviewedTurn.mockImplementation(async (params: ReviewedTurnMockParams) => {
      const raw = await runner.invoke(params.invoke);
      const reviewed = {
        ...raw,
        outputDecision: raw.outputDecision ?? currentOutputDecision,
        resolution: raw.resolution ?? {
          ...currentResolution,
          reasonCode: currentResolution.reasonCode ?? currentOutputDecision.reasonCode,
        },
        revised: raw.revised ?? false,
      };
      const outcome =
        raw.outcome ?? classifyReviewedOutcome(reviewed, params.sessionRef, params.messageId);
      return {
        ...reviewed,
        runTurnEnd: undefined,
        outcome: { ...outcome, runTurnEnd: undefined },
        turnFinalizer:
          raw.turnFinalizer ?? TurnFinalizer.from(raw.runTurnEnd, params.onTurnEndError),
      };
    });
    runner.runInboundTurn.mockImplementation(async (req: RunTurnMockParams) => {
      const invokeParams: GeneratorInvokeParams = {
        callerKind: req.context?.callerKind ?? CallerKind.WECOM,
        userId: req.sessionRef.userId,
        corpId: req.sessionRef.corpId,
        sessionId: req.sessionRef.sessionId,
        messageId: req.context?.messageId,
        toolCallCounts: req.context?.toolCallCounts,
        messages: [
          {
            role: 'user',
            content: req.input.text,
            imageUrls: req.input.images,
            imageMessageIds: req.context?.imageMessageIds,
          },
        ],
        toolMode: req.toolMode ?? 'scenario',
        scenario: req.context?.scenario,
        imageUrls: req.input.images,
        imageMessageIds: req.context?.imageMessageIds,
        visualMessageTypes: req.context?.visualMessageTypes,
        contactName: req.context?.contactName,
        botImId: req.context?.botImId,
        botUserId: req.context?.botUserId,
        groupId: req.context?.groupId,
        externalUserId: req.context?.externalUserId,
        token: req.context?.token,
        imContactId: req.context?.imContactId,
        imRoomId: req.context?.imRoomId,
        apiType: req.context?.apiType,
        modelId: req.modelId,
        thinking: req.context?.thinking,
        shortTermEndTimeInclusive: req.context?.shortTermEndTimeInclusive,
        currentInputIds: req.context?.currentInputIds,
        hasNewerUserInput: req.context?.hasNewerUserInput,
        onPreparedRequest: req.context?.onPreparedRequest,
      };
      const raw = await runner.invoke(invokeParams);
      const reviewed = {
        ...raw,
        outputDecision: raw.outputDecision ?? currentOutputDecision,
        resolution: raw.resolution ?? {
          ...currentResolution,
          reasonCode: currentResolution.reasonCode ?? currentOutputDecision.reasonCode,
        },
        revised: raw.revised ?? false,
      };
      const outcome =
        raw.outcome ?? classifyReviewedOutcome(reviewed, req.sessionRef, req.context?.messageId);
      return outcome;
    });
    deduplicationService.markMessageAsProcessedAsync.mockResolvedValue(undefined);
    deliveryService.deliverReply.mockResolvedValue({
      success: true,
      segmentCount: 1,
      failedSegments: 0,
      totalTime: 120,
    });
    runner.invoke.mockResolvedValue({
      text: '我来帮你看一下',
      reasoning: 'checked',
      responseMessages: [
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'checked' },
            { type: 'text', text: '我来帮你看一下' },
          ],
        },
      ],
      usage: {
        inputTokens: 10,
        outputTokens: 20,
        totalTokens: 30,
      },
    });
    wecomObservability.hasTrace.mockResolvedValue(false);
    wecomObservability.startRequestTrace.mockResolvedValue(undefined);
    wecomObservability.mergePrepTimingsFromSources.mockResolvedValue(undefined);
    wecomObservability.updateDispatch.mockResolvedValue(undefined);
    wecomObservability.markWorkerStart.mockResolvedValue(undefined);
    wecomObservability.markAiStart.mockResolvedValue(undefined);
    wecomObservability.recordAgentRequest.mockResolvedValue(undefined);
    wecomObservability.recordAgentResult.mockResolvedValue(undefined);
    wecomObservability.updateRequestMessages.mockResolvedValue(undefined);
    wecomObservability.markAiEnd.mockResolvedValue(undefined);
    wecomObservability.markReplySkipped.mockResolvedValue(undefined);
    wecomObservability.buildSuccessMetadata.mockResolvedValue({ ok: true });
    wecomObservability.buildMergedRequestContent.mockImplementation((messages: InboundMessage[]) =>
      messages
        .map((m) => {
          const payload = m.payload as { text?: string; pureText?: string } | undefined;
          return payload?.pureText ?? payload?.text ?? '';
        })
        .join('\n'),
    );
    simpleMergeService.claimPendingSnapshot.mockResolvedValue({
      messages: [],

      batchId: '',
    });
    runtimeConfig.resolveWecomChatModelSelection.mockResolvedValue({
      overrideModelId: 'gpt-runtime',
      thinkingMode: 'deep',
      thinking: {
        type: 'enabled',
        budgetTokens: 4000,
      },
    });
    runtimeConfig.getMergeDelayMs.mockReturnValue(3500);
    llm.supportsVisionInput.mockResolvedValue(false);
    processingFailureService.inferErrorType.mockReturnValue('message');
    processingFailureService.handleProcessingError.mockResolvedValue(undefined);
    runner.precheckInboundOutcome.mockResolvedValue(null);

    opsEventsRecorder.recordEvent.mockResolvedValue(true);
    opsEventsRecorder.recordEventDetailed.mockResolvedValue('inserted');
    opsEventsRecorder.recordOpeningDurably.mockResolvedValue(true);
    opsEventsRecorder.recordEventDurably.mockResolvedValue(undefined);
    followUpScheduler.scheduleFollowUp.mockResolvedValue({ scheduled: true });
    followUpScheduler.scheduleBookingResolution.mockResolvedValue({ scheduled: true });
    followUpScheduler.removePendingJob.mockResolvedValue(true);
    followUpScheduler.removeSupersededPendingJobs.mockResolvedValue(1);
    followUpScheduler.stopPendingJobsForSessionScenario.mockResolvedValue({ stopped: 1 });
    session.saveTerminalState.mockResolvedValue(undefined);
    session.recordCandidateActivity.mockResolvedValue(undefined);
    session.recordCandidateMessagesProcessed.mockResolvedValue(undefined);
    interventionService.dispatch.mockResolvedValue({
      dispatched: true,
      paused: true,
      alerted: true,
    });
    handoffRecorder.record.mockResolvedValue('inserted');
    botService.resolveBotUserIdByImBotId.mockResolvedValue(null);

    reengagementAnchors = new ReengagementAnchorService(
      followUpScheduler as never,
      session as never,
    );
    const outcomeInterventions = new TurnOutcomeInterventionService(
      interventionService as never,
      handoffRecorder as never,
    );

    const stride = new StrideAdapter({} as never, groupCredentials as never, config as never);
    service = new ReplyWorkflowService(
      deduplicationService as never,
      deliveryService as never,
      runner as never,
      monitoringService as never,
      wecomObservability as never,
      runtimeConfig as never,
      processingFailureService as never,
      simpleMergeService as never,
      imageDescription as never,
      opsEventsRecorder as never,
      outcomeInterventions as never,
      followUpScheduler as never,
      reengagementAnchors,
      alertNotifier as never,
      imageBrandBackfill as never,
      session as never,
      llm as never,
      botService as never,
      oobReconcile as never,
      new ChannelRouter([stride], stride.connectionId),
      replyTurns as never,
    );
  });

  function persistedTurn(status: ReplyTurn['status'] = 'preparing'): ReplyTurn {
    return {
      deliveryPolicy: 'single_pass',
      corpId: 'corp-1',
      accountId: 'im-bot-1',
      chatId: 'chat-1',
      logicalTurnId: 'stable-turn',
      inputIds: ['msg-1'],
      inputOccurredAt: new Date().toISOString(),
      mode: 'execute',
      status,
      owner: 'owner',
      fence: 1,
      projectionStatus: 'complete',
      recovery: { primary: createMessage({ token: undefined }) },
    };
  }
  function persistedGroupTurn(status: ReplyTurn['status'] = 'preparing'): ReplyTurn {
    return {
      ...persistedTurn(status),
      corpId: 'group_callback_org',
      recovery: {
        primary: createMessage({
          orgId: 'group_callback_org',
          _apiType: 'group',
          groupId: 'group-original',
          token: undefined,
        }),
      },
    };
  }
  it('stops replay when the incoming connection differs from the saved one', async () => {
    const turn = persistedTurn();
    replyTurns.open.mockResolvedValue(turn);
    await service.processSingleMessage(createMessage({ connectionId: 'another-connection' }));
    expect(runner.runInboundTurn).not.toHaveBeenCalled();
    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
    expect(simpleMergeService.ackPendingMessageIds).not.toHaveBeenCalled();
  });

  it.each(['direct', 'merged'])('blocks a moved group through %s ingress', async (path) => {
    const turn = persistedGroupTurn();
    replyTurns.open.mockResolvedValue(turn);
    const replay = createMessage({
      orgId: turn.corpId,
      _apiType: 'group',
      groupId: 'group-moved',
      token: 'moved-token',
    });
    if (path === 'direct') await service.processSingleMessage(replay);
    else await service.processMergedMessages([replay], 'moved-group-batch');
    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
    expect(runner.runInboundTurn).not.toHaveBeenCalled();
    expect(simpleMergeService.ackPendingMessageIds).not.toHaveBeenCalled();
    expect(groupCredentials.resolveForRecovery).not.toHaveBeenCalled();
  });
  it.each(['missing-group', 'moved-directory', 'directory-failure'])(
    'defers input when %s prevents group route verification',
    async (failure) => {
      const turn = persistedGroupTurn();
      const primary = turn.recovery.primary as InboundMessage;
      if (failure === 'missing-group') primary.groupId = undefined;
      replyTurns.open.mockResolvedValue(turn);
      if (failure === 'directory-failure')
        groupCredentials.resolveForRecovery.mockRejectedValue(new Error('directory unavailable'));
      else groupCredentials.resolveForRecovery.mockResolvedValue(null);
      await service.processSingleMessage({ ...primary, token: 'old-token' });
      expect(groupCredentials.resolveForRecovery).toHaveBeenCalledWith({
        corpId: turn.corpId,
        accountId: turn.accountId,
        groupId: primary.groupId,
      });
      expect(deliveryService.deliverReply).not.toHaveBeenCalled();
      expect(runner.runInboundTurn).not.toHaveBeenCalled();
      expect(replyTurns.acked).not.toHaveBeenCalled();
    },
  );
  it('uses the bound group and current directory token for a live input', async () => {
    const turn = persistedGroupTurn();
    replyTurns.open.mockResolvedValue(turn);
    await service.processSingleMessage({
      ...(turn.recovery.primary as InboundMessage),
      groupId: undefined,
      token: 'unverified-callback-token',
    });
    expect(runner.runInboundTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          groupId: 'group-original',
          token: 'current-group-token',
        }),
      }),
    );
    expect(deliveryService.deliverReply).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ groupId: 'group-original', token: 'current-group-token' }),
      true,
    );
    expect(replyTurns.acked).toHaveBeenCalledTimes(1);
  });
  it.each([undefined, 'wrong-token'])(
    'does not authenticate enterprise input with missing/forged credentials %s',
    async (token) => {
      replyTurns.open.mockResolvedValue(persistedTurn());
      if (!token) config.get.mockReturnValue(undefined);
      await service.processSingleMessage(createMessage({ token }));
      expect(runner.runInboundTurn).not.toHaveBeenCalled();
      expect(deliveryService.deliverReply).not.toHaveBeenCalled();
      expect(processingFailureService.handleProcessingError).not.toHaveBeenCalled();
      expect(replyTurns.acked).not.toHaveBeenCalled();
    },
  );
  it.each(['settled', 'acked'] as const)(
    'repairs %s ACK without a credential or directory lookup',
    async (status) => {
      replyTurns.open.mockResolvedValue(persistedGroupTurn(status));
      groupCredentials.resolveForRecovery.mockRejectedValue(new Error('directory unavailable'));
      config.get.mockReturnValue(undefined);
      await service.processSingleMessage(createMessage({ groupId: 'group-moved' }));
      expect(replyTurns.acked).toHaveBeenCalledTimes(1);
      expect(groupCredentials.resolveForRecovery).not.toHaveBeenCalled();
      expect(config.get).not.toHaveBeenCalled();
      expect(deliveryService.deliverReply).not.toHaveBeenCalled();
      expect(runner.runInboundTurn).not.toHaveBeenCalled();
    },
  );
  it('repairs only original membership when a retry contains an old and a new input', async () => {
    const turn = { ...persistedTurn('settled'), inputIds: ['msg-1', 'msg-2'] };
    replyTurns.open.mockResolvedValue(turn);
    await service.processMergedMessages(
      [createMessage({ messageId: 'msg-2' }), createMessage({ messageId: 'new-input' })],
      'retry',
    );
    expect(simpleMergeService.ackPendingMessageIds).toHaveBeenCalledWith('chat-1', [
      'msg-1',
      'msg-2',
    ]);
    expect(deduplicationService.markMessageAsProcessedAsync).not.toHaveBeenCalledWith('new-input');
    expect(runner.runInboundTurn).not.toHaveBeenCalled();
    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
  });
  it.each([['msg-2'], ['msg-2', 'new-input'], ['unrelated']])(
    'never synthesizes missing live input from recovery identity: %j',
    async (...ids) => {
      replyTurns.open.mockResolvedValue({ ...persistedTurn(), inputIds: ['msg-1', 'msg-2'] });
      await service.processMergedMessages(
        ids.map((messageId) => createMessage({ messageId })),
        'mismatch',
      );
      expect(runner.runInboundTurn).not.toHaveBeenCalled();
      expect(deliveryService.deliverReply).not.toHaveBeenCalled();
      expect(simpleMergeService.ackPendingMessageIds).not.toHaveBeenCalled();
    },
  );
  it('retains the settled input until local dedup acknowledgement succeeds', async () => {
    replyTurns.open.mockResolvedValue(persistedTurn('settled'));
    deduplicationService.markMessageAsProcessedAsync.mockRejectedValueOnce(new Error('redis down'));
    await service.processSingleMessage(createMessage());
    expect(replyTurns.acked).not.toHaveBeenCalled();
    await service.processSingleMessage(createMessage());
    expect(replyTurns.acked).toHaveBeenCalledTimes(1);
    expect(runner.runInboundTurn).not.toHaveBeenCalled();
    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
  });
  it('background completion never calls the model or sender', async () => {
    const turn = persistedTurn('settled');
    await service.resumeInputCompletion(turn);
    await service.resumeInputCompletion(turn);
    expect(replyTurns.acked).toHaveBeenCalledTimes(2);
    expect(runner.runInboundTurn).not.toHaveBeenCalled();
    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
  });
  it('retries the original opening before acknowledging its input when follow-up admission fails', async () => {
    const turn = persistedTurn('settled');
    turn.deliveryResult = { outcome: 'complete', accepted: 1, total: 1 };
    turn.recovery.effects = {
      toolCalls: [],
      context: {
        corpId: turn.corpId,
        chatId: turn.chatId,
        userId: 'contact-1',
        logicalTurnId: turn.logicalTurnId,
        traceId: turn.logicalTurnId,
        inputOccurredAt: turn.inputOccurredAt,
        isGroupChat: false,
      },
      deliveredReply: {
        anchors: { collectionContinued: false, presentedJobIds: [], asksForLocation: true },
      },
    };
    followUpScheduler.scheduleFollowUp.mockResolvedValueOnce({
      scheduled: false,
      reason: 'enqueue_error',
    });
    await expect(service.resumeInputCompletion(turn)).rejects.toThrow('ack_repair_pending');
    expect(simpleMergeService.ackPendingMessageIds).not.toHaveBeenCalled();
    await service.resumeInputCompletion(turn);
    expect(opsEventsRecorder.recordOpeningDurably).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: 'chat-1:opening',
        occurredAt: turn.inputOccurredAt,
      }),
      turn.logicalTurnId,
      undefined,
    );
    expect(
      followUpScheduler.scheduleFollowUp.mock.calls.map(([input]) => [
        input.scenarioCode,
        input.anchorEventId,
        input.anchorAt,
      ]),
    ).toEqual([
      ['opening_no_reply', 'opening', Date.parse(turn.inputOccurredAt)],
      ['opening_no_reply', 'opening', Date.parse(turn.inputOccurredAt)],
    ]);
    expect(replyTurns.acked).toHaveBeenCalledWith(turn, false, true);
    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
  });

  it('persists turn corpId in saveEffects while keeping memoryCorpId for session and reengagement', async () => {
    const turnCorpId = 'wwa2b1b2411ee5288f';
    const memoryCorpId = '68d368d1fa2192479454c295';
    const inbound = createMessage({
      orgId: turnCorpId,
      memoryCorpId,
      token: 'current-enterprise-token',
    });
    const turn: ReplyTurn = {
      ...persistedTurn('preparing'),
      corpId: turnCorpId,
      projectionStatus: 'none',
      recovery: { primary: { ...inbound, token: undefined } },
    };
    replyTurns.open.mockResolvedValueOnce(turn);
    replyTurns.saveEffects.mockImplementationOnce(
      async (current: ReplyTurn, effects: object, segments?: string[]) => ({
        ...current,
        projectionStatus: 'pending',
        recovery: { ...current.recovery, effects, replySegments: segments },
      }),
    );
    replyTurns.settle.mockImplementationOnce(async (current: ReplyTurn) => ({
      ...current,
      status: 'settled',
      deliveryResult: { outcome: 'complete', accepted: 1, total: 1 },
    }));

    await service.processSingleMessage(inbound);

    expect(replyTurns.open).toHaveBeenCalledWith(
      expect.objectContaining({ corpId: turnCorpId }),
      ['msg-1'],
      expect.any(String),
      expect.any(Object),
    );
    expect(runner.runInboundTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionRef: expect.objectContaining({ corpId: memoryCorpId }),
      }),
    );
    expect(replyTurns.saveEffects).toHaveBeenCalledWith(
      turn,
      expect.objectContaining({
        context: expect.objectContaining({
          corpId: turnCorpId,
          memoryCorpId,
        }),
      }),
      ['我来帮你看一下'],
      expect.any(Object),
    );
    expect(session.getSessionState).toHaveBeenCalledWith(memoryCorpId, 'im-contact-1', 'chat-1');
    expect(opsEventsRecorder.recordOpeningDurably).toHaveBeenCalledWith(
      expect.objectContaining({ corpId: memoryCorpId }),
      turn.logicalTurnId,
      undefined,
    );
    expect(followUpScheduler.scheduleFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionRef: expect.objectContaining({ corpId: memoryCorpId }),
      }),
    );
    expect(session.recordCandidateMessagesProcessed).toHaveBeenCalledWith(
      memoryCorpId,
      'im-contact-1',
      'chat-1',
      expect.any(Date),
    );
    expect(replyTurns.acked).toHaveBeenCalledTimes(1);
  });

  it('uses memoryCorpId when recovering pending tool and delivered-reply effects', async () => {
    const turnCorpId = 'wwa2b1b2411ee5288f';
    const memoryCorpId = '68d368d1fa2192479454c295';
    const turn: ReplyTurn = {
      ...persistedTurn('settled'),
      corpId: turnCorpId,
      projectionStatus: 'pending',
      deliveryResult: { outcome: 'complete', accepted: 1, total: 1 },
      recovery: {
        primary: createMessage({ orgId: turnCorpId, memoryCorpId, token: undefined }),
        effects: {
          toolCalls: [
            {
              toolName: 'duliday_interview_booking',
              args: {},
              result: { success: true, workOrderId: 99 },
            },
          ],
          context: {
            corpId: turnCorpId,
            memoryCorpId,
            chatId: 'chat-1',
            userId: 'contact-1',
            logicalTurnId: 'stable-turn',
            traceId: 'stable-turn',
            inputOccurredAt: '2026-12-30T02:50:00.000Z',
            isGroupChat: false,
          },
          deliveredReply: {
            anchors: { collectionContinued: false, presentedJobIds: [], asksForLocation: true },
            jobs: {
              jobs: [],
              prefixes: [{ presented: [101], focus: null }],
              presentationRound: 1,
            },
            lastInputAt: '2026-12-30T02:50:00.000Z',
          },
        },
      },
    };

    await service.resumeInputCompletion(turn);

    expect(session.saveTerminalState).toHaveBeenCalledWith(
      memoryCorpId,
      'contact-1',
      'chat-1',
      'booked',
    );
    expect(followUpScheduler.scheduleBookingResolution).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionRef: expect.objectContaining({ corpId: memoryCorpId }),
        workOrderId: 99,
      }),
    );
    expect(opsEventsRecorder.recordOpeningDurably).toHaveBeenCalledWith(
      expect.objectContaining({ corpId: memoryCorpId }),
      turn.logicalTurnId,
      undefined,
    );
    expect(session.applyReplyJobProjection).toHaveBeenCalledWith(
      memoryCorpId,
      'contact-1',
      'chat-1',
      expect.any(Object),
      1,
    );
    expect(session.recordCandidateMessagesProcessed).toHaveBeenCalledWith(
      memoryCorpId,
      'contact-1',
      'chat-1',
      new Date('2026-12-30T02:50:00.000Z'),
    );
    expect(replyTurns.completeProjection).toHaveBeenCalledWith(turn);
    expect(replyTurns.acked).toHaveBeenCalledWith(turn, false, true);
  });

  it('keeps unconfirmed business effects pending without ACK', async () => {
    await expect(
      service.resumeInputCompletion({ ...persistedTurn('settled'), projectionStatus: 'none' }),
    ).rejects.toThrow('ack_repair_pending');
    expect(simpleMergeService.ackPendingMessageIds).not.toHaveBeenCalled();
    expect(replyTurns.acked).not.toHaveBeenCalled();
  });
  it('blocks generation and fallback when membership cannot be confirmed', async () => {
    replyTurns.open.mockRejectedValue(new ReplyDeferredError('membership_unconfirmed'));
    await service.processSingleMessage(createMessage());
    expect(runner.runInboundTurn).not.toHaveBeenCalled();
    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
    expect(processingFailureService.handleProcessingError).not.toHaveBeenCalled();
    await expect(service.processMergedMessages([createMessage()], 'blocked-batch')).resolves.toBe(
      'deferred',
    );
    expect(wecomObservability.startRequestTrace).not.toHaveBeenCalled();
  });
  it.each(['late result', 'vision error'])(
    'defers on lease loss without a new generation, send, fallback or ACK (%s)',
    async (outcome) => {
      const owner = new AbortController();
      replyTurns.open.mockResolvedValueOnce(persistedTurn());
      replyTurns.withGenerationLease.mockImplementationOnce((_turn, _owned, work) =>
        withExecutionSignal(owner.signal, work),
      );
      const run = runner.runInboundTurn.getMockImplementation()!;
      runner.runInboundTurn.mockImplementationOnce(async (...args) => {
        owner.abort(new ReplyDeferredError('renew_not_confirmed'));
        if (outcome === 'vision error') throw new Error('vision provider failed');
        return run(...args);
      });
      const message = createMessage({
        token: 'current-enterprise-token',
        messageType: MessageType.IMAGE,
        payload: { imageUrl: 'https://example.com/job-card.jpg' },
      });
      await expect(service.processMergedMessages([message], 'lease-lost')).resolves.toBe(
        'deferred',
      );
      expect(runner.runInboundTurn).toHaveBeenCalledTimes(1);
      expect(imageDescription.describeAndUpdateAsync).not.toHaveBeenCalled();
      expect(deliveryService.deliverReply).not.toHaveBeenCalled();
      expect(processingFailureService.handleProcessingError).not.toHaveBeenCalled();
      expect(simpleMergeService.ackPendingMessageIds).not.toHaveBeenCalled();
      expect(replyTurns.acked).not.toHaveBeenCalled();
    },
  );

  it('stops ACK repair when its lease is lost after pending removal', async () => {
    const turn = persistedTurn('settled');
    const owned = jest.fn().mockResolvedValue(undefined);
    simpleMergeService.ackPendingMessageIds.mockImplementationOnce(async () => {
      owned.mockRejectedValue(new ReplyDeferredError('lease_lost'));
    });
    await expect(service.resumeInputCompletion(turn, owned)).rejects.toThrow('ack_repair_pending');
    expect(simpleMergeService.ackPendingMessageIds).toHaveBeenCalledWith('chat-1', turn.inputIds);
    expect(deduplicationService.markMessageAsProcessedAsync).not.toHaveBeenCalled();
    expect(replyTurns.acked).not.toHaveBeenCalled();
  });

  it.each(['direct', 'merged'])(
    'records the actual reply request under the %s processing ID',
    async (route) => {
      const send = captureProviderFetch('qwen', async () => new Response('raw vendor'));
      const run = runner.runInboundTurn.getMockImplementation()!;
      runner.runInboundTurn.mockImplementationOnce(async (...args) => {
        await (await send('https://model.invalid', { method: 'POST', body: 'raw request' })).text();
        return run(...args);
      });
      const captured = jest.fn();
      monitoringService.recordSuccess.mockImplementationOnce((id: string) =>
        captured(id, takeModelInvocations(id)),
      );
      const message = createMessage();
      if (route === 'direct') await service.processSingleMessage(message);
      else await service.processMergedMessages([message], 'batch-fixture');
      expect(captured).toHaveBeenCalledWith(
        route === 'direct' ? message.messageId : 'batch-fixture',
        [expect.objectContaining({ responseBody: Buffer.from('raw vendor').toString('base64') })],
      );
    },
  );

  it('should execute the direct reply workflow and mark the message as processed', async () => {
    const message = createMessage();

    await service.processSingleMessage(message);

    expect(wecomObservability.startRequestTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: 'msg-1',
        content: '你好',
      }),
    );
    expect(runner.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'chat-1',
        userId: 'im-contact-1',
        corpId: 'corp-1',
        externalUserId: 'external-user-1',
        modelId: 'gpt-runtime',
        shortTermEndTimeInclusive: 1713168000000,
        thinking: {
          type: 'enabled',
          budgetTokens: 4000,
        },
      }),
    );
    expect(deliveryService.deliverReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: '我来帮你看一下',
      }),
      expect.objectContaining({
        chatId: 'chat-1',
        messageId: 'msg-1',
      }),
      true,
    );
    expect(wecomObservability.recordAgentResult).toHaveBeenCalledWith(
      'msg-1',
      expect.objectContaining({
        responseMessages: [
          expect.objectContaining({
            role: 'assistant',
          }),
        ],
      }),
    );
    expect(monitoringService.recordSuccess).toHaveBeenCalledWith('msg-1', { ok: true });
    expect(deduplicationService.markMessageAsProcessedAsync).toHaveBeenCalledWith('msg-1');
  });

  it('advances the processed-candidate watermark with the message callback timestamp on success', async () => {
    await service.processSingleMessage(createMessage());
    await flush();

    expect(session.recordCandidateMessagesProcessed).toHaveBeenCalledWith(
      'corp-1',
      'im-contact-1',
      'chat-1',
      new Date(1713168000000),
    );
  });

  it('does not advance the processed-candidate watermark for group chats', async () => {
    await service.processSingleMessage(createMessage({ imRoomId: 'room-1' }));
    await flush();

    expect(session.recordCandidateMessagesProcessed).not.toHaveBeenCalled();
  });

  it('does not freeze callback token or api type into reengagement identities', async () => {
    await service.processSingleMessage(createMessage({ token: 'enterprise-callback-token' }));
    await flush();

    const openingCall = followUpScheduler.scheduleFollowUp.mock.calls.find(
      ([input]) => input.scenarioCode === 'opening_no_reply',
    );
    expect(openingCall?.[0].channelIdentity).toEqual(
      expect.objectContaining({
        botImId: 'im-bot-1',
        imContactId: 'im-contact-1',
      }),
    );
    expect(openingCall?.[0].channelIdentity).not.toHaveProperty('token');
    expect(openingCall?.[0].channelIdentity).not.toHaveProperty('apiType');
  });

  it('should pass image urls to Agent directly without pre-describing on successful multimodal path', async () => {
    const message = createMessage({
      messageType: MessageType.IMAGE,
      payload: {
        imageUrl: 'https://example.com/job-card.jpg',
        artworkUrl: 'https://example.com/original-job-card.jpg',
      },
    });

    await service.processSingleMessage(message);

    expect(runner.invoke).toHaveBeenCalledTimes(1);
    expect(runner.invoke.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        imageUrls: ['https://example.com/original-job-card.jpg'],
        imageMessageIds: ['msg-1'],
        messages: [
          expect.objectContaining({
            role: 'user',
            content: '[图片消息]',
            imageUrls: ['https://example.com/original-job-card.jpg'],
            imageMessageIds: ['msg-1'],
          }),
        ],
      }),
    );
    expect(imageDescription.describeAndUpdateAsync).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'executing', 'blocked', 'succeeded'])(
    'does not image-fallback after %s action evidence',
    async (status) => {
      const error = Object.assign(new Error('provider timeout after tool'), {
        agentMeta: {
          replayBlockedBy: [{ toolName: 'send_store_location', toolCallId: 't1', status }],
        },
      });
      runner.invoke.mockRejectedValueOnce(error);
      await service.processSingleMessage(
        createMessage({
          messageType: MessageType.IMAGE,
          payload: { imageUrl: 'https://example.com/job-card.jpg' },
        }),
      );
      expect(runner.invoke).toHaveBeenCalledTimes(1);
      expect(imageDescription.describeAndUpdateAsync).not.toHaveBeenCalled();
    },
  );

  it('retains action evidence when empty response and telemetry both fail after successful location send', async () => {
    runner.invoke.mockResolvedValueOnce({
      text: '',
      responseMessages: [],
      toolCalls: [
        {
          toolName: 'send_store_location',
          args: {},
          result: { actionStatus: 'succeeded', localSync: 'pending' },
        },
      ],
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    wecomObservability.markAiEnd.mockRejectedValueOnce(new Error('telemetry offline'));
    await service.processSingleMessage(
      createMessage({
        messageType: MessageType.IMAGE,
        payload: { imageUrl: 'https://example.com/job-card.jpg' },
      }),
    );
    expect(runner.invoke).toHaveBeenCalledTimes(1);
    expect(imageDescription.describeAndUpdateAsync).not.toHaveBeenCalled();
  });

  it('should describe images and retry text-only when multimodal Agent call fails', async () => {
    const message = createMessage({
      messageType: MessageType.IMAGE,
      payload: {
        imageUrl: 'https://example.com/job-card.jpg',
        artworkUrl: 'https://example.com/original-job-card.jpg',
      },
    });
    runner.invoke.mockRejectedValueOnce(new Error('vision provider failed')).mockResolvedValueOnce({
      text: '文本兼容重跑成功',
      reasoning: undefined,
      responseMessages: [],
      usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
    });

    const caption = captureProviderFetch('qwen', async () => new Response('image description'));
    let imageReady: Promise<string>;
    imageDescription.describeAndUpdateAsync.mockImplementationOnce(() => {
      imageReady = caption('https://model.invalid', {
        method: 'POST',
        body: 'vision request',
      }).then((r) => r.text());
    });
    imageDescription.awaitVision.mockImplementationOnce(async () => {
      await imageReady;
    });
    const captured = jest.fn();
    monitoringService.recordSuccess.mockImplementationOnce((id: string) =>
      captured(takeModelInvocations(id)),
    );

    await service.processSingleMessage(message);

    expect(captured).toHaveBeenCalledWith([
      expect.objectContaining({
        requestBody: Buffer.from('vision request').toString('base64'),
        complete: true,
      }),
    ]);
    expect(imageDescription.describeAndUpdateAsync).toHaveBeenCalledWith(
      'msg-1',
      'https://example.com/original-job-card.jpg',
      MessageType.IMAGE,
    );
    expect(imageDescription.awaitVision).toHaveBeenCalledWith(['msg-1'], 15_000);
    expect(runner.invoke).toHaveBeenCalledTimes(2);
    const [[first], [fallback]] = runner.invoke.mock.calls;
    expect(first.toolCallCounts).toBeInstanceOf(Map);
    expect(fallback.toolCallCounts).toBe(first.toolCallCounts);
    expect(runner.invoke.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        imageUrls: ['https://example.com/original-job-card.jpg'],
        imageMessageIds: ['msg-1'],
      }),
    );
    expect(runner.invoke.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        imageUrls: undefined,
        imageMessageIds: undefined,
        visualMessageTypes: undefined,
      }),
    );
    expect(deliveryService.deliverReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: '文本兼容重跑成功' }),
      expect.anything(),
      true,
    );
  });

  it('should persist empty Agent telemetry before delegating failure handling', async () => {
    const agentSteps = [
      {
        stepIndex: 0,
        reasoning: '工具执行后没有最终文本',
        toolCalls: [
          {
            toolName: 'duliday_interview_precheck',
            args: { jobId: 522935, requestedDate: 'today' },
            result: { success: true },
            status: 'unknown',
          },
        ],
        finishReason: 'stop',
      },
    ];
    runner.invoke.mockResolvedValueOnce({
      text: '',
      reasoning: '只有 thinking，没有回复文本',
      responseMessages: [{ role: 'assistant', content: [{ type: 'reasoning', text: '...' }] }],
      toolCalls: agentSteps[0].toolCalls,
      agentSteps,
      usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
    });

    await service.processSingleMessage(createMessage());

    expect(wecomObservability.recordAgentResult).toHaveBeenCalledWith(
      'msg-1',
      expect.objectContaining({
        reply: expect.objectContaining({ content: '' }),
        toolCalls: agentSteps[0].toolCalls,
        agentSteps,
        responseMessages: [{ role: 'assistant', content: [{ type: 'reasoning', text: '...' }] }],
      }),
    );
    expect(processingFailureService.inferErrorType).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Agent 返回空响应',
        isAgentError: true,
        agentMeta: expect.objectContaining({
          lastCategory: 'empty_response',
        }),
      }),
      'message',
    );
    expect(processingFailureService.handleProcessingError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Agent 返回空响应',
      }),
      expect.anything(),
      expect.objectContaining({
        dispatchMode: 'direct',
        traceId: 'msg-1',
      }),
    );
    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
  });

  it('request_handoff 正常短路（shortCircuited:true）→ 跳过发送', async () => {
    runner.invoke.mockResolvedValueOnce({
      text: '',
      reasoning: undefined,
      responseMessages: [],
      toolCalls: [
        {
          toolName: 'request_handoff',
          args: { reasonCode: 'onboarding_paperwork', reason: '候选人办入职' },
          result: { dispatched: true, shortCircuited: true },
        },
      ],
      usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
    });

    await service.processSingleMessage(createMessage());

    expect(wecomObservability.markReplySkipped).toHaveBeenCalledWith('msg-1');
    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
    // 有意沉默也是成功处理：复聊「已处理」水位照常推进，回话即停的旧行为不变
    expect(session.recordCandidateMessagesProcessed).toHaveBeenCalledWith(
      'corp-1',
      'im-contact-1',
      'chat-1',
      new Date(1713168000000),
    );
  });

  it('runtime gate 短路（任意工具 shortCircuited:true）→ 跳过发送', async () => {
    runner.invoke.mockResolvedValueOnce({
      text: '',
      reasoning: undefined,
      responseMessages: [],
      toolCalls: [
        {
          toolName: 'duliday_interview_booking',
          args: { jobId: 100 },
          result: {
            success: false,
            shortCircuited: true,
            gateRejected: true,
            reasonCode: 'job_id_not_recalled',
          },
        },
      ],
      usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
    });

    await service.processSingleMessage(createMessage());

    expect(handoffRecorder.record).toHaveBeenCalledWith(
      expect.objectContaining({
        corpId: 'corp-1',
        chatId: 'chat-1',
        userId: 'im-contact-1',
        reasonCode: 'system_blocked',
        reason: expect.stringContaining('job_id_not_recalled'),
        idempotencyKey: 'chat-1:handoff:msg-1',
      }),
    );
    expect(interventionService.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'general_handoff',
        alertLabel: 'Booking runtime guard 拦截',
        chatId: 'chat-1',
        pauseTargetId: 'chat-1',
        reason: expect.stringContaining('job_id_not_recalled'),
      }),
    );
    expect(wecomObservability.markReplySkipped).toHaveBeenCalledWith('msg-1');
    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
    expect(processingFailureService.handleProcessingError).not.toHaveBeenCalled();
  });

  it('runtime gate handoff duplicate → skips repeated dispatch but still skips reply', async () => {
    handoffRecorder.record.mockResolvedValueOnce('duplicate');
    runner.invoke.mockResolvedValueOnce({
      text: '',
      reasoning: undefined,
      responseMessages: [],
      toolCalls: [
        {
          toolName: 'duliday_interview_booking',
          args: { jobId: 100 },
          result: {
            success: false,
            shortCircuited: true,
            gateRejected: true,
            reasonCode: 'job_id_not_recalled',
          },
        },
      ],
      usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
    });

    await service.processSingleMessage(createMessage());

    expect(handoffRecorder.record).toHaveBeenCalled();
    expect(interventionService.dispatch).not.toHaveBeenCalled();
    expect(wecomObservability.markReplySkipped).toHaveBeenCalledWith('msg-1');
    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
  });

  it('request_handoff(HANDOFF_NO_BOOKING, shortCircuited:false) → 不短路，正常投递 Agent 继续生成的回复（回归 Finding 1）', async () => {
    runner.invoke.mockResolvedValueOnce({
      text: '你还没有已确认的面试预约，我先帮你约首次面试哈',
      reasoning: undefined,
      responseMessages: [],
      toolCalls: [
        {
          toolName: 'request_handoff',
          args: { reasonCode: 'modify_appointment', reason: '候选人要改期但无预约' },
          // HANDOFF_NO_BOOKING：工具返回 shortCircuited:false（不短路），Agent 已按首次约面继续生成回复
          result: { dispatched: false, errorType: 'handoff.no_booking', shortCircuited: false },
        },
      ],
      usage: { inputTokens: 1, outputTokens: 5, totalTokens: 6 },
    });

    await service.processSingleMessage(createMessage());

    expect(wecomObservability.markReplySkipped).not.toHaveBeenCalled();
    expect(deliveryService.deliverReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: '你还没有已确认的面试预约，我先帮你约首次面试哈' }),
      expect.anything(),
      true,
    );
    expect(session.saveTerminalState).not.toHaveBeenCalled();
  });

  it('reply outcome 携带风险 sideEffect → 先投递安抚回复，再等待介入落地', async () => {
    runner.invoke.mockResolvedValueOnce({
      text: '我理解你的着急，我这边先帮你确认一下情况。',
      reasoning: undefined,
      responseMessages: [],
      toolCalls: [
        {
          toolName: 'raise_risk_alert',
          args: { riskType: 'escalation', reason: '候选人连续催促' },
          result: {
            accepted: true,
            sideEffect: {
              kind: 'conversation_risk',
              source: 'agent_tool',
              riskType: 'escalation',
              riskLabel: '情绪升级',
              summary: '候选人连续催促',
              reason: '候选人连续催促',
              currentMessageContent: '怎么还不回',
              recentMessages: [],
              sessionState: null,
            },
          },
        },
      ],
      usage: { inputTokens: 1, outputTokens: 5, totalTokens: 6 },
    });

    await service.processSingleMessage(createMessage());

    expect(deliveryService.deliverReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: '我理解你的着急，我这边先帮你确认一下情况。' }),
      expect.anything(),
      true,
    );
    expect(interventionService.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'conversation_risk',
        source: 'agent_tool',
        riskType: 'escalation',
      }),
    );
    expect(deliveryService.deliverReply.mock.invocationCallOrder[0]).toBeLessThan(
      interventionService.dispatch.mock.invocationCallOrder[0],
    );
    expect(interventionService.dispatch.mock.invocationCallOrder[0]).toBeLessThan(
      deduplicationService.markMessageAsProcessedAsync.mock.invocationCallOrder[0],
    );
  });

  it('预约成功待补发面试群 → 先投递双群区分回执，再暂停托管并通知真人', async () => {
    runner.invoke.mockResolvedValueOnce({
      text:
        '报名成功。「佛山餐饮兼职群」的邀请已经发你了，这个群平时用来看兼职岗位信息。' +
        '这次面试用的是单独的面试群，我这边接着发你邀请。',
      reasoning: undefined,
      responseMessages: [],
      toolCalls: [
        {
          toolName: 'duliday_interview_booking',
          args: { jobId: 528546 },
          result: {
            success: true,
            workOrderId: 453619,
            sideEffect: {
              kind: 'general_handoff',
              source: 'agent_tool',
              alertLabel: '预约成功待补发面试群',
              reasonCode: 'interview_group_invite_required',
              reason: '预约成功，需手动补发佛山面试群邀请',
              actionAdvice: '立即使用当前企微账号补发面试群',
              workOrderId: 453619,
              idempotencyKey: 'chat-1:interview_group_invite:453619',
              recordHandoff: true,
            },
          },
        },
      ],
      usage: { inputTokens: 1, outputTokens: 5, totalTokens: 6 },
    });

    await service.processSingleMessage(createMessage());

    expect(deliveryService.deliverReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('单独的面试群') }),
      expect.anything(),
      true,
    );
    expect(interventionService.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'general_handoff',
        alertLabel: '预约成功待补发面试群',
        reasonCode: 'interview_group_invite_required',
        workOrderId: 453619,
      }),
    );
    expect(deliveryService.deliverReply.mock.invocationCallOrder[0]).toBeLessThan(
      interventionService.dispatch.mock.invocationCallOrder[0],
    );
  });

  it('同轮报名成功 + request_handoff → 先投递确定性回执，再暂停/告警（PRD R5.1）', async () => {
    runner.invoke.mockResolvedValueOnce({
      text: '',
      reasoning: undefined,
      responseMessages: [],
      toolCalls: [
        {
          toolName: 'duliday_interview_booking',
          args: { jobId: 528546, interviewTime: '2026-08-28 10:00:00' },
          result: {
            success: true,
            workOrderId: 459742,
            requestInfo: { jobId: 528546, interviewTime: '2026-08-28 10:00:00' },
            _confirmedInterviewTimeHuman: '8月28日（周五）10:00',
          },
        },
        {
          toolName: 'request_handoff',
          args: { reasonCode: 'salary_admin_inquiry', reason: '试工问题答不上' },
          result: {
            dispatched: true,
            shortCircuited: true,
            sideEffect: {
              kind: 'general_handoff',
              source: 'agent_tool',
              alertLabel: '岗位口径答不上',
              reasonCode: 'salary_admin_inquiry',
              reason: '试工问题答不上',
              recordHandoff: true,
            },
          },
        },
      ],
      usage: { inputTokens: 1, outputTokens: 5, totalTokens: 6 },
    });

    await service.processSingleMessage(createMessage());

    expect(deliveryService.deliverReply).toHaveBeenCalledTimes(1);
    expect(deliveryService.deliverReply).toHaveBeenCalledWith(
      { content: '报名已经提交成功了，面试时间是 8月28日（周五）10:00。' },
      expect.anything(),
      false,
    );
    expect(interventionService.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'general_handoff', reasonCode: 'salary_admin_inquiry' }),
    );
    expect(deliveryService.deliverReply.mock.invocationCallOrder[0]).toBeLessThan(
      interventionService.dispatch.mock.invocationCallOrder[0],
    );
    // 仍是 handoff 终态：本轮流水记跳过发送，不生成 delivered-reply 锚点
    expect(wecomObservability.markReplySkipped).toHaveBeenCalledWith('msg-1');
  });

  it('承诺对账补介入只在回复真实投递时提交；投递被托管暂停跳过则不补', async () => {
    runner.invoke.mockResolvedValue({
      text: '我让同事帮你确认下具体算法，稍后联系你哈',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      toolCalls: [],
    });

    // 正常投递：补一次 promise_reconciliation 介入
    await service.processSingleMessage(createMessage());
    expect(handoffRecorder.record).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: 'promise_reconciliation',
        reason: expect.stringContaining('承诺跟进：「我让同事帮你确认下具体算法，稍后联系你哈」'),
      }),
    );

    jest.clearAllMocks();
    deliveryService.deliverReply.mockResolvedValueOnce({
      success: true,
      segmentCount: 0,
      failedSegments: 0,
      deliveredSegments: 0,
      totalTime: 1,
      skipped: true,
      skipReason: 'hosting_paused',
    });

    // 未投递：候选人没听到承诺，不补介入
    await service.processSingleMessage(createMessage({ messageId: 'msg-2' }));
    expect(handoffRecorder.record).not.toHaveBeenCalled();
    expect(interventionService.dispatch).not.toHaveBeenCalled();
  });

  it('schedules booking_incomplete follow-up when accepted precheck still needs fields', async () => {
    runner.invoke.mockResolvedValueOnce({
      text: '还差学历，补一下我帮你约',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      toolCalls: [
        {
          toolName: 'duliday_interview_precheck',
          args: { jobId: 100 },
          result: {
            success: true,
            nextAction: 'collect_fields',
            bookingChecklist: { missingFields: ['学历'] },
          },
        },
      ],
    });

    await service.processSingleMessage(createMessage());

    expect(followUpScheduler.scheduleFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionRef: { corpId: 'corp-1', userId: 'im-contact-1', sessionId: 'chat-1' },
        scenarioCode: 'booking_incomplete',
        anchorEventId: 'msg-1:collection_started',
      }),
    );
  });

  it('schedules Sponge resolution jobs when booking succeeds', async () => {
    runner.invoke.mockResolvedValueOnce({
      text: '约好了，明天 13:30 面试',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      toolCalls: [
        {
          toolName: 'duliday_interview_booking',
          args: { jobId: 100, interviewTime: '2026-06-27 13:30:00' },
          result: {
            success: true,
            workOrderId: 123,
            errorType: null,
          },
        },
      ],
    });

    await service.processSingleMessage(createMessage());
    await flush();

    expect(followUpScheduler.scheduleBookingResolution).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionRef: { corpId: 'corp-1', userId: 'im-contact-1', sessionId: 'chat-1' },
        scenarioCode: 'interview_reminder',
        anchorEventId: 'msg-1:booking_succeeded:interview_reminder',
        workOrderId: 123,
      }),
    );
    expect(followUpScheduler.scheduleBookingResolution).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionRef: { corpId: 'corp-1', userId: 'im-contact-1', sessionId: 'chat-1' },
        scenarioCode: 'post_interview_followup',
        anchorEventId: 'msg-1:booking_succeeded:post_interview_followup',
        workOrderId: 123,
      }),
    );
    const payload = JSON.stringify(followUpScheduler.scheduleBookingResolution.mock.calls);
    expect(payload).not.toContain('expectedInterviewAt');
    expect(payload).not.toContain('interviewTime');
    expect(session.saveTerminalState).toHaveBeenCalledWith(
      'corp-1',
      'im-contact-1',
      'chat-1',
      'booked',
    );
  });

  it('带外对账排在锚点终态写入 settle 之后，并带 bookingSucceededThisTurn 禁止清终态', async () => {
    const order: string[] = [];
    session.saveTerminalState.mockImplementation(
      () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            order.push('terminal');
            resolve();
          }, 5),
        ),
    );
    oobReconcile.reconcileAfterTurn.mockImplementation(async () => {
      order.push('reconcile');
    });
    runner.invoke.mockResolvedValueOnce({
      text: '报名成功',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      toolCalls: [
        {
          toolName: 'duliday_interview_booking',
          args: { jobId: 100 },
          result: { success: true, workOrderId: 123, errorType: null },
        },
      ],
    });

    await service.processSingleMessage(createMessage());
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(order).toEqual(['terminal', 'reconcile']);
    expect(oobReconcile.reconcileAfterTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-1',
        corpId: 'corp-1',
        userId: 'im-contact-1',
        bookingSucceededThisTurn: true,
      }),
    );
  });

  it('本轮没有成功报名时 bookingSucceededThisTurn=false', async () => {
    await service.processSingleMessage(createMessage());
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(oobReconcile.reconcileAfterTurn).toHaveBeenCalledWith(
      expect.objectContaining({ bookingSucceededThisTurn: false }),
    );
  });

  it('does not schedule post-booking follow-ups when booking succeeds without interview time', async () => {
    runner.invoke.mockResolvedValueOnce({
      text: '报名成功，面试官会电话联系你',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      toolCalls: [
        {
          toolName: 'duliday_interview_booking',
          args: { jobId: 100 },
          result: {
            success: true,
            workOrderId: 123,
            errorType: null,
          },
        },
      ],
    });

    await service.processSingleMessage(createMessage());

    expect(followUpScheduler.scheduleFollowUp).not.toHaveBeenCalledWith(
      expect.objectContaining({ scenarioCode: 'interview_reminder' }),
    );
    expect(followUpScheduler.scheduleFollowUp).not.toHaveBeenCalledWith(
      expect.objectContaining({ scenarioCode: 'post_interview_followup' }),
    );
    expect(session.saveTerminalState).toHaveBeenCalledWith(
      'corp-1',
      'im-contact-1',
      'chat-1',
      'booked',
    );
  });

  it('schedules store_presented_no_reply after a delivered job recommendation reply', async () => {
    runner.invoke.mockResolvedValueOnce({
      text: '杨浦奥乐齐长白店有分拣打包岗位，薪资 25 元/时。',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      toolCalls: [
        {
          toolName: 'duliday_job_list',
          args: {},
          result: {
            resultCount: 1,
            markdown: '## 1. 分拣打包\n**品牌**: 奥乐齐\n**门店**: 长白店',
          },
        },
      ],
    });

    await service.processSingleMessage(createMessage());

    expect(followUpScheduler.scheduleFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionRef: { corpId: 'corp-1', userId: 'im-contact-1', sessionId: 'chat-1' },
        scenarioCode: 'store_presented_no_reply',
        anchorEventId: 'msg-1:store_presented',
      }),
    );
  });

  it('schedules address_missing after a delivered reply asks for location', async () => {
    opsEventsRecorder.recordEventDetailed.mockResolvedValueOnce('duplicate');
    runner.invoke.mockResolvedValueOnce({
      text: '你可以发个位置，我帮你看附近合适的门店。',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      toolCalls: [],
    });

    await service.processSingleMessage(createMessage());

    expect(followUpScheduler.scheduleFollowUp).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionRef: { corpId: 'corp-1', userId: 'im-contact-1', sessionId: 'chat-1' },
        scenarioCode: 'address_missing',
        anchorEventId: 'msg-1:address_missing',
      }),
    );
  });

  it('does not schedule delivered-reply follow-ups when delivery is skipped', async () => {
    runner.invoke.mockResolvedValueOnce({
      text: '你可以发个位置，我帮你看附近合适的门店。',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      toolCalls: [],
    });
    deliveryService.deliverReply.mockResolvedValueOnce({
      success: true,
      segmentCount: 0,
      failedSegments: 0,
      deliveredSegments: 0,
      totalTime: 1,
      skipped: true,
      skipReason: 'hosting_paused',
    });

    await service.processSingleMessage(createMessage());

    expect(opsEventsRecorder.recordEventDetailed).not.toHaveBeenCalled();
    expect(followUpScheduler.scheduleFollowUp).not.toHaveBeenCalled();
  });

  it('出站守卫 handoff（歧视性筛选条件外露）→ 不投递，仍完成本轮流水', async () => {
    currentResolution = { outcome: 'handoff' };
    currentOutputDecision = {
      decision: 'repair',
      riskLevel: 'high',
      violations: [],
      ruleIds: ['discriminatory_screening_leak'],
      blockedRuleIds: ['discriminatory_screening_leak'],
    };

    await service.processSingleMessage(createMessage());

    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
    expect(wecomObservability.markReplySkipped).toHaveBeenCalledWith('msg-1');
    expect(monitoringService.recordSuccess).toHaveBeenCalled();
    expect(deduplicationService.markMessageAsProcessedAsync).toHaveBeenCalledWith('msg-1');
    expect(wecomObservability.recordAgentResult).toHaveBeenCalledWith(
      'msg-1',
      expect.objectContaining({
        guardrail: expect.objectContaining({ phase: 'outbound', source: 'output_guardrail' }),
        outcome: expect.objectContaining({ kind: 'handoff' }),
      }),
    );
  });

  it('explicit empty meta narration silence keeps attribution, ACK and user memory without fallback or handoff', async () => {
    const runTurnEnd = jest.fn().mockResolvedValue(undefined);
    runner.invoke.mockResolvedValueOnce({
      text: '',
      toolCalls: [],
      resolution: { outcome: 'skipped', reasonCode: 'meta_narration_silenced' },
      outputDecision: {
        ...passOutputDecision,
        decision: 'repair',
        ruleIds: ['meta_narration_reply'],
        blockedRuleIds: ['meta_narration_reply'],
      },
      runTurnEnd,
    });

    await service.processMergedMessages([createMessage()], 'batch-silence');

    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
    expect(interventionService.dispatch).not.toHaveBeenCalled();
    expect(processingFailureService.handleProcessingError).not.toHaveBeenCalled();
    expect(simpleMergeService.claimPendingSnapshot).not.toHaveBeenCalled();
    expect(simpleMergeService.ackPendingMessageIds).toHaveBeenCalledWith('chat-1', ['msg-1']);
    expect(runTurnEnd).toHaveBeenCalledWith({ includeAssistantText: false });
    expect(wecomObservability.recordAgentResult).toHaveBeenCalledWith(
      'batch-silence',
      expect.objectContaining({
        isSkipped: true,
        guardrail: expect.objectContaining({
          phase: 'outbound',
          reasonCode: 'meta_narration_silenced',
        }),
        outcome: expect.objectContaining({ kind: 'skipped' }),
      }),
    );
  });

  describe('turn-end 投影闸门（仅真实送达才写助手轮次）', () => {
    it('回复真实投递 → turn-end 投影助手轮次（includeAssistantText:true）', async () => {
      const runTurnEnd = jest.fn().mockResolvedValue(undefined);
      runner.invoke.mockResolvedValueOnce({
        text: '我来帮你看一下',
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        toolCalls: [],
        runTurnEnd,
      });

      await service.processSingleMessage(createMessage());

      expect(deliveryService.deliverReply).toHaveBeenCalledTimes(1);
      expect(runTurnEnd).toHaveBeenCalledWith({ includeAssistantText: true });
    });

    it('投递因托管暂停被丢弃 → turn-end 不投影助手轮次（includeAssistantText:false）', async () => {
      const runTurnEnd = jest.fn().mockResolvedValue(undefined);
      runner.invoke.mockResolvedValueOnce({
        text: '你可以发个位置，我帮你看附近门店。',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        toolCalls: [],
        runTurnEnd,
      });
      deliveryService.deliverReply.mockResolvedValueOnce({
        success: true,
        segmentCount: 0,
        failedSegments: 0,
        deliveredSegments: 0,
        totalTime: 1,
        skipped: true,
        skipReason: 'hosting_paused',
      });

      await service.processSingleMessage(createMessage());

      expect(runTurnEnd).toHaveBeenCalledWith({ includeAssistantText: false });
    });

    it('出站守卫拦截 → turn-end 只记用户侧（includeAssistantText:false），不投递', async () => {
      currentResolution = { outcome: 'handoff' };
      currentOutputDecision = {
        decision: 'repair',
        riskLevel: 'high',
        violations: [],
        ruleIds: ['discriminatory_screening_leak'],
        blockedRuleIds: ['discriminatory_screening_leak'],
      };
      const runTurnEnd = jest.fn().mockResolvedValue(undefined);
      runner.invoke.mockResolvedValueOnce({
        text: '被拦截的回复',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        toolCalls: [],
        runTurnEnd,
      });

      await service.processSingleMessage(createMessage());

      expect(deliveryService.deliverReply).not.toHaveBeenCalled();
      expect(runTurnEnd).toHaveBeenCalledWith({ includeAssistantText: false });
    });

    it('投递抛异常 → 仍以 includeAssistantText:false 完成用户侧 turn-end（事实提取不丢）', async () => {
      const runTurnEnd = jest.fn().mockResolvedValue(undefined);
      runner.invoke.mockResolvedValueOnce({
        text: '好的，帮你约明天下午',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        toolCalls: [],
        runTurnEnd,
      });
      deliveryService.deliverReply.mockRejectedValueOnce(new Error('WeCom send 5xx'));

      await service.processSingleMessage(createMessage());

      expect(runTurnEnd).toHaveBeenCalledTimes(1);
      expect(runTurnEnd).toHaveBeenCalledWith({ includeAssistantText: false });
    });
  });

  describe('前置风险预检命中 → 转人工意图 + 暂停', () => {
    it('保留入站归因，只提交一次风险介入，不发送或降级，仍完成观测与 ACK', async () => {
      simpleMergeService.claimPendingSnapshot.mockResolvedValueOnce({
        messages: [
          createMessage({
            messageId: 'msg-late-risk',
            payload: { text: '后补一句', pureText: '后补一句' },
          }),
        ],

        batchId: 'batch-late',
      });
      runner.runInboundTurn.mockResolvedValueOnce({
        kind: 'handoff',
        toolCalls: [],
        disposition: 'side_effects',
        guardrail: {
          phase: 'inbound',
          source: 'input_guardrail',
          reasonCode: 'risk_intercept',
          riskType: 'abuse',
          riskLabel: '辱骂',
          reason: '语义判定命中：辱骂/攻击 0.98（jev-1.14.0）',
          inspectedText: '你们就是骗子',
        },
        sideEffects: [
          {
            kind: 'conversation_risk',
            source: 'semantic_intercept',
            riskType: 'abuse',
            riskLabel: '辱骂',
            summary: '候选人出现明显辱骂或攻击性表达',
            reason: '语义判定命中：辱骂/攻击 0.98（jev-1.14.0）',
            currentMessageContent: '你们就是骗子',
            recentMessages: [],
            sessionState: null,
          },
        ],
      });

      await service.processMergedMessages([createMessage()], 'batch-risk');

      expect(runner.invoke).not.toHaveBeenCalled();
      expect(runner.precheckInboundOutcome).not.toHaveBeenCalled();
      expect(simpleMergeService.claimPendingSnapshot).not.toHaveBeenCalled();
      expect(deliveryService.deliverReply).not.toHaveBeenCalled();
      expect(processingFailureService.handleProcessingError).not.toHaveBeenCalled();
      expect(processingFailureService.sendFallbackAlert).not.toHaveBeenCalled();
      expect(interventionService.dispatch).toHaveBeenCalledTimes(1);
      expect(interventionService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'conversation_risk',
          source: 'semantic_intercept',
          riskType: 'abuse',
          chatId: 'chat-1',
          pauseTargetId: 'chat-1',
        }),
      );
      // PRD R5.2：入站风险类介入也落 handoff_events 底账（原因码 = 风险类型，来源 input_guardrail）
      expect(handoffRecorder.record).toHaveBeenCalledTimes(1);
      expect(handoffRecorder.record).toHaveBeenCalledWith(
        expect.objectContaining({
          reasonCode: 'abuse',
          origin: 'input_guardrail',
          idempotencyKey: 'chat-1:handoff:batch-risk:input_risk',
        }),
      );
      expect(wecomObservability.recordAgentResult).toHaveBeenCalledWith(
        'batch-risk',
        expect.objectContaining({
          outcome: expect.objectContaining({ kind: 'handoff' }),
          guardrail: expect.objectContaining({ phase: 'inbound', source: 'input_guardrail' }),
        }),
      );
      expect(wecomObservability.buildSuccessMetadata).toHaveBeenCalledWith(
        'batch-risk',
        expect.objectContaining({
          replyPreview: '[入站转人工意图] 辱骂',
          replySegments: 0,
          guardrailInput: {
            decision: 'handoff',
            riskType: 'abuse',
            riskLabel: '辱骂',
            reasonCode: 'risk_intercept',
            reason: '语义判定命中：辱骂/攻击 0.98（jev-1.14.0）',
          },
        }),
      );
      expect(wecomObservability.markReplySkipped).toHaveBeenCalledWith('batch-risk');
      expect(monitoringService.recordSuccess).toHaveBeenCalledWith('batch-risk', { ok: true });
      expect(simpleMergeService.ackPendingMessageIds).toHaveBeenCalledWith('chat-1', ['msg-1']);
      expect(deduplicationService.markMessageAsProcessedAsync).toHaveBeenCalledWith('msg-1');
      expect(deduplicationService.markMessageAsProcessedAsync).not.toHaveBeenCalledWith(
        'msg-late-risk',
      );
    });
  });

  describe('出站拦截 → 转人工兜底', () => {
    it('无安全放行结果（无 blockedRuleIds）→ dispatch general_handoff + 写 handoff 底账', async () => {
      currentResolution = { outcome: 'handoff' };
      currentOutputDecision = {
        decision: 'repair',
        riskLevel: 'high',
        violations: [],
        ruleIds: [],
        blockedRuleIds: [],
        reasonCode: 'output_review_unavailable',
      };
      runner.invoke.mockResolvedValueOnce({
        text: '未经审定的高风险回复',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        toolCalls: [],
      });

      await service.processSingleMessage(createMessage());

      expect(deliveryService.deliverReply).not.toHaveBeenCalled();
      expect(handoffRecorder.record).toHaveBeenCalledTimes(1);
      expect(interventionService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'general_handoff', source: 'output_guardrail' }),
      );
    });

    it('rule 档 handoff → 不投递 + dispatch general_handoff + 写 handoff 底账', async () => {
      currentResolution = { outcome: 'handoff' };
      currentOutputDecision = {
        decision: 'repair',
        riskLevel: 'high',
        violations: [],
        ruleIds: ['discriminatory_screening_leak'],
        blockedRuleIds: ['discriminatory_screening_leak'],
      };
      runner.invoke.mockResolvedValueOnce({
        text: '命中 rule 档的回复',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        toolCalls: [],
      });

      await service.processSingleMessage(createMessage());

      expect(deliveryService.deliverReply).not.toHaveBeenCalled();
      expect(handoffRecorder.record).toHaveBeenCalledTimes(1);
      expect(interventionService.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'general_handoff',
          source: 'output_guardrail',
          alertLabel: '出站守卫拦截（rule 档）',
        }),
      );
    });
  });

  it('booking succeeds but output requires handoff → persists booked terminal without scheduling reminders', async () => {
    currentResolution = { outcome: 'handoff' };
    currentOutputDecision = {
      decision: 'repair',
      riskLevel: 'high',
      violations: [],
      ruleIds: ['quota_promise'],
      blockedRuleIds: ['quota_promise'],
    };
    runner.invoke.mockResolvedValueOnce({
      text: '约好了，另外这个有五险',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      toolCalls: [
        {
          toolName: 'duliday_interview_booking',
          args: { jobId: 100, interviewTime: '2026-06-27 13:30:00' },
          result: { success: true, workOrderId: 123 },
        },
      ],
    });

    await service.processSingleMessage(createMessage());

    expect(deliveryService.deliverReply).not.toHaveBeenCalled();
    expect(session.saveTerminalState).toHaveBeenCalledWith(
      'corp-1',
      'im-contact-1',
      'chat-1',
      'booked',
    );
    expect(followUpScheduler.scheduleFollowUp).not.toHaveBeenCalledWith(
      expect.objectContaining({ scenarioCode: 'interview_reminder' }),
    );
    expect(followUpScheduler.scheduleFollowUp).not.toHaveBeenCalledWith(
      expect.objectContaining({ scenarioCode: 'post_interview_followup' }),
    );
  });

  it('出站守卫常规告警规则命中（decision=pass）→ 不拦截，正常投递', async () => {
    currentOutputDecision = {
      decision: 'pass',
      riskLevel: 'low',
      violations: [],
      ruleIds: ['group_promise_without_invite'],
      blockedRuleIds: [],
    };

    await service.processSingleMessage(createMessage());

    expect(deliveryService.deliverReply).toHaveBeenCalledTimes(1);
    expect(wecomObservability.markReplySkipped).not.toHaveBeenCalled();
  });

  describe('投递前重跑（replay）', () => {
    it('absorbs a new input after the original pending list expires instead of skipping its new index', async () => {
      const original = createMessage();
      const newer = createMessage({ messageId: 'after-expiry', payload: { text: '改找杭州' } });
      // 模拟旧列表已过期：当前列表下标从 0 重新开始。
      let pending = [newer];
      simpleMergeService.claimPendingSnapshot.mockImplementation(
        async (_chatId: string, fromIndex = 0) => ({
          messages: pending.slice(fromIndex),
          batchId: 'recreated-list',
        }),
      );
      simpleMergeService.ackPendingMessageIds.mockImplementation(
        async (_chatId: string, ids: string[]) => {
          pending = pending.filter((message) => !ids.includes(message.messageId));
        },
      );
      runner.invoke
        .mockResolvedValueOnce({ text: '旧回复' })
        .mockResolvedValueOnce({ text: '杭州的新回复' });
      await service.processMergedMessages([original], 'before-expiry');
      expect(runner.invoke).toHaveBeenCalledTimes(2);
      expect(deliveryService.deliverReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: '杭州的新回复' }),
        expect.anything(),
        true,
      );
      expect(simpleMergeService.ackPendingMessageIds).toHaveBeenCalledWith('chat-1', [
        'msg-1',
        'after-expiry',
      ]);
      expect(pending).toEqual([]);
    });

    it('does not acknowledge a new input arriving while the previous reply is being sent', async () => {
      const original = createMessage();
      let pending = [original];
      simpleMergeService.claimPendingSnapshot.mockImplementation(async () => ({
        messages: [...pending],
        batchId: '',
      }));
      deliveryService.deliverReply.mockImplementationOnce(async () => {
        // 生成期间旧列表过期，发送期间新输入重建列表。
        pending = [createMessage({ messageId: 'during-send' })];
        return { success: true, segmentCount: 1, failedSegments: 0, totalTime: 120 };
      });
      simpleMergeService.ackPendingMessageIds.mockImplementation(
        async (_chatId: string, ids: string[]) => {
          pending = pending.filter((message) => !ids.includes(message.messageId));
        },
      );
      await service.processMergedMessages([original], 'old-batch');
      expect(pending.map((message) => message.messageId)).toEqual(['during-send']);
      expect(deliveryService.deliverReply).toHaveBeenCalledTimes(1);
    });

    it('includes replay inputs in terminal failure handling while leaving unread later inputs pending', async () => {
      const original = createMessage();
      const absorbed = createMessage({ messageId: 'absorbed' });
      simpleMergeService.claimPendingSnapshot.mockResolvedValueOnce({
        messages: [absorbed],
        batchId: '',
      });
      runner.invoke
        .mockResolvedValueOnce({ text: '旧回复' })
        .mockRejectedValueOnce(new Error('replay generation failed'));
      await service.processMergedMessages([original], 'failed-replay');
      expect(processingFailureService.handleProcessingError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.anything(),
        expect.objectContaining({ processedMessageIds: ['msg-1', 'absorbed'] }),
      );
      expect(simpleMergeService.ackPendingMessageIds).toHaveBeenCalledWith('chat-1', [
        'msg-1',
        'absorbed',
      ]);
      expect(simpleMergeService.claimPendingSnapshot).toHaveBeenCalledTimes(1);
    });

    it('detects rebuilt pending inputs before a side effect without acknowledging inputs that were only probed', async () => {
      const newer = createMessage({ messageId: 'newer-than-snapshot' });
      simpleMergeService.claimPendingSnapshot.mockResolvedValue({ messages: [newer], batchId: '' });
      runner.invoke.mockImplementationOnce(async ({ hasNewerUserInput }: GeneratorInvokeParams) => {
        expect(await hasNewerUserInput!()).toBe(true);
        return {
          text: '旧动作已完成',
          toolCalls: [
            {
              toolName: 'duliday_interview_booking',
              args: {},
              result: { success: true, workOrderId: 123 },
            },
          ],
        };
      });
      await service.processMergedMessages([createMessage()], 'probe-only');
      expect(runner.invoke).toHaveBeenCalledTimes(1);
      expect(simpleMergeService.ackPendingMessageIds).toHaveBeenCalledWith('chat-1', ['msg-1']);
    });

    it('reports exhausted terminal ACK recovery without issuing a second external reply', async () => {
      simpleMergeService.ackPendingMessageIds.mockRejectedValueOnce(
        new Error('Redis unavailable after bounded retries'),
      );
      await service.processMergedMessages([createMessage()], 'ack-failure');
      expect(deliveryService.deliverReply).toHaveBeenCalledTimes(1);
      expect(processingFailureService.handleProcessingError).not.toHaveBeenCalled();
      expect(alertNotifier.sendSimpleAlert).toHaveBeenCalled();
    });

    it('Case A: pending list 为空时不触发重跑，直接投递首次回复并触发 turn-end 生命周期', async () => {
      const message = createMessage();
      const firstRunTurnEnd = jest.fn().mockResolvedValue(undefined);
      runner.invoke.mockResolvedValueOnce({
        text: '我来帮你看一下',
        reasoning: undefined,
        responseMessages: [],
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        runTurnEnd: firstRunTurnEnd,
      });

      await service.processSingleMessage(message);

      expect(simpleMergeService.claimPendingSnapshot).toHaveBeenCalledTimes(1);
      // 每次读取完整当前队列，再按已经处理的消息身份去重。
      expect(simpleMergeService.claimPendingSnapshot).toHaveBeenCalledWith('chat-1');
      expect(runner.invoke).toHaveBeenCalledTimes(1);
      expect(deliveryService.deliverReply).toHaveBeenCalledTimes(1);
      // 无 replay：首次结果被采纳，调用方必须触发 runTurnEnd
      expect(firstRunTurnEnd).toHaveBeenCalledTimes(1);
    });

    it('gives a corrected city its own queries after the discarded generation used its full allowance', async () => {
      const corrected = createMessage({
        messageId: 'msg-corrected-city',
        payload: { text: '改找杭州的岗位', pureText: '改找杭州的岗位' },
      });
      simpleMergeService.claimPendingSnapshot.mockResolvedValueOnce({
        messages: [corrected],
      });
      runner.invoke
        .mockImplementationOnce(async ({ toolCallCounts }: GeneratorInvokeParams) => {
          toolCallCounts!.set('duliday_job_list', 3);
          return { text: '旧城市的查询结果' };
        })
        .mockImplementationOnce(async ({ toolCallCounts }: GeneratorInvokeParams) => {
          expect(toolCallCounts).toBeInstanceOf(Map);
          expect(toolCallCounts!.has('duliday_job_list')).toBe(false);
          return { text: '已按杭州重新查岗' };
        });

      await service.processSingleMessage(createMessage());
      expect(runner.invoke).toHaveBeenCalledTimes(2);
      expect(deliveryService.deliverReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: '已按杭州重新查岗' }),
        expect.anything(),
        true,
      );
    });

    it('acknowledges a duplicate original input without opening a new query allowance', async () => {
      const original = createMessage();
      simpleMergeService.claimPendingSnapshot.mockResolvedValueOnce({
        messages: [original],
      });
      await service.processMergedMessages([original], 'batch-duplicate');
      expect(runner.invoke).toHaveBeenCalledTimes(1);
      expect(simpleMergeService.ackPendingMessageIds).toHaveBeenCalledWith('chat-1', [
        original.messageId,
      ]);
    });

    it('Case B: 首次 Agent 完成后发现新消息，合并后重跑一次并投递第二次回复', async () => {
      const primary = createMessage();
      const late1 = createMessage({
        messageId: 'msg-late-1',
        timestamp: '1713168001000',
        payload: { text: '补充一句', pureText: '补充一句' },
      });
      const late2 = createMessage({
        messageId: 'msg-late-2',
        timestamp: '1713168002000',
        payload: { text: '再补一句', pureText: '再补一句' },
      });
      simpleMergeService.claimPendingSnapshot.mockResolvedValueOnce({
        messages: [late1, late2],

        batchId: 'batch-late',
      });
      const firstRunTurnEnd = jest.fn().mockResolvedValue(undefined);
      runner.invoke
        .mockResolvedValueOnce({
          text: '首次回复（会被丢弃）',
          reasoning: undefined,
          responseMessages: [],
          usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
          runTurnEnd: firstRunTurnEnd,
        })
        .mockResolvedValueOnce({
          text: '合并后的最终回复',
          reasoning: undefined,
          responseMessages: [],
          usage: { inputTokens: 4, outputTokens: 5, totalTokens: 9 },
        });

      await service.processSingleMessage(primary);

      expect(simpleMergeService.claimPendingSnapshot).toHaveBeenCalledTimes(2);
      expect(runner.invoke).toHaveBeenCalledTimes(2);
      // turn-end 一律延迟到投递结局已知（议题 5-1：这是唯一语义）：本用例第二次生成后
      // 已无 pending，因此该结果被采纳，由 workflow 启动并在方法返回（处理锁释放）前
      // await，保证记忆写入相对锁串行。
      expect(runner.invoke.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          shortTermEndTimeInclusive: 1713168000000,
          currentInputIds: [primary.messageId],
        }),
      );
      expect(runner.invoke.mock.calls[1][0]).toEqual(
        expect.objectContaining({
          shortTermEndTimeInclusive: 1713168002000,
          currentInputIds: [primary.messageId, late1.messageId, late2.messageId],
        }),
      );
      // 首次的 runTurnEnd 必须被丢弃——它承载了「未发出的首次回复」对 session 记忆的污染
      expect(firstRunTurnEnd).not.toHaveBeenCalled();
      expect(runner.invoke.mock.calls[1][0]).toEqual(
        expect.objectContaining({
          // 第二次 invoke 的 userMessage 应当是合并后的新内容
          messages: [
            expect.objectContaining({
              role: 'user',
              content: '你好\n补充一句\n再补一句',
            }),
          ],
        }),
      );
      expect(deliveryService.deliverReply).toHaveBeenCalledTimes(1);
      expect(deliveryService.deliverReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: '合并后的最终回复' }),
        expect.anything(),
        true,
      );
      expect(deduplicationService.markMessageAsProcessedAsync).toHaveBeenCalledWith('msg-1');
      expect(deduplicationService.markMessageAsProcessedAsync).toHaveBeenCalledWith('msg-late-1');
      expect(deduplicationService.markMessageAsProcessedAsync).toHaveBeenCalledWith('msg-late-2');
      // Replay 合入的新消息需要回收源流水，否则它们的 processing 行会永远孤儿
      expect(wecomObservability.mergePrepTimingsFromSources).toHaveBeenCalledWith('msg-1', [
        'msg-late-1',
        'msg-late-2',
      ]);
      expect(wecomObservability.updateRequestMessages).toHaveBeenCalledWith('msg-1', {
        messages: [primary, late1, late2],
        content: '你好\n补充一句\n再补一句',
        mergeWindowMs: 3500,
      });
    });

    it('Case C: 第一次 replay 期间又有新消息时继续合并，避免拆成重复感强的 follow-up', async () => {
      const primary = createMessage();
      const late1 = createMessage({
        messageId: 'msg-late-1',
        payload: { text: '第二条', pureText: '第二条' },
      });
      const late2 = createMessage({
        messageId: 'msg-late-2',
        payload: { text: '第三条', pureText: '第三条' },
      });

      simpleMergeService.claimPendingSnapshot
        .mockResolvedValueOnce({
          messages: [late1],

          batchId: 'batch-late-1',
        })
        .mockResolvedValueOnce({
          messages: [late2],

          batchId: 'batch-late-2',
        })
        .mockResolvedValueOnce({ messages: [], batchId: '' });

      runner.invoke
        .mockResolvedValueOnce({
          text: '首次回复（会被丢弃）',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        })
        .mockResolvedValueOnce({
          text: '第一次 replay 回复（仍会被丢弃）',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        })
        .mockResolvedValueOnce({
          text: '吸收三条消息后的最终回复',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        });

      await service.processSingleMessage(primary);

      expect(simpleMergeService.claimPendingSnapshot).toHaveBeenNthCalledWith(1, 'chat-1');
      expect(simpleMergeService.claimPendingSnapshot).toHaveBeenNthCalledWith(2, 'chat-1');
      expect(simpleMergeService.claimPendingSnapshot).toHaveBeenNthCalledWith(3, 'chat-1');
      expect(runner.invoke).toHaveBeenCalledTimes(3);
      expect(deliveryService.deliverReply).toHaveBeenCalledTimes(1);
      expect(deliveryService.deliverReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: '吸收三条消息后的最终回复' }),
        expect.anything(),
        true,
      );
      expect(runner.invoke.mock.calls[2][0]).toEqual(
        expect.objectContaining({
          messages: [
            expect.objectContaining({
              role: 'user',
              content: '你好\n第二条\n第三条',
            }),
          ],
        }),
      );
    });

    it.each([
      ['invite_to_group'],
      ['duliday_interview_booking'],
      ['duliday_cancel_work_order'],
      ['duliday_modify_interview_time'],
      ['send_store_location'],
    ])(
      'Case E: 首次成功提交不可逆工具 [%s] 时跳过 replay，不 drain pending，直接投递首次回复',
      async (blockingToolName) => {
        const primary = createMessage();
        // 即便 pending 有新消息，也不应该被 drain；这里故意准备新消息来验证 skip 语义
        simpleMergeService.claimPendingSnapshot.mockResolvedValue({
          messages: [
            createMessage({
              messageId: 'msg-late-irrev',
              payload: { text: '后补一句', pureText: '后补一句' },
            }),
          ],

          batchId: 'batch-late',
        });

        const firstRunTurnEnd = jest.fn().mockResolvedValue(undefined);
        runner.invoke.mockResolvedValueOnce({
          text: '首次回复（必须投递）',
          reasoning: undefined,
          responseMessages: [],
          toolCalls: [{ toolName: blockingToolName, args: {}, result: { success: true } }],
          usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
          runTurnEnd: firstRunTurnEnd,
        });

        await service.processSingleMessage(primary);

        // 不 drain pending：新消息留给 MessageProcessor 的 checkAndProcessNewMessages 发起 follow-up job
        expect(simpleMergeService.claimPendingSnapshot).not.toHaveBeenCalled();
        // 只调用一次 Agent；首次结果直接投递
        expect(runner.invoke).toHaveBeenCalledTimes(1);
        expect(deliveryService.deliverReply).toHaveBeenCalledTimes(1);
        expect(deliveryService.deliverReply).toHaveBeenCalledWith(
          expect.objectContaining({ content: '首次回复（必须投递）' }),
          expect.anything(),
          true,
        );
        // 首次结果被采纳：必须显式触发 turn-end 生命周期
        expect(firstRunTurnEnd).toHaveBeenCalledTimes(1);
        // 只标记主消息已处理——后补的消息交给下一轮，不在本次 processedMessageIds 里
        expect(deduplicationService.markMessageAsProcessedAsync).toHaveBeenCalledWith('msg-1');
        expect(deduplicationService.markMessageAsProcessedAsync).not.toHaveBeenCalledWith(
          'msg-late-irrev',
        );
      },
    );

    it.each([
      { actionStatus: 'unknown', success: false },
      { actionStatus: 'executing', success: false },
      { actionStatus: 'blocked', actionDispatched: false },
      { actionStatus: 'succeeded', localSync: 'pending', success: false },
      { success: false, groupInvite: { actionStatus: 'unknown' } },
    ])('keeps the first turn when its action cannot be replayed: %j', async (result) => {
      runner.invoke.mockResolvedValueOnce({
        text: '结果还在核实',
        responseMessages: [],
        toolCalls: [{ toolName: 'duliday_interview_booking', args: {}, result }],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });
      await service.processSingleMessage(createMessage());
      expect(runner.invoke).toHaveBeenCalledTimes(1);
      expect(simpleMergeService.claimPendingSnapshot).not.toHaveBeenCalled();
    });

    it('拉群失败后候选人补充城市时，吸收 pending 并 replay 过期追问', async () => {
      const primary = createMessage({
        messageId: 'msg-emotion',
        payload: { text: '[表情消息]', pureText: '[表情消息]' },
      });
      const cityMessage = createMessage({
        messageId: 'msg-city',
        payload: {
          text: '我在青岛市北区，凯德新都心商圈',
          pureText: '我在青岛市北区，凯德新都心商圈',
        },
      });
      simpleMergeService.claimPendingSnapshot
        .mockResolvedValueOnce({ messages: [cityMessage], batchId: '' })
        .mockResolvedValueOnce({ messages: [], batchId: '' });

      runner.invoke
        .mockResolvedValueOnce({
          text: '方便说下你现在在哪个城市吗',
          responseMessages: [],
          toolCalls: [
            {
              toolName: 'invite_to_group',
              args: { city: '北京市' },
              result: {
                success: false,
                errorType: 'invite.city_unverified',
              },
            },
          ],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        })
        .mockResolvedValueOnce({
          text: '收到，我帮你看凯德新都心附近的岗位',
          responseMessages: [],
          toolCalls: [],
          usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
        });

      await service.processSingleMessage(primary);

      expect(runner.invoke).toHaveBeenCalledTimes(2);
      expect(runner.invoke.mock.calls[1][0]).toEqual(
        expect.objectContaining({
          messages: [
            expect.objectContaining({
              content: expect.stringContaining('青岛市北区'),
            }),
          ],
        }),
      );
      expect(deliveryService.deliverReply).toHaveBeenCalledTimes(1);
      expect(deliveryService.deliverReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: '收到，我帮你看凯德新都心附近的岗位' }),
        expect.anything(),
        true,
      );
      expect(deduplicationService.markMessageAsProcessedAsync).toHaveBeenCalledWith('msg-city');
    });

    it('报名提交前发现候选人新消息时，旧回合短路但仍吸收 pending 并 replay', async () => {
      const primary = createMessage();
      const newer = createMessage({
        messageId: 'msg-new-booking-profile',
        payload: {
          text: '姓名：王玥\n手机号：19290703760',
          pureText: '姓名：王玥\n手机号：19290703760',
        },
      });
      simpleMergeService.claimPendingSnapshot
        .mockResolvedValueOnce({ messages: [newer], batchId: '' })
        .mockResolvedValueOnce({ messages: [], batchId: '' });

      runner.invoke
        .mockResolvedValueOnce({
          text: '',
          responseMessages: [],
          toolCalls: [
            {
              toolName: 'duliday_interview_booking',
              args: {},
              // 与真实工具同源的契约对象：字段漂移会同时改变这里与生产返回值。
              result: {
                success: false,
                ...STALE_INPUT_SHORT_CIRCUIT,
              },
            },
          ],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        })
        .mockResolvedValueOnce({
          text: '已按你刚补充的资料重新核对',
          responseMessages: [],
          toolCalls: [],
          usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
        });

      await service.processSingleMessage(primary);

      expect(runner.invoke).toHaveBeenCalledTimes(2);
      expect(runner.invoke.mock.calls[1][0]).toEqual(
        expect.objectContaining({
          messages: [
            expect.objectContaining({
              content: expect.stringContaining('姓名：王玥'),
            }),
          ],
        }),
      );
      expect(deliveryService.deliverReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: '已按你刚补充的资料重新核对' }),
        expect.anything(),
        true,
      );
    });

    it('Case E2: 首次只调用 advance_stage 时仍执行 replay，合并 Agent 生成期间的新消息', async () => {
      const primary = createMessage();
      const late1 = createMessage({
        messageId: 'msg-late-stage',
        timestamp: '1713168001000',
        payload: { text: '补充一个硬约束', pureText: '补充一个硬约束' },
      });
      simpleMergeService.claimPendingSnapshot.mockResolvedValueOnce({
        messages: [late1],

        batchId: 'batch-late',
      });
      const firstRunTurnEnd = jest.fn().mockResolvedValue(undefined);
      runner.invoke
        .mockResolvedValueOnce({
          text: '首次回复（会被丢弃）',
          reasoning: undefined,
          responseMessages: [],
          toolCalls: [{ toolName: 'advance_stage', args: {} }],
          usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
          runTurnEnd: firstRunTurnEnd,
        })
        .mockResolvedValueOnce({
          text: '合并新约束后的最终回复',
          reasoning: undefined,
          responseMessages: [],
          usage: { inputTokens: 4, outputTokens: 5, totalTokens: 9 },
        });

      await service.processSingleMessage(primary);

      expect(simpleMergeService.claimPendingSnapshot).toHaveBeenCalledTimes(2);
      expect(runner.invoke).toHaveBeenCalledTimes(2);
      expect(firstRunTurnEnd).not.toHaveBeenCalled();
      expect(runner.invoke.mock.calls[1][0]).toEqual(
        expect.objectContaining({
          messages: [
            expect.objectContaining({
              role: 'user',
              content: '你好\n补充一个硬约束',
            }),
          ],
        }),
      );
      expect(deliveryService.deliverReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: '合并新约束后的最终回复' }),
        expect.anything(),
        true,
      );
      expect(deduplicationService.markMessageAsProcessedAsync).toHaveBeenCalledWith(
        'msg-late-stage',
      );
    });

    it('Case F: 首次成功提交不可逆工具 + 无副作用的其他工具，仍然按 skip 处理', async () => {
      const primary = createMessage();
      runner.invoke.mockResolvedValueOnce({
        text: '已为你安排预约',
        reasoning: undefined,
        responseMessages: [],
        toolCalls: [
          { toolName: 'duliday_job_list', args: {} },
          {
            toolName: 'duliday_interview_booking',
            args: {},
            result: { success: true, workOrderId: 12345 },
          },
        ],
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        runTurnEnd: jest.fn().mockResolvedValue(undefined),
      });

      await service.processSingleMessage(primary);

      expect(simpleMergeService.claimPendingSnapshot).not.toHaveBeenCalled();
      expect(runner.invoke).toHaveBeenCalledTimes(1);
      expect(deliveryService.deliverReply).toHaveBeenCalledTimes(1);
    });

    it('Case G: 首次只调用无副作用的工具 → 按常规路径检查 pending，无新消息则直接投递首次', async () => {
      const primary = createMessage();
      const firstRunTurnEnd = jest.fn().mockResolvedValue(undefined);
      runner.invoke.mockResolvedValueOnce({
        text: '先问下你意向',
        reasoning: undefined,
        responseMessages: [],
        toolCalls: [
          { toolName: 'duliday_job_list', args: {} },
          { toolName: 'save_image_description', args: {} },
        ],
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        runTurnEnd: firstRunTurnEnd,
      });

      await service.processSingleMessage(primary);

      expect(simpleMergeService.claimPendingSnapshot).toHaveBeenCalledTimes(1);
      expect(runner.invoke).toHaveBeenCalledTimes(1);
      expect(firstRunTurnEnd).toHaveBeenCalledTimes(1);
    });

    it('Case D: 首次 skip_reply 是 Agent 终态 → 跳过 replay，新消息留到下一轮', async () => {
      const primary = createMessage();
      const late1 = createMessage({
        messageId: 'msg-late-1',
        payload: { text: '再问一下', pureText: '再问一下' },
      });
      simpleMergeService.claimPendingSnapshot.mockResolvedValueOnce({
        messages: [late1],

        batchId: 'batch-late',
      });
      runner.invoke.mockResolvedValueOnce({
        text: '',
        reasoning: undefined,
        responseMessages: [],
        toolCalls: [
          {
            toolName: 'skip_reply',
            args: { scene: 'confirmation_closure', reason: '候选人仅确认' },
            result: { skipped: true, shortCircuited: true },
          },
        ],
        usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
      });

      await service.processSingleMessage(primary);

      expect(simpleMergeService.claimPendingSnapshot).not.toHaveBeenCalled();
      expect(runner.invoke).toHaveBeenCalledTimes(1);
      expect(wecomObservability.markReplySkipped).toHaveBeenCalledWith('msg-1');
      expect(deliveryService.deliverReply).not.toHaveBeenCalled();
      expect(deduplicationService.markMessageAsProcessedAsync).toHaveBeenCalledWith('msg-1');
      expect(deduplicationService.markMessageAsProcessedAsync).not.toHaveBeenCalledWith(
        'msg-late-1',
      );
    });
  });

  it('should delegate merged-message failures and ack pending after terminal fallback handling', async () => {
    const error = new Error('agent boom');
    runner.invoke.mockRejectedValueOnce(error);
    processingFailureService.inferErrorType.mockReturnValueOnce('merge');

    const messages = [
      createMessage(),
      createMessage({
        messageId: 'msg-2',
        payload: {
          text: '第二条消息',
          pureText: '第二条消息',
        },
      }),
    ];

    await expect(service.processMergedMessages(messages, 'batch-1')).resolves.toBe(undefined);

    expect(processingFailureService.inferErrorType).toHaveBeenCalledWith(error, 'merge');
    expect(processingFailureService.handleProcessingError).toHaveBeenCalledWith(
      error,
      expect.objectContaining({
        messageId: 'msg-2',
      }),
      expect.objectContaining({
        traceId: 'batch-1',
        batchId: 'batch-1',
        dispatchMode: 'merged',
        processedMessageIds: ['msg-1', 'msg-2'],
      }),
    );
    expect(simpleMergeService.ackPendingMessageIds).toHaveBeenCalledWith('chat-1', [
      'msg-1',
      'msg-2',
    ]);
  });

  describe('图片记忆确定性兜底（backfillMissingImageDescriptions）', () => {
    type BackfillParams = {
      imageMessageIds: string[];
      imageUrls: string[];
      visualMessageTypes: Record<string, MessageType.IMAGE | MessageType.EMOTION>;
      overrideModelId?: string;
      toolCalls?: Array<{ toolName: string; args: Record<string, unknown> }>;
      contactName: string;
      logPrefix: string;
    };
    const invokeBackfill = (params: BackfillParams) =>
      (
        service as unknown as {
          backfillMissingImageDescriptions: (p: BackfillParams) => void;
        }
      ).backfillMissingImageDescriptions(params);

    const baseParams = {
      imageMessageIds: ['img-1', 'img-2'],
      imageUrls: ['https://cdn.example.com/1.png', 'https://cdn.example.com/2.png'],
      visualMessageTypes: { 'img-1': MessageType.IMAGE, 'img-2': MessageType.IMAGE } as Record<
        string,
        MessageType.IMAGE | MessageType.EMOTION
      >,
      contactName: '张三',
      logPrefix: '[test]',
    };

    it('多模态主路径下漏调 save_image_description 的图片触发 vision 补描述', async () => {
      llm.supportsVisionInput.mockResolvedValue(true);

      invokeBackfill({
        ...baseParams,
        toolCalls: [{ toolName: 'save_image_description', args: { messageId: 'img-1' } }],
      });
      await flush();

      expect(imageDescription.describeAndUpdateAsync).toHaveBeenCalledTimes(1);
      expect(imageDescription.describeAndUpdateAsync).toHaveBeenCalledWith(
        'img-2',
        'https://cdn.example.com/2.png',
        MessageType.IMAGE,
      );
    });

    it('全部图片都已通过工具固化时不触发兜底', async () => {
      llm.supportsVisionInput.mockResolvedValue(true);

      invokeBackfill({
        ...baseParams,
        toolCalls: [
          { toolName: 'save_image_description', args: { messageId: 'img-1' } },
          { toolName: 'save_image_description', args: { messageId: 'img-2' } },
        ],
      });
      await flush();

      expect(imageDescription.describeAndUpdateAsync).not.toHaveBeenCalled();
    });

    it('全链纯文本（预描述路径）时不触发兜底，避免重复描述', async () => {
      llm.supportsVisionInput.mockResolvedValue(false);

      invokeBackfill({ ...baseParams, toolCalls: [] });
      await flush();

      expect(imageDescription.describeAndUpdateAsync).not.toHaveBeenCalled();
    });
  });
  it('does not send fallback after delivered-reply scheduling fails', async () => {
    opsEventsRecorder.recordEventDetailed.mockResolvedValueOnce('duplicate');
    followUpScheduler.removeSupersededPendingJobs.mockRejectedValueOnce(
      new Error('queue unavailable'),
    );
    runner.invoke.mockResolvedValueOnce({
      text: '你可以发个位置，我帮你看附近合适的门店。',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      toolCalls: [],
    });
    await service.processSingleMessage(createMessage());
    expect(deliveryService.deliverReply).toHaveBeenCalledTimes(1);
    expect(processingFailureService.handleProcessingError).not.toHaveBeenCalled();
  });
  it('queues a direct input when durable membership cannot be acquired', async () => {
    replyTurns.open.mockRejectedValue(new ReplyDeferredError('membership_unconfirmed'));
    const message = createMessage();
    await service.processSingleMessage(message);
    expect(simpleMergeService.addMessage).toHaveBeenCalledWith(message);
    expect(replyTurns.acked).not.toHaveBeenCalled();
  });
});

function createMessage(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    orgId: 'corp-1',
    token: 'token-1',
    botId: 'bot-1',
    botUserId: 'manager-1',
    imBotId: 'im-bot-1',
    chatId: 'chat-1',
    imContactId: 'im-contact-1',
    messageType: MessageType.TEXT,
    messageId: 'msg-1',
    timestamp: '1713168000000',
    isSelf: false,
    source: MessageSource.MOBILE_PUSH,
    contactType: ContactType.PERSONAL_WECHAT,
    payload: {
      text: '你好',
      pureText: '你好',
    },
    contactName: '张三',
    externalUserId: 'external-user-1',
    _apiType: 'enterprise',
    ...overrides,
  } as InboundMessage;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
