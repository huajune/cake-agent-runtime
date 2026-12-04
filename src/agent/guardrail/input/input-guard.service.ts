import { Injectable, Optional } from '@nestjs/common';
import {
  INPUT_SEMANTIC_GUARD_MODE,
  type InputSemanticGuardMode,
} from '@shared-types/guardrail.contract';
import { AgentTracerService } from '@observability/agent-tracer.service';
import { INPUT_RISK_RULES } from './handoff/risks';
import {
  SemanticRiskScreenService,
  type SemanticScreenOutcome,
} from './handoff/jev-screen.service';
import type {
  InputGuardrailDecision,
  InputGuardrailRequest,
  PreAgentRiskPrecheckResult,
} from './types';

/** Jev 命中时在生成前转人工。其余回合进入 Agent loop，由模型结合对话和工具处理。 */
@Injectable()
export class InputGuardrailService {
  constructor(
    private readonly semanticScreen: SemanticRiskScreenService,
    @Optional() private readonly tracer?: AgentTracerService,
  ) {}

  async evaluate(input: InputGuardrailRequest): Promise<InputGuardrailDecision> {
    const { mode } = this.semanticScreen;
    if (mode === INPUT_SEMANTIC_GUARD_MODE.OFF) return { decision: 'pass' };
    if (mode === INPUT_SEMANTIC_GUARD_MODE.SHADOW) {
      void this.semanticScreen
        .screen(input)
        .then((outcome) => this.emitScreen(mode, outcome))
        .catch(() => undefined);
      return { decision: 'pass' };
    }

    const outcome = await this.semanticScreen.screen(input);
    this.emitScreen(mode, outcome);
    if (outcome.status !== 'ok' || !outcome.riskType) return { decision: 'pass' };

    const rule = INPUT_RISK_RULES[outcome.riskType].catalog;
    const reason = `语义判定命中：${rule.riskLabel} ${outcome.riskScore?.toFixed(2)}（${outcome.model}）`;
    return {
      decision: 'handoff',
      source: 'input_risk',
      disposition: 'side_effects',
      reasonCode: rule.riskType,
      riskType: rule.riskType,
      riskLabel: rule.riskLabel,
      reason,
      inspectedText: input.scanContent,
      sideEffects: [
        {
          kind: 'conversation_risk',
          source: 'semantic_intercept',
          riskType: rule.riskType,
          riskLabel: rule.riskLabel,
          summary: rule.summary,
          reason,
          currentMessageContent: input.scanContent.trim(),
        },
      ],
    };
  }

  async precheckInputRisk(input: InputGuardrailRequest): Promise<PreAgentRiskPrecheckResult> {
    const decision = await this.evaluate(input);
    return decision.decision === 'handoff'
      ? {
          hit: true,
          riskType: decision.riskType,
          reason: decision.reason,
          label: decision.riskLabel,
        }
      : { hit: false };
  }

  private emitScreen(
    mode: Exclude<InputSemanticGuardMode, 'off'>,
    outcome: SemanticScreenOutcome,
  ): void {
    const scored = outcome.status === 'ok';
    const riskType = mode === 'enforce' && scored ? outcome.riskType : null;
    this.tracer?.emit({
      type: 'inbound_semantic_screen',
      mode,
      status: outcome.status,
      decisionSource: riskType ? 'semantic' : 'agent_loop',
      threshold: this.semanticScreen.threshold,
      model: scored ? outcome.model : this.semanticScreen.model,
      latencyMs: outcome.status === 'skipped' ? undefined : outcome.latencyMs,
      scores: scored ? outcome.scores : undefined,
      semanticRiskType: scored ? outcome.riskType : undefined,
      finalRiskType: riskType,
      errorKind: outcome.status === 'failed' ? outcome.errorKind : undefined,
    });
  }
}
