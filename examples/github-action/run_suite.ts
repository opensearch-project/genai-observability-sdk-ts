// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Run an `evaluate()` or `Benchmark` suite in CI and report the result.
 *
 * The suite is a function (`path/to/file.ts:function` or `package:function`) that takes no
 * arguments and returns (or resolves to) the `BenchmarkResult` of `evaluate()` or the `Benchmark`
 * it logged its cases to (read through `Benchmark.cases`), or a list of them. This script:
 *
 * 1. calls `register()` with the OTLP endpoints (optionally SigV4),
 * 2. runs the suite and flushes traces and evaluation events,
 * 3. prints a summary and appends it to `$GITHUB_STEP_SUMMARY`: a link to the run in OpenSearch
 *    Dashboards, the pass / fail / error / scored case counts with pass_rate, and a table of
 *    per-evaluation means, pass/fail counts (from each score's verdict, the same one stored in
 *    `gen_ai.evaluation.score.label`; `--pass-threshold` only for scores without a verdict) and
 *    errored cases,
 * 4. writes `run-id` / `run-url` to `$GITHUB_OUTPUT`,
 * 5. exits 1 if any case errored (the task or a scorer threw), or if a `--fail-on-regression`
 *    gate is not met (`name=0.8` or `name>=0.8`: mean at least; `name<=12`: mean at most, for
 *    `direction: "minimize"` scorers such as latency). An errored case without a value for a
 *    gated evaluation also fails that gate,
 * 6. exits 2 on a configuration error (bad `--suite`, bad gate, endpoints `register()` rejects,
 *    the SDK not installed, a suite that returns neither a `BenchmarkResult` nor a `Benchmark`).
 *
 * Gates key on the evaluation name (`gen_ai.evaluation.name`: the `EvalScore` name or the
 * `defineScorer()` name, else the scorer function name), the same name `TestCaseResult.scores`
 * uses and OpenSearch Dashboards groups results by. The evaluator
 * (`opensearch.gen_ai.evaluation.evaluator.name`) is not used: one evaluator may produce several
 * evaluations.
 *
 * The SDK is loaded from the working directory's `node_modules` (the copy the suite imports), so
 * the suite and this script share one SDK. Every option can also be set with an environment
 * variable (used by the composite action), so the script runs the same way locally:
 *
 *   npx tsx examples/github-action/run_suite.ts \
 *     --suite sample_suite.ts:suite \
 *     --working-directory examples/github-action \
 *     --endpoint http://localhost:4318 \
 *     --dashboards-url http://localhost:5601 \
 *     --fail-on-regression "contains_expected=0.75"
 */

import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseFlags } from 'node:util';
import type {
  BenchmarkResult,
  BenchmarkSummary,
  RegisterOptions,
  TestCaseResult,
} from '@opensearch-project/genai-observability-sdk-ts';

export const EXIT_OK = 0;
export const EXIT_REGRESSION = 1;
export const EXIT_USAGE = 2;

/** The package the suite imports; loaded from the working directory. */
export const SDK_PACKAGE = '@opensearch-project/genai-observability-sdk-ts';

type Env = Record<string, string | undefined>;

/** What this script uses of a provider and of the SDK. */
export interface Provider {
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}
export interface Sdk {
  register(options: RegisterOptions): Promise<Provider>;
}

export interface EvaluationStats {
  /** Evaluation name (`gen_ai.evaluation.name`). */
  name: string;
  /** Undefined when the evaluation has verdicts but no numeric values. */
  mean: number | undefined;
  count: number;
  passed: number;
  failed: number;
  /** Errored cases with no value for this evaluation. */
  errors: number;
}

/** A `--fail-on-regression` gate on an evaluation mean. */
export class Gate {
  /** `>=` (mean at least) or `<=` (mean at most). */
  constructor(
    readonly op: '>=' | '<=',
    readonly value: number,
  ) {}

  ok(mean: number): boolean {
    return this.op === '<=' ? mean <= this.value : mean >= this.value;
  }

  describe(): string {
    return `${this.op === '<=' ? 'max' : 'min'} ${g(this.value)}`;
  }
}

/** A number as Python's `{:g}` writes it (6 significant digits, no trailing zeros). */
const g = (n: number): string => String(Number(n.toPrecision(6)));

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export interface Args {
  suite: string;
  endpoint: string;
  tracesEndpoint: string;
  logsEndpoint: string;
  awsRegion: string;
  awsService: string;
  serviceName: string;
  dashboardsUrl: string;
  failOnRegression: string;
  passThreshold: number;
  workingDirectory: string;
  summaryFile: string;
  outputFile: string;
}

/** Flags, with the EVAL_* (and GITHUB_*) env var each falls back to, and its default. */
const OPTIONS: Record<string, [keyof Args, string, string]> = {
  suite: ['suite', 'EVAL_SUITE', ''],
  endpoint: ['endpoint', 'EVAL_ENDPOINT', ''],
  'traces-endpoint': ['tracesEndpoint', 'EVAL_TRACES_ENDPOINT', ''],
  'logs-endpoint': ['logsEndpoint', 'EVAL_LOGS_ENDPOINT', ''],
  'aws-region': ['awsRegion', 'EVAL_AWS_REGION', ''],
  'aws-service': ['awsService', 'EVAL_AWS_SERVICE', 'osis'],
  'service-name': ['serviceName', 'EVAL_SERVICE_NAME', 'agent-evals-ci'],
  'dashboards-url': ['dashboardsUrl', 'EVAL_DASHBOARDS_URL', ''],
  'fail-on-regression': ['failOnRegression', 'EVAL_FAIL_ON_REGRESSION', ''],
  'pass-threshold': ['passThreshold', 'EVAL_PASS_THRESHOLD', '0.5'],
  'working-directory': ['workingDirectory', 'EVAL_WORKING_DIRECTORY', '.'],
  'summary-file': ['summaryFile', 'GITHUB_STEP_SUMMARY', ''],
  'output-file': ['outputFile', 'GITHUB_OUTPUT', ''],
};

/** The options from `argv`, else their env var, else the default. Throws on a bad option. */
export function parseArgs(argv: string[], env: Env = process.env): Args {
  const { values } = parseFlags({
    args: argv,
    options: Object.fromEntries(Object.keys(OPTIONS).map((flag) => [flag, { type: 'string' as const }])),
    strict: true,
    allowPositionals: false,
  });
  const args: Record<string, string | number> = {};
  for (const [flag, [key, envName, fallback]] of Object.entries(OPTIONS)) {
    const fromFlag = values[flag];
    args[key] = typeof fromFlag === 'string' ? fromFlag : (env[envName] ?? fallback).trim() || fallback;
  }
  const threshold = Number(args.passThreshold);
  if (String(args.passThreshold).trim() === '' || !Number.isFinite(threshold)) {
    throw new Error(`--pass-threshold must be a number, got ${JSON.stringify(args.passThreshold)}`);
  }
  args.passThreshold = threshold;
  return args as unknown as Args;
}

const GATE = /^(?<name>[^<>=\s]+)\s*(?<op><=|>=|=)\s*(?<value>\S+)$/;

/**
 * Parse `"accuracy=0.8, latency_s<=12"` (commas or newlines). `name=0.8` and `name>=0.8` gate the
 * mean from below; `name<=12` from above (for `direction: "minimize"` scorers).
 */
export function parseThresholds(spec: string): Map<string, Gate> {
  const thresholds = new Map<string, Gate>();
  for (const raw of spec.replace(/\n/g, ',').split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const match = GATE.exec(item);
    if (!match?.groups) {
      throw new Error(
        `Invalid fail-on-regression entry ${JSON.stringify(item)}; use name=0.8, name>=0.8 or name<=12 (name: the evaluation name)`,
      );
    }
    const value = Number(match.groups.value);
    if (!Number.isFinite(value)) throw new Error(`Invalid number in fail-on-regression entry ${JSON.stringify(item)}`);
    thresholds.set(match.groups.name, new Gate(match.groups.op === '<=' ? '<=' : '>=', value));
  }
  return thresholds;
}

/** The ESM entry of an `exports` condition object or string (import, node, default). */
function conditionTarget(target: unknown): string | undefined {
  if (typeof target === 'string') return target;
  if (!target || typeof target !== 'object') return undefined;
  const conditions = target as Record<string, unknown>;
  for (const key of ['import', 'node', 'default']) {
    const found = conditionTarget(conditions[key]);
    if (found) return found;
  }
  return undefined;
}

/**
 * The file `import(name)` loads for a package installed in `from`'s `node_modules` or a parent's:
 * the `exports` entry for `.` (conditions `import`, `node`, `default`), else `module`, else
 * `main`, else `index.js`. The suite and this script then load the same copy of the SDK.
 */
export function resolvePackage(name: string, from: string): string {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const pkgDir = join(dir, 'node_modules', name);
    const manifest = join(pkgDir, 'package.json');
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, unknown>;
      const exportsField = pkg.exports as Record<string, unknown> | string | undefined;
      const root =
        typeof exportsField === 'object' && exportsField !== null && '.' in exportsField ? exportsField['.'] : exportsField;
      const entry = conditionTarget(root) ?? (pkg.module as string) ?? (pkg.main as string) ?? 'index.js';
      return join(pkgDir, entry);
    }
    if (dirname(dir) === dir) throw new Error(`${name} is not installed in ${resolve(from)} or a parent directory`);
  }
}

/** Load `path/to/file.ts:function` (relative to `cwd`) or `package:function`. */
export async function loadSuite(spec: string, cwd: string): Promise<() => unknown> {
  const sep = spec.lastIndexOf(':');
  const target = sep < 0 ? '' : spec.slice(0, sep);
  const fnName = sep < 0 ? '' : spec.slice(sep + 1);
  if (!target || !fnName) {
    throw new Error(`--suite must be module:function or file.ts:function, got ${JSON.stringify(spec)}`);
  }
  let file: string;
  if (/\.[cm]?[jt]s$/.test(target) || target.includes('/') || target.startsWith('.') || isAbsolute(target)) {
    file = resolve(cwd, target);
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`Suite file ${file} does not exist`);
  } else {
    file = resolvePackage(target, cwd);
  }
  const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  const fn = mod[fnName] ?? (mod.default as Record<string, unknown> | undefined)?.[fnName];
  if (typeof fn !== 'function') throw new Error(`${JSON.stringify(fnName)} in ${JSON.stringify(target)} is not callable`);
  return fn as () => unknown;
}

/** The SDK installed in `cwd` (or a parent), the copy the suite imports. */
export async function loadSdk(cwd: string): Promise<Sdk> {
  return (await import(pathToFileURL(resolvePackage(SDK_PACKAGE, cwd)).href)) as Sdk;
}

// ---------------------------------------------------------------------------
// Telemetry setup
// ---------------------------------------------------------------------------

/** Call `register()` with the base and per-signal endpoints (optionally SigV4). */
export function setupTelemetry(args: Args, sdk: Sdk): Promise<Provider> {
  const options: RegisterOptions = {
    serviceName: args.serviceName,
    endpoint: args.endpoint || undefined,
    tracesEndpoint: args.tracesEndpoint || undefined,
    logsEndpoint: args.logsEndpoint || undefined,
    batch: true,
  };
  if (args.awsRegion) options.sigv4 = { service: args.awsService, region: args.awsRegion };
  return sdk.register(options);
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

/** The run's page in OpenSearch Dashboards: `#/runs/<test.suite.run.id>`. */
export function runUrl(dashboardsUrl: string, runId: string): string {
  return `${dashboardsUrl.replace(/\/+$/, '')}/app/agentTraces/evaluations#/runs/${encodeURIComponent(runId)}`;
}

/** The task or a scorer threw (or returned no usable result) on this case. */
export function caseErrored(c: TestCaseResult): boolean {
  return Boolean(c.error || c.scorerErrors?.length || c.resultStatus === 'error');
}

/** Results read from a `Benchmark` (see asResult): their cases count by `resultStatus`. */
const fromBenchmark = new WeakSet<BenchmarkResult>();

/**
 * A suite's return value as a run result. A `BenchmarkResult` is returned as is. A `Benchmark`
 * is closed (`close()` is idempotent and returns the summary) and read through
 * `Benchmark.cases`; one of an SDK without `cases` is not a result. Anything else is returned
 * unchanged.
 */
export function asResult(returned: unknown): unknown {
  const bench = returned as { summary?: unknown; cases?: unknown; close?: unknown };
  if (typeof returned !== 'object' || returned === null || 'summary' in bench) return returned;
  if (!Array.isArray(bench.cases) || typeof bench.close !== 'function') return returned;
  const result: BenchmarkResult = {
    summary: (bench.close as () => BenchmarkSummary)(),
    cases: bench.cases as TestCaseResult[],
  };
  fromBenchmark.add(result);
  return result;
}

/**
 * The case's status, the SDK's (and OpenSearch Dashboards') rule: `error`, else `fail` on a
 * `fail` verdict, else `pass` on a `pass` verdict, else `scored`. For `evaluate()` results it is
 * read from the verdicts, so a case without one counts as scored also with SDK 0.2.0, whose
 * `resultStatus` has no `scored`. A `Benchmark` case counts by its `resultStatus`, as in the
 * Python runner: it can be set explicitly (`log({ status })`), and every SDK with
 * `Benchmark.cases` has the `scored` status.
 */
function caseStatus(c: TestCaseResult, bySdkStatus: boolean): 'pass' | 'fail' | 'error' | 'scored' {
  if (caseErrored(c)) return 'error';
  if (bySdkStatus) return c.resultStatus;
  const verdicts = Object.values(c.verdicts ?? {});
  if (verdicts.includes('fail')) return 'fail';
  return verdicts.includes('pass') ? 'pass' : 'scored';
}

export interface CaseCounts {
  passed: number;
  failed: number;
  errors: number;
  /** Cases with results but no pass/fail verdict: neither passed nor failed. */
  scored: number;
  /** passed / (passed + failed); undefined when no case has a verdict. */
  passRate: number | undefined;
}

/** Case counts of a run, matching the SDK's summary. */
export function caseCounts(result: BenchmarkResult): CaseCounts {
  const counts = { passed: 0, failed: 0, errors: 0, scored: 0 };
  for (const c of result.cases) {
    const status = caseStatus(c, fromBenchmark.has(result));
    if (status === 'error') counts.errors++;
    else if (status === 'fail') counts.failed++;
    else if (status === 'pass') counts.passed++;
    else counts.scored++;
  }
  const judged = counts.passed + counts.failed;
  return { ...counts, passRate: judged ? counts.passed / judged : undefined };
}

/**
 * Per-evaluation mean, pass / fail counts and errored cases, keyed by evaluation name
 * (`case.scores` / `case.verdicts`). Pass / fail comes from `case.verdicts`: the verdict the SDK
 * resolved (`pass` / `fail` label, `passed`, or `threshold` + `direction` from the score or its
 * `defineScorer()`), which is also the stored label Dashboards shows. Only a score without a
 * verdict falls back to `value >= passThreshold`. `errors` counts errored cases that have neither
 * a value nor a verdict for the evaluation. `names` (for example the gated names) are included
 * even when no case scored them.
 */
export function evaluationStats(
  results: BenchmarkResult[],
  passThreshold: number,
  names: Iterable<string> = [],
): Map<string, EvaluationStats> {
  const values = new Map<string, number[]>();
  const passed = new Map<string, number>([...names].map((n) => [n, 0]));
  const failed = new Map<string, number>();
  const erroredCases: TestCaseResult[] = [];
  for (const result of results) {
    for (const c of result.cases) {
      if (caseErrored(c)) erroredCases.push(c);
      const verdicts = c.verdicts ?? {};
      for (const name of new Set([...Object.keys(c.scores), ...Object.keys(verdicts)])) {
        const value = c.scores[name];
        if (value !== undefined) values.set(name, [...(values.get(name) ?? []), value]);
        let verdict = verdicts[name];
        if (verdict === undefined && value !== undefined) verdict = value >= passThreshold ? 'pass' : 'fail';
        passed.set(name, (passed.get(name) ?? 0) + Number(verdict === 'pass'));
        failed.set(name, (failed.get(name) ?? 0) + Number(verdict === 'fail'));
      }
    }
  }
  const stats = new Map<string, EvaluationStats>();
  for (const [name, pass] of passed) {
    const vals = values.get(name) ?? [];
    const fail = failed.get(name) ?? 0;
    stats.set(name, {
      name,
      mean: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : undefined,
      count: pass + fail,
      passed: pass,
      failed: fail,
      errors: erroredCases.filter((c) => c.scores[name] === undefined && !(name in (c.verdicts ?? {}))).length,
    });
  }
  return stats;
}

export function gateOk(stats: EvaluationStats | undefined, gate: Gate): boolean {
  return stats !== undefined && stats.mean !== undefined && !stats.errors && gate.ok(stats.mean);
}

/**
 * Problems with the `--fail-on-regression` gates (empty when all pass). A gate fails when its
 * mean is outside the gate, the evaluation has no numeric value at all, or an errored case has no
 * value for it.
 */
export function checkRegressions(stats: Map<string, EvaluationStats>, thresholds: Map<string, Gate>): string[] {
  const problems: string[] = [];
  for (const [name, gate] of thresholds) {
    const s = stats.get(name);
    if (s?.mean === undefined) {
      problems.push(`\`${name}\`: no scores recorded (expected mean ${gate.op} ${g(gate.value)})`);
    } else if (!gate.ok(s.mean)) {
      problems.push(`\`${name}\`: mean ${s.mean.toFixed(3)} is ${gate.op === '<=' ? 'above' : 'below'} ${g(gate.value)}`);
    }
    if (s?.errors) problems.push(`\`${name}\`: ${s.errors} errored case(s) without a score`);
  }
  return problems;
}

/** One problem per run with errored cases (these fail the job, gate or not). */
export function checkErrors(results: BenchmarkResult[]): string[] {
  return results.flatMap((result) => {
    const { errors } = caseCounts(result);
    return errors
      ? [`**${result.summary.benchmarkName}**: ${errors} of ${result.cases.length} case(s) errored (task or scorer raised)`]
      : [];
  });
}

export interface SummaryOptions {
  dashboardsUrl: string;
  passThreshold: number;
  thresholds: Map<string, Gate>;
  problems: string[];
  errors?: string[];
}

export function renderSummary(
  results: BenchmarkResult[],
  stats: Map<string, EvaluationStats>,
  { dashboardsUrl, passThreshold, thresholds, problems, errors = [] }: SummaryOptions,
): string {
  const lines = ['## Agent evaluation results', ''];
  for (const result of results) {
    const s = result.summary;
    const n = caseCounts(result);
    let title = `**${s.benchmarkName}** run \`${s.runId}\``;
    if (dashboardsUrl) title += `: [open in OpenSearch Dashboards](${runUrl(dashboardsUrl, s.runId)})`;
    const passRate = n.passRate === undefined ? '-' : `${(n.passRate * 100).toFixed(1)}%`;
    lines.push(
      `- ${title}`,
      `  - cases: ${s.totalCases} (pass ${n.passed}, fail ${n.failed}, error ${n.errors}, scored ${n.scored}), ` +
        `pass_rate ${passRate}, duration ${(s.durationMs / 1000).toFixed(1)}s`,
    );
  }
  lines.push('', '| Evaluation | Mean | Pass | Fail | Scores | Errors | Threshold |', '|---|---:|---:|---:|---:|---:|---|');
  for (const name of [...stats.keys()].sort()) {
    const st = stats.get(name)!;
    const gate = thresholds.get(name);
    const verdict = gate ? `${gateOk(st, gate) ? 'pass' : 'FAIL'} (${gate.describe()})` : '';
    const mean = st.mean === undefined ? '-' : st.mean.toFixed(3);
    lines.push(`| \`${name}\` | ${mean} | ${st.passed} | ${st.failed} | ${st.count} | ${st.errors} | ${verdict} |`);
  }
  if (stats.size === 0) lines.push('| (no scores) | | | | | | |');
  lines.push(
    '',
    `Pass / Fail use each score's verdict (the stored label); scores without one count as pass when value >= ${g(passThreshold)}. ` +
      'Errors: errored cases with no value for that evaluation.',
  );
  if (errors.length) lines.push('', '**Errored cases (job fails):**', '', ...errors.map((e) => `- ${e}`));
  if (problems.length) lines.push('', '**Regression check failed:**', '', ...problems.map((p) => `- ${p}`));
  else if (thresholds.size) lines.push('', 'Regression check passed.');
  return `${lines.join('\n')}\n`;
}

function append(path: string, text: string): void {
  if (path) appendFileSync(path, text, 'utf8');
}

const isResult = (r: unknown): r is BenchmarkResult =>
  typeof r === 'object' && r !== null && 'summary' in r && Array.isArray((r as BenchmarkResult).cases);

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export interface MainDeps {
  /** Env vars the options fall back to. Default `process.env`. */
  env?: Env;
  /** Loads the SDK. Default: the copy installed in the working directory. */
  loadSdk?: (cwd: string) => Promise<Sdk>;
}

const usage = (message: string): number => {
  console.error(`error: ${message}`);
  return EXIT_USAGE;
};
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Wait for a flush or shutdown. An export that fails (an unreachable endpoint) is reported as a
 * warning and does not change the exit code, which reflects the suite's results.
 */
async function settle(done: Promise<void>, what: string): Promise<void> {
  try {
    await done;
  } catch (err) {
    console.error(`warning: telemetry ${what} failed: ${messageOf(err)}`);
  }
}

export async function main(argv: string[] = process.argv.slice(2), deps: MainDeps = {}): Promise<number> {
  let args: Args;
  let thresholds: Map<string, Gate>;
  try {
    args = parseArgs(argv, deps.env ?? process.env);
    if (!args.suite) return usage('--suite (or EVAL_SUITE) is required');
    thresholds = parseThresholds(args.failOnRegression);
  } catch (err) {
    return usage(messageOf(err));
  }

  process.chdir(args.workingDirectory);
  const cwd = process.cwd();

  let provider: Provider;
  try {
    // For example a base URL ending in /v1/traces, or only one of the per-signal endpoints.
    provider = await setupTelemetry(args, await (deps.loadSdk ?? loadSdk)(cwd));
  } catch (err) {
    return usage(messageOf(err));
  }
  let suite: () => unknown;
  try {
    suite = await loadSuite(args.suite, cwd);
  } catch (err) {
    await settle(provider.shutdown(), 'shutdown');
    return usage(messageOf(err));
  }
  let returned: unknown;
  try {
    returned = await suite();
  } finally {
    // Export traces and evaluation events before reporting.
    await settle(provider.forceFlush(), 'export');
  }

  const results = (Array.isArray(returned) ? await Promise.all(returned) : [returned]).map(asResult);
  if (!results.length || !results.every(isResult)) {
    await settle(provider.shutdown(), 'shutdown');
    return usage('the suite must return the BenchmarkResult from evaluate() or a Benchmark (or a list of them)');
  }

  const stats = evaluationStats(results, args.passThreshold, thresholds.keys());
  const problems = checkRegressions(stats, thresholds);
  const errors = checkErrors(results);
  const summary = renderSummary(results, stats, {
    dashboardsUrl: args.dashboardsUrl,
    passThreshold: args.passThreshold,
    thresholds,
    problems,
    errors,
  });
  console.log(summary);
  append(args.summaryFile, summary);

  const first = results[0].summary.runId;
  const outputs = [`run-id=${first}`];
  if (args.dashboardsUrl) outputs.push(`run-url=${runUrl(args.dashboardsUrl, first)}`);
  append(args.outputFile, `${outputs.join('\n')}\n`);

  await settle(provider.shutdown(), 'shutdown');
  return problems.length || errors.length ? EXIT_REGRESSION : EXIT_OK;
}

/* v8 ignore next 6 -- the command-line entry point (tests call main()) */
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(err);
      process.exitCode = EXIT_REGRESSION;
    },
  );
}
