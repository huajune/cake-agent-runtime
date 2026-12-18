import { Injectable, Logger } from '@nestjs/common';
import { AlertLevel } from '@enums/alert.enum';
import { toErrorMessage } from '@infra/utils/error.util';
import { AlertNotifierService } from '@notification/services/alert-notifier.service';
import {
  GUARDRAIL_ACTION,
  GUARDRAIL_PRIORITY,
  GUARDRAIL_DATA_SENSITIVITY,
} from '@shared-types/guardrail.contract';
import { GuardContextService } from './guard-context.service';
import { decideOutput, resolveFindings } from './decision';
import { isOutputRuleId } from './output-rule-catalog';
import { JevEvaluatorService } from './jev/evaluator.service';
import { detectSemanticOutputFindings } from './jev/questions';
import { hasInternalMarkers } from './fallback/internal';
import { hasOutputProtocol } from '@agent/runner/model-output-artifacts';
import { LOCAL_RULES } from './topics';
import type {
  OutputGuardInput,
  OutputGuardDecision,
  OutputGuardContext,
  OutputFindings,
  RuleContradiction,
} from './types';

@Injectable()
export class OutputGuardrailService {
  private readonly logger = new Logger(OutputGuardrailService.name);
  private readonly warnedUnknownOverrideRuleIds = new Set<string>();

  constructor(
    private readonly context: GuardContextService,
    private readonly jev: JevEvaluatorService,
    private readonly alertNotifier: AlertNotifierService,
  ) {}

  async check(input: OutputGuardInput): Promise<OutputGuardDecision> {
    const reply = input.reply?.trim() ?? '';
    if (!reply) return decideOutput({ hit: false, contradictions: [] });
    const context = await this.context.load(input, reply);
    const result = await this.evaluate(context);
    return decideOutput(result, context.replyText === reply ? undefined : context.replyText);
  }

  /** 对已准备好的事实应用出站策略并上报告警。 */
  async evaluate(input: OutputGuardContext): Promise<OutputFindings> {
    for (const id of Object.keys(input.hardRuleOverrides ?? {})) {
      if (!isOutputRuleId(id) && !this.warnedUnknownOverrideRuleIds.has(id)) {
        this.warnedUnknownOverrideRuleIds.add(id);
        this.logger.warn('[ReplyFactGuard] 忽略未知 hardRuleOverrides ruleId: ' + id);
      }
    }
    const result = await evaluateOutputFindings(input, this.jev);
    if (result.hit) this.report(input, result.contradictions);
    return result;
  }

  private report(params: OutputGuardContext, effectiveContradictions: RuleContradiction[]): void {
    const hasNonSendable = effectiveContradictions.some((c) => c.currentReplySendable === false);
    const hasRepair = effectiveContradictions.some((c) => c.action === GUARDRAIL_ACTION.REPAIR);
    const preview = effectiveContradictions.some(
      (rule) => rule.dataSensitivity === GUARDRAIL_DATA_SENSITIVITY.HIGH,
    )
      ? '[已脱敏]'
      : params.replyText.slice(0, 80);
    const actionLabel = hasNonSendable ? 'veto_current_reply' : hasRepair ? 'repair' : 'warn';

    this.logger.warn(
      `[ReplyFactGuard] 命中事实矛盾: chatId=${params.chatId ?? '-'}, userId=${params.userId ?? '-'}, action=${
        actionLabel
      }, rules=${effectiveContradictions
        .map((c) => c.ruleId)
        .join(',')}, replyPreview="${preview}"${params.silent ? ' [silent]' : ''}`,
    );

    // silent（advisory 调试流量）：只返回裁决，runner 不写生产守卫日志。
    if (params.silent) return;

    const p0Contradictions = effectiveContradictions.filter(
      (contradiction) =>
        contradiction.severity === GUARDRAIL_PRIORITY.P0 &&
        contradiction.currentReplySendable === false,
    );
    if (p0Contradictions.length > 0) {
      void this.alertNotifier
        .sendAlert({
          code: 'output_guardrail_p0_intercepted',
          severity: AlertLevel.ERROR,
          summary: '出站守卫拦截 P0 回复事故',
          source: {
            subsystem: 'agent',
            component: 'output-guardrail',
            action: 'intercept_p0_reply',
          },
          scope: {
            messageId: params.traceId,
            chatId: params.chatId,
            userId: params.userId,
            contactName: params.contactName,
          },
          impact: {
            userVisible: false,
            requiresHumanIntervention: false,
          },
          diagnostics: {
            category: 'p0_guardrail_interception',
            payload: {
              ruleIds: p0Contradictions.map((contradiction) => contradiction.ruleId),
              currentReplySendable: false,
            },
          },
          dedupe: {
            key: `output_guardrail_p0_intercepted:${p0Contradictions
              .map((contradiction) => contradiction.ruleId)
              .sort()
              .join(',')}`,
          },
        })
        .catch((error: unknown) => {
          this.logger.warn(`[ReplyFactGuard] P0 告警发送失败: ${toErrorMessage(error)}`);
        });
    }
  }
}

/** 线上审查与离线评测共用相同的执行顺序和覆盖策略。 */
export async function evaluateOutputFindings(
  input: OutputGuardContext,
  jev: Pick<JevEvaluatorService, 'assess'>,
): Promise<OutputFindings> {
  const text = input.replyText?.trim();
  if (!text) return { hit: false, contradictions: [] };
  const local = LOCAL_RULES.map((rule) => rule.detect(input, text)).filter((hit) => hit !== null);
  // 使用原始待发稿。表单裁剪、脱敏、语义低分及降级都不能跳过协议检查。
  const protocolLeak = hasOutputProtocol(text);
  const semantic = await jev.assess(input);
  const localHits = [...(semantic.localHits ?? [])];
  if (protocolLeak || hasInternalMarkers(text)) localHits.push('internal_output_leak');
  let overrides = input.hardRuleOverrides;
  if (protocolLeak && overrides?.internal_output_leak) {
    overrides = { ...overrides };
    delete overrides.internal_output_leak;
  }
  const result = resolveFindings(
    [...local, ...detectSemanticOutputFindings(semantic.scores, input.toolCalls ?? [], localHits)],
    overrides,
  );
  if (protocolLeak) result.protocolLeak = true;
  if (semantic.semanticReview) result.semanticReview = semantic.semanticReview;
  if (semantic.fallback) result.semanticFallback = semantic.fallback;
  if (semantic.status === 'unavailable')
    return { ...result, semanticUnavailable: semantic.errorKind };
  if (semantic.reasoningOnly) {
    return { ...result, reasoningOnly: true };
  }
  return result;
}
