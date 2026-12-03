import type { EvalCase } from '../../scripts/eval-input-semantic-guard/cases';
import { summarizeRuns } from '../../scripts/eval-input-semantic-guard/run';

const fixture: EvalCase = {
  id: 'handoff',
  set: 'main',
  text: '请转人工',
  labels: ['human_handoff_request'],
  group: 'canonical',
};
const keyword = { id: fixture.id, keywordHit: true, keywordRiskType: 'human_handoff_request' };
const handoff = { riskType: 'human_handoff_request', maxRisk: 0.9 };

describe('input semantic guard evaluation report', () => {
  it('keeps failed calls out of predictions and stability comparisons', () => {
    const report = summarizeRuns(
      [fixture],
      [{ ...keyword, semantic: [{ failed: 'timeout' }, handoff] }],
    );
    expect(report).toMatchObject({
      main: { cases: 1, semantic: { predictions: 1, recall: '100.0%', falseNegative: 0 } },
      failures: 1,
      comparedCases: 0,
      decisionFlips: null,
      errors: [{ id: fixture.id, semantic: ['timeout', 'human_handoff_request@0.90'] }],
    });
  });

  it('counts a flip between two successful decisions on the same case', () => {
    const report = summarizeRuns(
      [fixture],
      [{ ...keyword, semantic: [handoff, { riskType: null, maxRisk: 0.6 }] }],
    );
    expect(report).toMatchObject({
      main: { cases: 1, semantic: { predictions: 2, recall: '50.0%', falseNegative: 1 } },
      failures: 0,
      comparedCases: 1,
      decisionFlips: 1,
    });
  });
});
