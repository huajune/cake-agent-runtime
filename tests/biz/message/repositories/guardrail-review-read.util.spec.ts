import {
  readGuardrailTrace,
  readGuardViolations,
  readOutputOutcome,
} from '@biz/message/repositories/guardrail-review-read.util';
import type { GuardViolation } from '@shared-types/guardrail.contract';

describe('guardrail historical read boundary', () => {
  it('按首审和二审恢复逐题分，越界概率与旧快照不伪造分数', () => {
    const review = {
      model: 'jev-1.14.0',
      threshold: 0.7,
      scores: { internal_output_leak__internal_name: 0.05 },
    };
    const fallback = {
      errorKinds: ['timeout'],
      localRuleIds: [],
      degradedRuleIds: [],
      failedLocalRuleIds: [],
    };
    const trace = {
      steps: [
        { stage: 'first', decision: 'repair', protocolLeak: true },
        { stage: 'revised', decision: 'pass', semanticFallback: fallback },
      ],
      repaired: true,
    };
    const result = readGuardrailTrace(trace, {
      first: { ...review, scores: { bad: 2 } },
      revised: review,
    });
    expect(result?.steps[0].protocolLeak).toBe(true);
    expect(result?.steps[0].semanticReview).toBeUndefined();
    expect(result?.steps[1]).toMatchObject({ semanticReview: review, semanticFallback: fallback });
    expect(readGuardrailTrace(trace)?.steps[1].semanticReview).toBeUndefined();
  });

  it('reads old JSONB review steps without deriving a handoff from old block', () => {
    const value = readGuardrailTrace({
      steps: [
        { stage: 'first', decision: 'revise' },
        { stage: 'revised', decision: 'block' },
      ],
      repaired: true,
      finalDecision: 'block',
      reasonCode: 'repair_exhausted',
    });
    expect(value?.steps.map((step) => step.decision)).toEqual(['repair', 'repair']);
    expect(value?.finalOutcome).toBeUndefined();
    expect(value?.legacyFinalDecision).toBe('block');
  });

  it('recognizes the historical meta narration silence and legacy pass/observe', () => {
    expect(readOutputOutcome('block', 'meta_narration_silenced')).toBe('skipped');
    expect(
      readGuardrailTrace({
        steps: [],
        repaired: false,
        finalDecision: 'block',
        reasonCode: 'meta_narration_silenced|override:meta_narration_reply:repair',
      }),
    ).toMatchObject({ finalOutcome: 'skipped' });
    expect(readOutputOutcome('pass')).toBe('reply');
    expect(readOutputOutcome('observe')).toBe('reply');
    expect(readOutputOutcome('repair')).toBeUndefined();
    expect(readOutputOutcome('handoff')).toBe('handoff');
  });

  it('does not invent a final outcome for a current advisory review', () => {
    expect(
      readGuardrailTrace({ steps: [{ stage: 'first', decision: 'repair' }], repaired: false })
        ?.finalOutcome,
    ).toBeUndefined();
  });

  it('reads historical recoverability only at the boundary and prefers the new explicit flag', () => {
    const old = [
      { type: 'leak', recoverability: 'non_recoverable' },
      { type: 'tone', recoverability: 'recoverable' },
      { type: 'changed', recoverability: 'recoverable', allowFailOpen: false },
    ] as unknown as GuardViolation[];
    expect(readGuardViolations(old)).toEqual([
      { type: 'leak', allowFailOpen: false },
      { type: 'tone', allowFailOpen: true },
      { type: 'changed', allowFailOpen: false },
    ]);
  });
});
