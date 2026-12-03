/**
 * 入站语义判定离线评测：同一批合成样本分别跑现有关键词规则与生产语义判定代码
 * （SemanticRiskScreenService：同一套问题、脱敏、阈值），输出“该不该转人工”的精确率/召回率。
 *
 * 用法：
 *   TYPESAFE_API_KEY=... pnpm run eval:input-semantic-guard [-- --repeats 2 --threshold 0.7 --out report.json]
 *
 * 只发送 cases.ts 中的合成文本，不读取生产数据。改判据、换模型版本或调阈值前后各跑一次。
 */
import { writeFileSync } from 'node:fs';
import { ConfigService } from '@nestjs/config';
import { RiskInterceptService } from '../../src/agent/guardrail/input/risk-intercept.service';
import { SemanticRiskScreenService } from '../../src/agent/guardrail/input/semantic-risk-screen.service';
import { TypesafeClientService } from '../../src/infra/typesafe/typesafe-client.service';
import { toErrorStack } from '../../src/infra/utils/error.util';
import { INPUT_RISK_TYPES } from '../../src/types/guardrail.contract';
import { EVAL_CASES, type EvalCase } from './cases';

interface CaseRun {
  id: string;
  keywordHit: boolean;
  keywordRiskType: string | null;
  semantic: Array<{ maxRisk: number; riskType: string | null } | { failed: string }>;
}

const CONCURRENCY = 6;

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`--${name} 缺少参数值`);
  return value;
}

async function pool<T, R>(items: T[], size: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await worker(items[index]);
      }
    }),
  );
  return results;
}

const isRisk = (c: EvalCase) =>
  c.labels.some((label) => (INPUT_RISK_TYPES as readonly string[]).includes(label));

function metrics(rows: Array<{ pred: boolean; gold: boolean }>) {
  const tp = rows.filter((r) => r.pred && r.gold).length;
  const fp = rows.filter((r) => r.pred && !r.gold).length;
  const fn = rows.filter((r) => !r.pred && r.gold).length;
  const pct = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(1)}%` : '-');
  return {
    predictions: rows.length,
    precision: pct(tp, tp + fp),
    recall: pct(tp, tp + fn),
    falsePositive: fp,
    falseNegative: fn,
  };
}

async function main() {
  const repeats = Number(arg('repeats', '1'));
  if (!Number.isSafeInteger(repeats) || repeats < 1) throw new Error('--repeats 必须为正整数');
  const threshold = Number(arg('threshold', process.env.INPUT_SEMANTIC_GUARD_THRESHOLD ?? '0.7'));
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new Error('--threshold 必须为 0 到 1 之间的概率');
  }
  const config = new ConfigService({
    ...process.env,
    INPUT_SEMANTIC_GUARD_MODE: 'enforce',
    INPUT_SEMANTIC_GUARD_THRESHOLD: threshold,
    INPUT_SEMANTIC_GUARD_TIMEOUT_MS: process.env.INPUT_SEMANTIC_GUARD_TIMEOUT_MS ?? '5000',
  });
  const client = new TypesafeClientService(config);
  if (!client.isConfigured()) throw new Error('需要 TYPESAFE_API_KEY');
  const screen = new SemanticRiskScreenService(config, client);
  const keyword = new RiskInterceptService();

  const runs: CaseRun[] = await pool(EVAL_CASES, CONCURRENCY, async (c) => {
    const kw = await keyword.evaluate({
      corpId: 'eval',
      chatId: 'eval',
      userId: 'eval',
      pauseTargetId: 'eval',
      scanContent: c.text,
    });
    const semantic: CaseRun['semantic'] = [];
    for (let rep = 0; rep < repeats; rep++) {
      const outcome = await screen.screen({ scanContent: c.text });
      if (outcome.status === 'ok') {
        const maxRisk = Math.max(...INPUT_RISK_TYPES.map((type) => outcome.scores[type] ?? 0));
        semantic.push({ maxRisk, riskType: outcome.riskType });
      } else {
        semantic.push({
          failed: outcome.status === 'failed' ? outcome.errorKind : 'skipped',
        });
      }
    }
    return { id: c.id, keywordHit: kw.hit, keywordRiskType: kw.riskType ?? null, semantic };
  });

  const report = {
    model: screen.model,
    threshold: screen.threshold,
    repeats,
    ...summarizeRuns(EVAL_CASES, runs),
  };
  const out = arg('out', '');
  if (out) writeFileSync(out, JSON.stringify({ report, runs }, null, 2));
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.failures) process.exitCode = 1;
}

/** 模型指标只计算有返回分数的尝试，调用失败单列；同一条至少有两次有效结果才比较翻转。 */
export function summarizeRuns(cases: EvalCase[], runs: CaseRun[]) {
  const byId = new Map(runs.map((run) => [run.id, run]));
  function scoreSet(set: EvalCase['set']) {
    const scored = cases.filter((c) => c.set === set && !c.ambiguous);
    return {
      cases: scored.length,
      keyword: metrics(scored.map((c) => ({ pred: byId.get(c.id)!.keywordHit, gold: isRisk(c) }))),
      semantic: metrics(
        scored.flatMap((c) =>
          byId
            .get(c.id)!
            .semantic.flatMap((s) =>
              'failed' in s ? [] : [{ pred: s.riskType !== null, gold: isRisk(c) }],
            ),
        ),
      ),
    };
  }
  const comparisons = runs
    .map((run) => run.semantic.flatMap((s) => ('failed' in s ? [] : [s.riskType !== null])))
    .filter((decisions) => decisions.length >= 2);
  const failures = runs.flatMap((run) => run.semantic.filter((s) => 'failed' in s));
  const errors = cases
    .filter((c) => {
      const run = byId.get(c.id)!;
      return (
        run.keywordHit !== isRisk(c) ||
        run.semantic.some((s) => 'failed' in s || (s.riskType !== null) !== isRisk(c))
      );
    })
    .map((c) => {
      const run = byId.get(c.id)!;
      return {
        id: c.id,
        ambiguous: Boolean(c.ambiguous),
        text: c.text,
        expected: c.labels,
        keyword: run.keywordRiskType,
        semantic: run.semantic.map((s) =>
          'failed' in s ? s.failed : `${s.riskType ?? '-'}@${s.maxRisk.toFixed(2)}`,
        ),
      };
    });
  return {
    main: scoreSet('main'),
    holdout: scoreSet('holdout'),
    comparedCases: comparisons.length,
    decisionFlips: comparisons.length
      ? comparisons.filter((decisions) => new Set(decisions).size > 1).length
      : null,
    failures: failures.length,
    errors,
  };
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${toErrorStack(error)}\n`);
    process.exitCode = 1;
  });
}
