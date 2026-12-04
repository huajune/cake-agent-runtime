import {
  INPUT_SEMANTIC_GUARD_MODE,
  type InputSemanticGuardMode,
} from '@shared-types/guardrail.contract';

/** 入站风险判定参数。换模型或阈值时，用 eval:input-semantic-guard 重跑业务样本。 */
export class SemanticRiskConfig {
  mode: InputSemanticGuardMode = INPUT_SEMANTIC_GUARD_MODE.ENFORCE;
  model = 'jev-1.14.0';
  threshold = 0.7;
  timeoutMs = 1_500;
}
