import { Injectable, Optional } from '@nestjs/common';
import {
  INPUT_SEMANTIC_GUARD_MODE,
  type InputRiskType,
  type InputSemanticGuardMode,
} from '@shared-types/guardrail.contract';
import { AgentTracerService } from '@observability/agent-tracer.service';
import { INPUT_RISK_RULES } from './input-rule-catalog';
import { buildInputRiskEvaluation } from './input-risk-evaluation';
import {
  RiskInterceptService,
  type PreAgentRiskPrecheckResult,
  type RiskInterceptEvaluation,
  type RiskInterceptInput,
} from './risk-intercept.service';
import {
  SemanticRiskScreenService,
  type SemanticScreenOutcome,
} from './semantic-risk-screen.service';
import type { InputGuardrailDecision, InputGuardrailRequest } from './types';

/** 本轮转人工结论由谁给出：语义判定、关键词规则，或语义判定失败后的关键词兜底。 */
type InputRiskDecisionSource = 'semantic' | 'keyword' | 'keyword_fallback';

/**
 * Input guardrail 编排入口。
 *
 * 这里不放具体检测规则：关键词规则在 RiskInterceptService，语义判定（TypeSafe Jev）在
 * SemanticRiskScreenService。SemanticRiskConfig 直接启用 enforce，按语义判定转人工。
 * 缺少凭据、超时或报错时使用关键词规则。shadow 供异步对照，off 仅使用关键词。
 * prompt injection 由 PromptInjectionDetector + PromptSecurityObserverService 在 preparation 阶段处理。
 */
@Injectable()
export class InputGuardrailService {
  constructor(
    @Optional() private readonly riskIntercept?: RiskInterceptService,
    @Optional() private readonly semanticScreen?: SemanticRiskScreenService,
    @Optional() private readonly tracer?: AgentTracerService,
  ) {}

  async evaluate(input: InputGuardrailRequest): Promise<InputGuardrailDecision> {
    const risk = await this.evaluateInputRisk(input);
    if (!risk.hit) {
      return { decision: 'pass' };
    }

    return {
      decision: 'handoff',
      source: 'input_risk',
      disposition: 'side_effects',
      reasonCode: risk.riskType ?? 'input_risk',
      riskType: risk.riskType,
      riskLabel: risk.label,
      reason: risk.reason,
      inspectedText: input.scanContent,
      sideEffects: risk.sideEffect ? [risk.sideEffect] : [],
    };
  }

  async evaluateInputRisk(input: RiskInterceptInput): Promise<RiskInterceptEvaluation> {
    const keyword: RiskInterceptEvaluation = this.riskIntercept
      ? await this.riskIntercept.evaluate(input)
      : { hit: false };
    const mode = this.semanticScreen?.mode ?? INPUT_SEMANTIC_GUARD_MODE.OFF;
    if (mode === INPUT_SEMANTIC_GUARD_MODE.OFF || !this.semanticScreen) return keyword;

    if (mode === INPUT_SEMANTIC_GUARD_MODE.SHADOW) {
      // 不 await：影子打分只为对照，失败或变慢都不能影响本轮。
      void this.shadowScreen(this.semanticScreen, input, keyword).catch(() => undefined);
      return keyword;
    }

    const outcome = await this.semanticScreen.screen(input);
    if (outcome.status !== 'ok') {
      const source = outcome.status === 'failed' ? 'keyword_fallback' : 'keyword';
      this.emitScreen(mode, outcome, source, keyword, keyword);
      return keyword;
    }

    const decision = outcome.riskType
      ? buildInputRiskEvaluation({
          rule: INPUT_RISK_RULES[outcome.riskType],
          reason: `语义判定命中：${INPUT_RISK_RULES[outcome.riskType].riskLabel} ${outcome.riskScore?.toFixed(2)}（${outcome.model}）`,
          content: input.scanContent.trim(),
          source: 'semantic_intercept',
        })
      : ({ hit: false } satisfies RiskInterceptEvaluation);
    this.emitScreen(mode, outcome, 'semantic', keyword, decision);
    return decision;
  }

  async precheckInputRisk(input: RiskInterceptInput): Promise<PreAgentRiskPrecheckResult> {
    const evaluation = await this.evaluateInputRisk(input);
    if (!evaluation.hit) {
      return { hit: false };
    }
    return {
      hit: true,
      riskType: evaluation.riskType,
      reason: evaluation.reason,
      label: evaluation.label,
    };
  }

  private async shadowScreen(
    screen: SemanticRiskScreenService,
    input: RiskInterceptInput,
    keyword: RiskInterceptEvaluation,
  ): Promise<void> {
    const outcome = await screen.screen(input);
    if (outcome.status === 'skipped' && outcome.skipReason === 'empty_input') return;
    this.emitScreen(INPUT_SEMANTIC_GUARD_MODE.SHADOW, outcome, 'keyword', keyword, keyword);
  }

  /** 每次语义判定都落 `inbound_semantic_screen`：只记分数与结论，不含消息原文。 */
  private emitScreen(
    mode: Exclude<InputSemanticGuardMode, 'off'>,
    outcome: SemanticScreenOutcome,
    decisionSource: InputRiskDecisionSource,
    keyword: RiskInterceptEvaluation,
    final: RiskInterceptEvaluation,
  ): void {
    if (!this.tracer || !this.semanticScreen) return;
    const riskTypeOf = (evaluation: RiskInterceptEvaluation): InputRiskType | null =>
      evaluation.hit ? (evaluation.riskType ?? null) : null;
    this.tracer.emit({
      type: 'inbound_semantic_screen',
      mode,
      status: outcome.status,
      decisionSource,
      threshold: this.semanticScreen.threshold,
      model: outcome.status === 'ok' ? outcome.model : this.semanticScreen.model,
      latencyMs: outcome.status === 'skipped' ? undefined : outcome.latencyMs,
      scores: outcome.status === 'ok' ? outcome.scores : undefined,
      semanticRiskType: outcome.status === 'ok' ? outcome.riskType : undefined,
      keywordRiskType: riskTypeOf(keyword),
      finalRiskType: riskTypeOf(final),
      skipReason: outcome.status === 'skipped' ? outcome.skipReason : undefined,
      errorKind: outcome.status === 'failed' ? outcome.errorKind : undefined,
    });
  }
}
