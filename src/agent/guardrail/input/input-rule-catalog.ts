import type { GuardrailCatalogEntry } from '../catalog.types';
import { INPUT_RISK_RULE_ORDER } from './handoff/risks';
import { PROMPT_INJECTION_RULES } from './prompt-injection/rules';

export const INPUT_GUARDRAIL_CATALOG: readonly GuardrailCatalogEntry[] = [
  ...PROMPT_INJECTION_RULES,
  ...INPUT_RISK_RULE_ORDER,
];
