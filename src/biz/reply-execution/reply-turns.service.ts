import { toErrorMessage } from '@infra/utils/error.util';
import { withExecutionSignal } from '@infra/utils/execution-signal';
import { businessTenant } from '@infra/supabase/business-tenant';
import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ActionMode } from '../action-execution/action-execution.types';
import { ReplyTurnsRepository } from './reply-turns.repository';
import {
  ReplyDeferredError,
  type ReplyTurn,
  type ReplyTurnScope,
  type ReplyDeliverySummary,
} from './reply-execution.types';
import {
  REPLY_TURN_OPERATION,
  REPLY_TURN_STATUS,
  REPLY_DELIVERY_POLICY,
} from '@biz/reply-execution/reply-execution.constants';
import { ACTION_MODE, isActionMode } from '@shared-types/action-execution.contract';
import type { ReplyReviewReason, ReplyTurnOperation } from './reply-execution.constants';

const RETENTION_MS = 90 * 86400_000;

@Injectable()
export class ReplyTurnsService {
  private readonly logger = new Logger(ReplyTurnsService.name);
  readonly mode: ActionMode;
  private readonly cutover: number | null;
  constructor(
    readonly repository: ReplyTurnsRepository,
    config: ConfigService,
  ) {
    this.mode = config.get<ActionMode>('ACTION_EXECUTION_MODE', ACTION_MODE.OBSERVE);
    const value = config.get<string>('ACTION_EXECUTION_CUTOVER_AT');
    this.cutover = value ? Date.parse(value) : null;
    if (
      !isActionMode(this.mode) ||
      (this.cutover !== null && !Number.isFinite(this.cutover)) ||
      (this.mode === ACTION_MODE.EXECUTE && this.cutover === null)
    ) {
      throw new Error('Reply execution requires a valid mode and durable cutover boundary');
    }
  }

  async open(
    scope: ReplyTurnScope,
    inputIds: string[],
    inputOccurredAt: string,
    recovery: Record<string, unknown>,
  ): Promise<ReplyTurn | undefined> {
    if (this.mode !== ACTION_MODE.EXECUTE && this.cutover === null) return undefined;
    const occurred = Date.parse(inputOccurredAt);
    if (
      this.mode === ACTION_MODE.EXECUTE &&
      (!Number.isFinite(occurred) ||
        occurred < this.cutover! ||
        occurred < Date.now() - RETENTION_MS ||
        occurred > Date.now() + 60000)
    ) {
      throw new ReplyDeferredError('input_outside_recovery_boundary');
    }
    if (!inputIds.length || inputIds.some((id) => !id?.trim()))
      throw new ReplyDeferredError('missing_input_membership');
    if (
      !recovery.primary ||
      typeof recovery.primary !== 'object' ||
      Array.isArray(recovery.primary) ||
      recovery.task !== undefined
    )
      throw new ReplyDeferredError('primary_reply_input_required');
    try {
      const turn = await this.repository.transition(REPLY_TURN_OPERATION.OPEN, {
        ...scope,
        inputIds: [...new Set(inputIds)],
        inputOccurredAt,
        recovery: this.inputContext(recovery),
        deliveryPolicy: REPLY_DELIVERY_POLICY.SINGLE_PASS,
        logicalTurnId: randomUUID(),
        owner: randomUUID(),
        mode: this.mode,
      });
      if (!turn) return undefined;
      if (turn.mode !== ACTION_MODE.EXECUTE) {
        if (this.mode === ACTION_MODE.EXECUTE)
          throw new ReplyDeferredError('observation_turn_requires_cutover_review');
        this.logger.debug(`reply.observe ${turn.logicalTurnId}`);
        return undefined;
      }
      if (Date.parse(turn.inputOccurredAt) < Date.now() - RETENTION_MS)
        throw new ReplyDeferredError('recovery_expired');
      return turn;
    } catch (error) {
      if (error instanceof ReplyDeferredError) throw error;
      if (this.mode === ACTION_MODE.EXECUTE || this.cutover !== null)
        throw new ReplyDeferredError('membership_unconfirmed');
      this.logger.warn('reply.would_block membership_unconfirmed');
      return undefined;
    }
  }

  /** Renew only the current worker's unexpired DB fence. A delayed heartbeat cannot revive a lost turn. */
  async withGenerationLease<T>(
    turn: ReplyTurn,
    assertOwned: (() => Promise<void>) | undefined,
    work: (assertActive: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let renewing: Promise<void> | undefined;
    const stop = (error: unknown): void => {
      if (controller.signal.aborted) return;
      clearInterval(timer);
      controller.abort(new ReplyDeferredError('renew_not_confirmed', error));
      this.logger.warn(`reply.renew_failed ${turn.logicalTurnId}: ${String(error)}`);
    };
    const timer = setInterval(() => {
      if (renewing) return;
      renewing = (async () => {
        await assertOwned?.();
        controller.signal.throwIfAborted();
        const current = await this.update(turn, REPLY_TURN_OPERATION.RENEW);
        if (
          current.status === REPLY_TURN_STATUS.SETTLED ||
          current.status === REPLY_TURN_STATUS.ACKED
        )
          clearInterval(timer);
      })()
        .catch(stop)
        .finally(() => {
          renewing = undefined;
        });
    }, 60_000);
    timer.unref();
    const assertActive = async (): Promise<void> => {
      controller.signal.throwIfAborted();
      try {
        await assertOwned?.();
      } catch (error) {
        stop(error);
      }
      controller.signal.throwIfAborted();
    };
    try {
      // Wait for in-flight actions to finish recording evidence before releasing the worker.
      return await withExecutionSignal(controller.signal, () => work(assertActive));
    } finally {
      clearInterval(timer);
      await renewing;
    }
  }

  async recordFailure(turn: ReplyTurn, stage: string, cause?: string): Promise<void> {
    try {
      await this.update(turn, REPLY_TURN_OPERATION.RECORD_FAILURE, { failure: { stage, cause } });
    } catch {
      this.logger.warn(`reply.failure_evidence_unavailable ${turn.logicalTurnId}`);
    }
  }

  closeModelOutage(turn: ReplyTurn, models: readonly string[]): Promise<ReplyTurn> {
    return this.update(turn, REPLY_TURN_OPERATION.CLOSE_MODEL_OUTAGE, { models });
  }

  requestReview(turn: ReplyTurn, reviewReason: ReplyReviewReason): Promise<ReplyTurn> {
    return this.update(turn, REPLY_TURN_OPERATION.REQUEST_REVIEW, { reviewReason });
  }
  reviewNotified(turn: ReplyTurn): Promise<ReplyTurn> {
    return this.update(turn, REPLY_TURN_OPERATION.REVIEW_NOTIFIED);
  }
  async saveEffects(
    turn: ReplyTurn,
    effects: Record<string, unknown>,
    segments?: string[],
    processingCapture?: Record<string, unknown>,
  ): Promise<ReplyTurn> {
    if (segments)
      return this.update(turn, REPLY_TURN_OPERATION.SAVE_REPLY, {
        effects,
        segments,
        ...(processingCapture ? { processingCapture } : {}),
      });
    return this.update(turn, REPLY_TURN_OPERATION.SAVE_EFFECTS, { effects });
  }
  resumeDelivery(turn: ReplyTurn): Promise<ReplyTurn> {
    return this.update(turn, REPLY_TURN_OPERATION.RESUME_DELIVERY, { newOwner: randomUUID() });
  }
  saveLateEffects(turn: ReplyTurn, effects: Record<string, unknown>): Promise<ReplyTurn> {
    return this.update(turn, REPLY_TURN_OPERATION.SAVE_LATE_EFFECTS, { effects });
  }
  async startDelivery(turn: ReplyTurn): Promise<ReplyTurn> {
    return this.update(turn, REPLY_TURN_OPERATION.START_DELIVERY);
  }
  async assertInputActive(turn: ReplyTurn): Promise<void> {
    await this.update(turn, REPLY_TURN_OPERATION.CHECK_INPUT);
  }
  async interrupt(turn: ReplyTurn): Promise<ReplyTurn> {
    return this.update(turn, REPLY_TURN_OPERATION.INTERRUPT);
  }
  async settle(turn: ReplyTurn, deliveryResult?: ReplyDeliverySummary): Promise<ReplyTurn> {
    return this.update(turn, REPLY_TURN_OPERATION.SETTLE, { deliveryResult });
  }
  async acked(
    turn: ReplyTurn,
    afterReplyHandled = false,
    deliveredReplyHandled = false,
  ): Promise<ReplyTurn> {
    return this.update(turn, REPLY_TURN_OPERATION.ACK, {
      afterReplyHandled,
      deliveredReplyHandled,
    });
  }
  async defer(turn: ReplyTurn): Promise<void> {
    await this.update(turn, REPLY_TURN_OPERATION.DEFER);
  }
  async completeProjection(turn: ReplyTurn): Promise<void> {
    await this.update(turn, REPLY_TURN_OPERATION.PROJECT);
  }
  private inputContext(recovery: Record<string, unknown>): Record<string, unknown> {
    const primary = recovery.primary as Record<string, unknown>;
    const tenantId = businessTenant();
    // Capture the verified tenant and route so recovery can finish the original input.
    const keys = [
      'connectionId',
      'strideTarget',
      'memoryCorpId',
      'acceptedScope',
      'orgId',
      'imBotId',
      'chatId',
      'imContactId',
      'externalUserId',
      'imRoomId',
      'groupId',
      '_apiType',
    ];
    return {
      ...(tenantId !== undefined && { tenantId }),
      ...(typeof recovery.traceId === 'string' ? { traceId: recovery.traceId } : {}),
      primary: Object.fromEntries(
        keys.filter((key) => primary[key] !== undefined).map((key) => [key, primary[key]]),
      ),
    };
  }

  private async update(
    turn: ReplyTurn,
    operation: ReplyTurnOperation,
    extra: Record<string, unknown> = {},
  ): Promise<ReplyTurn> {
    try {
      const { corpId, accountId, chatId, logicalTurnId, owner, fence, reviewReason } = turn;
      const next = await this.repository.transition(operation, {
        corpId,
        accountId,
        chatId,
        logicalTurnId,
        owner,
        fence,
        reviewReason,
        ...extra,
      });
      if (!next) throw new Error('turn_missing');
      return next;
    } catch (cause) {
      this.logger.warn(
        `reply.transition_failed turn=${turn.logicalTurnId} operation=${operation} cause=${toErrorMessage(cause)}`,
      );
      throw new ReplyDeferredError(`${operation}_not_confirmed`, cause);
    }
  }
}
