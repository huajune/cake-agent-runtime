import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { localFallbackChecks } from '../../src/agent/guardrail/output/fallback';
import { JevEvaluatorService } from '../../src/agent/guardrail/output/jev/evaluator.service';
import { evaluateOutputFindings } from '../../src/agent/guardrail/output/output-guardrail.service';
import { decideOutput } from '../../src/agent/guardrail/output/decision';
import { TypesafeClientService } from '../../src/infra/typesafe/typesafe-client.service';
import { TypesafeRequestError } from '../../src/infra/typesafe/typesafe.types';
import { regressionCases } from './runtime';
import { HOLDOUT } from './holdout';

class OfflineClient extends TypesafeClientService {
  override async systemOne(): Promise<never> {
    throw new TypesafeRequestError('timeout', 'Synthetic Jev outage');
  }
}

export async function evaluateOutage(out: string | undefined, validateOnly: boolean) {
  const suites = { main: regressionCases(), holdout: HOLDOUT };
  if (validateOnly) {
    console.log(
      'Local outage rules:',
      localFallbackChecks.size,
      'drafts:',
      suites.main.length + suites.holdout.length,
    );
    return;
  }
  if (!out) throw new Error('Specify --out DIRECTORY');
  Logger.overrideLogger(false);
  const evaluator = new JevEvaluatorService(new OfflineClient(new ConfigService()));
  mkdirSync(out, { recursive: true });
  let mismatches = 0;
  for (const [suite, cases] of Object.entries(suites)) {
    const rows = [];
    const counts = Object.fromEntries(
      [...localFallbackChecks.keys()].map((id) => [id, { tp: 0, fp: 0, fn: 0, tn: 0 }]),
    );
    for (const sample of cases) {
      const findings = await evaluateOutputFindings(
        { historyAvailable: true, ...sample.input, silent: true },
        evaluator,
      );
      const decision = decideOutput(findings);
      if (findings.semanticUnavailable) throw new Error('Local check failed: ' + sample.id);
      const hits = decision.ruleIds;
      for (const id of sample.labeled) {
        if (!counts[id]) continue;
        const positive = sample.expected.includes(id);
        const detected = hits.includes(id);
        if (positive) counts[id][detected ? 'tp' : 'fn']++;
        else counts[id][detected ? 'fp' : 'tn']++;
      }
      rows.push({
        id: sample.id,
        expected: sample.expected,
        labeled: sample.labeled,
        hits,
        decision: decision.decision,
        fallback: findings.semanticFallback,
      });
    }
    writeFileSync(
      join(out, suite + '.jsonl'),
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    );
    writeFileSync(join(out, suite + '-counts.json'), JSON.stringify(counts, null, 2) + '\n');
    console.log(suite, cases.length, counts);
    mismatches += Object.values(counts).reduce((sum, rule) => sum + rule.fp + rule.fn, 0);
  }
  if (mismatches) throw new Error(`Local outage label mismatches: ${mismatches}`);
}
