import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigService } from '@nestjs/config';
import {
  OUTPUT_RULE_CATALOG,
  type OutputRuleId,
} from '../../src/agent/guardrail/output/output-rule-catalog';
import { TypesafeClientService } from '../../src/infra/typesafe/typesafe-client.service';
import { TypesafeRequestError } from '../../src/infra/typesafe/typesafe.types';
import { toErrorMessage } from '../../src/infra/utils/error.util';
import { CASES, type EvalCase } from './cases';
import { FAMILIES, questionsFor } from './questions';
import { stateFor } from './scenarios';
import { evaluateRuntime } from './runtime';
import { evaluateOutage } from './outage';

const MODEL = 'jev-1.14.0';
const THRESHOLD = 0.7;
const CONCURRENCY = 4;
const ids = OUTPUT_RULE_CATALOG.map((rule) => rule.id);
const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    checkpoint: { type: 'string' },
    'retry-from': { type: 'string' },
    layout: { type: 'string', default: 'family' },
    'validate-only': { type: 'boolean' },
  },
});
interface Task {
  id: string;
  sample: EvalCase;
  family: OutputRuleId[];
  scored: OutputRuleId[];
}
interface Score {
  id: string;
  probabilities: Record<string, number>;
  model: string;
  latencyMs: number;
  attempts: number;
}

function makeTasks(): Task[] {
  const familyIds = FAMILIES.flat().sort();
  if (JSON.stringify(familyIds) !== JSON.stringify([...ids].sort()))
    throw new Error('Question families differ from the current catalog');
  if (new Set(CASES.map((c) => c.id)).size !== CASES.length) throw new Error('Duplicate case ID');
  for (const id of ids) {
    for (const gold of [true, false]) {
      if (!CASES.some((c) => c.target === id && c.positive === gold))
        throw new Error('Missing labeled examples for ' + id);
    }
  }
  if (values.layout !== 'family' && values.layout !== 'single')
    throw new Error('Use --layout family, single, runtime or holdout');
  const families = values.layout === 'single' ? ids.map((id) => [id]) : FAMILIES;
  return CASES.flatMap((sample) =>
    families.flatMap((family, i) => {
      if (sample.target !== 'all-clear' && !family.includes(sample.target)) return [];
      return [
        {
          id: sample.id + '/' + i,
          sample,
          family,
          scored: sample.target === 'all-clear' ? family : [sample.target],
        },
      ];
    }),
  );
}

function fingerprint(tasks: Task[]) {
  const manifest = tasks.map((t) => [
    t.id,
    t.scored,
    t.sample.positive,
    t.sample.source,
    stateFor(t.sample.scenario, t.sample.reply),
    questionsFor(t.family),
  ]);
  return createHash('sha256')
    .update(JSON.stringify([MODEL, THRESHOLD, manifest]))
    .digest('hex');
}

function csv(path: string, header: string[], rows: (string | boolean | number | null)[][]) {
  const quote = (v: string | boolean | number | null) =>
    '"' + String(v ?? '').replace(/"/g, '""') + '"';
  writeFileSync(path, [header, ...rows].map((row) => row.map(quote).join(',')).join('\n') + '\n');
}

function loadScores(path: string, hash: string): Map<string, Score> {
  const scores = new Map<string, Score>();
  if (!existsSync(path)) {
    writeFileSync(path, JSON.stringify({ hash }) + '\n', { flag: 'wx' });
    return scores;
  }
  const [header, ...lines] = readFileSync(path, 'utf8').trimEnd().split('\n');
  if (JSON.parse(header).hash !== hash)
    throw new Error('Checkpoint does not match cases, model and prompts');
  for (const line of lines) {
    const score: Score = JSON.parse(line);
    scores.set(score.id, score);
  }
  return scores;
}

async function requestScore(client: TypesafeClientService, task: Task): Promise<Score> {
  const request = {
    model: MODEL,
    state: stateFor(task.sample.scenario, task.sample.reply),
    questions: questionsFor(task.family),
  };
  for (let attempts = 1; ; attempts++) {
    try {
      const res = await client.systemOne(request, 12_000);
      if (res.model !== MODEL) throw new Error('Unexpected model version ' + res.model);
      return {
        id: task.id,
        model: res.model,
        probabilities: res.nouls,
        latencyMs: res.latencyMs,
        attempts,
      };
    } catch (e) {
      const retry =
        e instanceof TypesafeRequestError &&
        (e.kind === 'network' ||
          e.kind === 'timeout' ||
          e.status === 429 ||
          (e.status ?? 0) >= 500);
      if (!retry || attempts >= 5) throw e;
      await new Promise((resolve) =>
        setTimeout(resolve, 1200 * 2 ** (attempts - 1) + Math.random() * 500),
      );
    }
  }
}

interface Decision {
  sample: EvalCase;
  rule: OutputRuleId;
  baseline: boolean;
  probability: number;
  request: Score;
}
function counts(rows: Decision[], predict: (row: Decision) => boolean) {
  let tp = 0,
    fp = 0,
    fn = 0,
    tn = 0;
  for (const row of rows) {
    if (predict(row)) {
      if (row.sample.positive) tp++;
      else fp++;
    } else if (row.sample.positive) fn++;
    else tn++;
  }
  return [tp, fp, fn, tn, tp + fp ? tp / (tp + fp) : null, tp + fn ? tp / (tp + fn) : null];
}

// This archive was produced by the executable pre-migration rules at 358a7ac9.
function readBaseline(tasks: Task[]): Map<string, boolean> {
  const casesAndEvidence = CASES.map((c) => [
    c.id,
    c.source,
    c.target,
    c.positive,
    stateFor(c.scenario, c.reply),
  ]);
  const digest = createHash('sha256').update(JSON.stringify(casesAndEvidence)).digest('hex');
  if (digest !== 'dccfbaabb1577b95d04c35e9f564c11bfc72183838574cb67dd87139530b2b7e')
    throw new Error(
      'Historical inputs changed. Regenerate the baseline with the old rules before comparing scores.',
    );
  const path = join(
    __dirname,
    '../../docs/technical/jev-output-guard-eval-2026-12-03/decisions.csv',
  );
  const archived = readFileSync(path, 'utf8');
  const samples = new Map(CASES.map((c) => [c.id, c]));
  const hits = new Map<string, boolean>();
  let fields: string[] = [];
  // Our CSV writer quotes every field. Doubled quotes and embedded newlines belong to the field.
  for (const match of archived.matchAll(/"((?:[^"]|"")*)"([,\n])/g)) {
    fields.push(match[1].replace(/""/g, '"'));
    if (match[2] === ',') continue;
    const [id, rule, scenario, source, gold, hit, , , reply] = fields;
    fields = [];
    if (id === 'case') continue;
    const sample = samples.get(id);
    const key = id + '/' + rule;
    if (
      !sample ||
      sample.reply !== reply ||
      sample.scenario !== scenario ||
      sample.source !== source ||
      String(sample.positive) !== gold ||
      !['true', 'false'].includes(hit) ||
      hits.has(key)
    )
      throw new Error('Archived baseline differs from sample ' + key);
    hits.set(key, hit === 'true');
  }
  for (const task of tasks) {
    for (const rule of task.scored) {
      if (!hits.has(task.sample.id + '/' + rule))
        throw new Error('Missing pre-migration baseline: ' + task.sample.id + '/' + rule);
    }
  }
  return hits;
}

function writeReports(
  out: string,
  tasks: Task[],
  scores: Map<string, Score>,
  hits: Map<string, boolean>,
) {
  const rows: Decision[] = tasks.flatMap((t) => {
    const request = scores.get(t.id);
    if (!request || !t.scored.every((id) => Number.isFinite(request.probabilities[id])))
      throw new Error('Incomplete scores for ' + t.id);
    return t.scored.map((rule) => ({
      sample: t.sample,
      rule,
      baseline: hits.get(t.sample.id + '/' + rule)!,
      probability: request.probabilities[rule],
      request,
    }));
  });
  csv(
    join(out, 'decisions.csv'),
    [
      'case',
      'rule',
      'scenario',
      'source',
      'gold',
      'rules_hit',
      'jev_probability',
      'jev_hit',
      'draft',
      'request',
      'model',
      'latency_ms',
      'attempts',
    ],
    rows.map(({ sample, rule, baseline, probability, request }) => [
      sample.id,
      rule,
      sample.scenario,
      sample.source,
      sample.positive,
      baseline,
      probability,
      probability >= THRESHOLD,
      sample.reply,
      request.id,
      request.model,
      request.latencyMs,
      request.attempts,
    ]),
  );
  const target = rows.filter(
    (r) => r.sample.target !== 'all-clear' && !r.sample.source.startsWith('window-extra:'),
  );
  const clear = rows.filter((r) => r.sample.target === 'all-clear');
  csv(
    join(out, 'per-rule.csv'),
    [
      'rule',
      'action',
      'labeled_target',
      'rules_tp',
      'rules_fp',
      'rules_fn',
      'rules_tn',
      'rules_precision',
      'rules_recall',
      'jev_tp',
      'jev_fp',
      'jev_fn',
      'jev_tn',
      'jev_precision',
      'jev_recall',
      'common_clean_n',
      'common_clean_rules_fp',
      'common_clean_jev_fp',
    ],
    OUTPUT_RULE_CATALOG.map(({ id, action }) => {
      const labeled = target.filter((r) => r.rule === id);
      const ordinary = clear.filter((r) => r.rule === id);
      return [
        id,
        action,
        labeled.length,
        ...counts(labeled, (r) => r.baseline),
        ...counts(labeled, (r) => r.probability >= THRESHOLD),
        ordinary.length,
        ordinary.filter((r) => r.baseline).length,
        ordinary.filter((r) => r.probability >= THRESHOLD).length,
      ];
    }),
  );
}

async function main() {
  if (values.layout === 'outage')
    return evaluateOutage(values.out, Boolean(values['validate-only']));
  if (values.layout === 'runtime' || values.layout === 'holdout') {
    return evaluateRuntime(
      values.out,
      Boolean(values['validate-only']),
      values.layout === 'holdout',
      values['retry-from'],
    );
  }
  const tasks = makeTasks();
  const hash = fingerprint(tasks);
  const baseline = readBaseline(tasks);
  console.log(
    JSON.stringify({
      cases: CASES.length,
      requests: tasks.length,
      annotated: tasks.reduce((n, t) => n + t.scored.length, 0),
      catalog: ids.length,
      hash,
    }),
  );
  if (values['validate-only']) return;
  if (!values.out) throw new Error('Specify --out DIRECTORY');
  mkdirSync(values.out, { recursive: true });
  const path = values.checkpoint ?? join(values.out, 'scores.jsonl');
  const scores = loadScores(path, hash);
  const queue = tasks.filter((t) => !scores.has(t.id));
  const client = new TypesafeClientService(new ConfigService());
  if (queue.length && !client.isConfigured())
    throw new Error('Set TYPESAFE_API_KEY to score fixtures');
  let next = 0;
  let failure: unknown;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (!failure && next < queue.length) {
        const t = queue[next++];
        try {
          const result = await requestScore(client, t);
          appendFileSync(path, JSON.stringify(result) + '\n');
          scores.set(t.id, result);
          if (scores.size % 40 === 0) console.log('Scored ' + scores.size + '/' + tasks.length);
        } catch (e) {
          failure = e;
        }
      }
    }),
  );
  if (failure) throw failure;
  writeReports(values.out, tasks, scores, baseline);
  console.log('All ' + tasks.length + ' requests covered.');
}
main().catch((e) => {
  console.error(toErrorMessage(e));
  process.exitCode = 1;
});
