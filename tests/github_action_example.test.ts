// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/** Tests for examples/github-action/run_suite.ts (no network). */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineScorer, evaluate, type BenchmarkResult, type EvalScore } from '../src/index.js';
import * as rs from '../examples/github-action/run_suite.js';

const ACTION_DIR = fileURLToPath(new URL('../examples/github-action/', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/github_action/', import.meta.url));
const SAMPLE = join(ACTION_DIR, 'sample_suite.ts');

function result(): BenchmarkResult {
  const exact = (_i: unknown, o: unknown, e: unknown): EvalScore => ({ name: 'exact', value: o === e ? 1 : 0 });
  const half = () => 0.5;
  return evaluate({
    name: 'gha-unit',
    task: (x: unknown) => x,
    data: [
      { input: 'a', expected: 'a' },
      { input: 'b', expected: 'c' },
    ],
    scores: [exact, half],
  });
}

let cwd: string;
let tmp: string;
beforeEach(() => {
  cwd = process.cwd();
  tmp = mkdtempSync(join(tmpdir(), 'gha-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  process.chdir(cwd);
  vi.restoreAllMocks();
});

describe('parsing', () => {
  it('parses gates', () => {
    expect(rs.parseThresholds('a=0.8, b>=0.5\nc <= 12')).toEqual(
      new Map([
        ['a', new rs.Gate('>=', 0.8)],
        ['b', new rs.Gate('>=', 0.5)],
        ['c', new rs.Gate('<=', 12)],
      ]),
    );
    expect(rs.parseThresholds('')).toEqual(new Map());
  });

  it('checks a mean against a gate', () => {
    expect(new rs.Gate('>=', 0.8).ok(0.8) && !new rs.Gate('>=', 0.8).ok(0.7)).toBe(true);
    expect(new rs.Gate('<=', 12).ok(9) && !new rs.Gate('<=', 12).ok(13)).toBe(true);
    expect(new rs.Gate('<=', 12).describe()).toBe('max 12');
    expect(new rs.Gate('>=', 0.8).describe()).toBe('min 0.8');
  });

  it.each(['a', '=0.5', 'a=x', 'a<0.5'])('rejects the gate %s', (bad) => {
    expect(() => rs.parseThresholds(bad)).toThrow(/fail-on-regression/);
  });

  it('reads the options from flags, else EVAL_* env vars', () => {
    const env = { EVAL_SUITE: ' s.ts:suite ', EVAL_AWS_SERVICE: 'es', EVAL_PASS_THRESHOLD: '0.7', GITHUB_OUTPUT: '/o' };
    const args = rs.parseArgs(['--endpoint', 'http://c:4318'], env);
    expect(args).toMatchObject({
      suite: 's.ts:suite',
      endpoint: 'http://c:4318',
      awsService: 'es',
      serviceName: 'agent-evals-ci',
      passThreshold: 0.7,
      workingDirectory: '.',
      outputFile: '/o',
      summaryFile: '',
    });
    expect(rs.parseArgs(['--suite', 'x:y', '--pass-threshold', '0.9'], {}).passThreshold).toBe(0.9);
    expect(() => rs.parseArgs(['--pass-threshold', 'high'], {})).toThrow(/pass-threshold/);
    expect(() => rs.parseArgs(['--nope'], {})).toThrow();
  });

  it('loads a suite from a file', async () => {
    expect(typeof (await rs.loadSuite(`${SAMPLE}:suite`, process.cwd()))).toBe('function');
  });

  it('loads a suite relative to the working directory', async () => {
    expect(typeof (await rs.loadSuite('sample_suite.ts:suite', ACTION_DIR))).toBe('function');
  });

  it('loads a suite from an installed package', async () => {
    const pkg = join(tmp, 'node_modules', 'my-evals');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'my-evals', exports: { '.': { import: './suite.mjs' } } }));
    writeFileSync(join(pkg, 'suite.mjs'), 'export function suite() { return 1; }\n');
    const fn = await rs.loadSuite('my-evals:suite', join(tmp));
    expect(fn()).toBe(1);
  });

  it('rejects a malformed suite', async () => {
    await expect(rs.loadSuite('no_colon', tmp)).rejects.toThrow('module:function');
    await expect(rs.loadSuite(':suite', tmp)).rejects.toThrow('module:function');
    await expect(rs.loadSuite('nope.ts:suite', tmp)).rejects.toThrow('does not exist');
    await expect(rs.loadSuite(`${FIXTURES}bad_suite.ts:not_callable`, tmp)).rejects.toThrow('is not callable');
    await expect(rs.loadSuite('not-installed-anywhere:suite', tmp)).rejects.toThrow('is not installed');
  });
});

describe('package resolution', () => {
  const install = (exportsField: unknown, extra: Record<string, unknown> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'gha-pkg-'));
    const pkg = join(dir, 'node_modules', '@scope', 'pkg');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@scope/pkg', exports: exportsField, ...extra }));
    const nested = join(dir, 'a', 'b');
    mkdirSync(nested, { recursive: true });
    return { pkg, nested };
  };

  it('resolves the ESM entry of a package from a parent node_modules', () => {
    const { pkg, nested } = install({ '.': { import: { types: './x.d.ts', default: './esm.js' }, require: './cjs.cjs' } });
    expect(rs.resolvePackage('@scope/pkg', nested)).toBe(join(pkg, 'esm.js'));
  });

  it('reads the other exports shapes, module and main', () => {
    expect(rs.resolvePackage('@scope/pkg', install('./s.js').nested)).toMatch(/s\.js$/);
    expect(rs.resolvePackage('@scope/pkg', install({ import: './i.js', require: './r.cjs' }).nested)).toMatch(/i\.js$/);
    expect(rs.resolvePackage('@scope/pkg', install({ '.': { node: './n.js' } }).nested)).toMatch(/n\.js$/);
    expect(rs.resolvePackage('@scope/pkg', install({ '.': { default: './d.js' } }).nested)).toMatch(/d\.js$/);
    expect(rs.resolvePackage('@scope/pkg', install({ '.': { browser: './b.js' } }, { main: './m.js' }).nested)).toMatch(/m\.js$/);
    expect(rs.resolvePackage('@scope/pkg', install(undefined, { module: './mod.js' }).nested)).toMatch(/mod\.js$/);
    expect(rs.resolvePackage('@scope/pkg', install(undefined).nested)).toMatch(/index\.js$/);
  });

  it('resolves a package installed in this checkout', () => {
    expect(rs.resolvePackage('@opentelemetry/api', join(process.cwd(), 'src'))).toBe(
      join(process.cwd(), 'node_modules/@opentelemetry/api/build/src/index.js'),
    );
  });
});

describe('run url', () => {
  it('links the run page', () => {
    expect(rs.runUrl('https://osd.example.com/', 'run_20261028_010101_abcd1234')).toBe(
      'https://osd.example.com/app/agentTraces/evaluations#/runs/run_20261028_010101_abcd1234',
    );
  });

  it('path-encodes the run id', () => {
    expect(rs.runUrl('https://osd', 'a/b c').endsWith('#/runs/a%2Fb%20c')).toBe(true);
  });
});

describe('report', () => {
  it('computes stats and regressions', () => {
    const stats = rs.evaluationStats([result()], 0.5);
    expect(stats.get('exact')!.mean).toBe(0.5);
    expect([stats.get('exact')!.passed, stats.get('exact')!.failed]).toEqual([1, 1]);
    expect([stats.get('half')!.passed, stats.get('half')!.failed]).toEqual([2, 0]);
    expect(rs.checkRegressions(stats, new Map([['half', new rs.Gate('>=', 0.5)]]))).toEqual([]);
    const problems = rs.checkRegressions(
      stats,
      new Map([
        ['exact', new rs.Gate('>=', 0.9)],
        ['missing', new rs.Gate('>=', 0.1)],
      ]),
    );
    expect(problems).toHaveLength(2);
  });

  it('counts pass and fail from the verdicts: a minimize scorer and a label', () => {
    const latency = defineScorer({ name: 'latency_s', direction: 'minimize', threshold: 12 }, (i: unknown) =>
      i === 'fast' ? 9 : 20,
    );
    // The verdict says fail although the value is above the pass threshold.
    const judge = (): EvalScore => ({ name: 'judge', value: 0.9, label: 'fail' });
    const res = evaluate({ name: 'gha-verdicts', task: (x: unknown) => x, data: [{ input: 'fast' }, { input: 'slow' }], scores: [latency, judge] });
    const stats = rs.evaluationStats([res], 0.5);
    expect([stats.get('latency_s')!.passed, stats.get('latency_s')!.failed]).toEqual([1, 1]);
    expect([stats.get('judge')!.passed, stats.get('judge')!.failed]).toEqual([0, 2]);
    expect(stats.get('latency_s')!.mean).toBe(14.5);
    expect(rs.checkRegressions(stats, new Map([['latency_s', new rs.Gate('<=', 15)]]))).toEqual([]);
    expect(rs.checkRegressions(stats, new Map([['latency_s', new rs.Gate('<=', 10)]]))).toEqual([
      '`latency_s`: mean 14.500 is above 10',
    ]);
  });

  it('counts verdict-only scores', () => {
    const res = evaluate({
      name: 'gha-label-only',
      task: (x: unknown) => x,
      data: [{ input: 'a' }],
      scores: [(): EvalScore => ({ name: 'tool_ok', label: 'pass' })],
    });
    const stats = rs.evaluationStats([res], 0.5);
    expect(stats.get('tool_ok')!.mean).toBeUndefined();
    expect([stats.get('tool_ok')!.passed, stats.get('tool_ok')!.count]).toEqual([1, 1]);
    expect(rs.checkRegressions(stats, new Map([['tool_ok', new rs.Gate('>=', 0.5)]]))).toEqual([
      '`tool_ok`: no scores recorded (expected mean >= 0.5)',
    ]);
    const text = rs.renderSummary([res], stats, { dashboardsUrl: '', passThreshold: 0.5, thresholds: new Map(), problems: [] });
    expect(text).toContain('| `tool_ok` | - | 1 | 0 | 1 | 0 |  |');
  });

  it('renders the summary markdown', () => {
    const res = result();
    const stats = rs.evaluationStats([res], 0.5);
    const thresholds = new Map([['exact', new rs.Gate('>=', 0.9)]]);
    const text = rs.renderSummary([res], stats, {
      dashboardsUrl: 'http://osd:5601',
      passThreshold: 0.5,
      thresholds,
      problems: rs.checkRegressions(stats, thresholds),
    });
    expect(text).toContain(`#/runs/${res.summary.runId}`);
    expect(text).toContain('| `exact` | 0.500 | 1 | 1 | 2 | 0 | FAIL (min 0.9) |');
    expect(text).toContain('Regression check failed');
  });

  it('renders a run without scores and a passing gate', () => {
    const res = evaluate({ name: 'gha-empty', task: (x: unknown) => x, data: [{ input: 'a' }], scores: [] });
    const text = rs.renderSummary([res], new Map(), {
      dashboardsUrl: '',
      passThreshold: 0.5,
      thresholds: new Map([['x', new rs.Gate('>=', 0)]]),
      problems: [],
    });
    expect(text).toContain('| (no scores) | | | | | | |');
    expect(text).toContain('Regression check passed.');
    expect(text).toContain('pass_rate -');
  });

  it('fails the gate on errored cases: 19 of 20 raise, 1 scores 1.0', () => {
    const task = (x: unknown) => {
      if (x !== 0) throw new Error('boom');
      return x;
    };
    const accuracy = () => 1.0;
    const res = evaluate({ name: 'gha-errors', task, data: Array.from({ length: 20 }, (_, i) => ({ input: i })), scores: [accuracy] });
    const stats = rs.evaluationStats([res], 0.5);
    expect(stats.get('accuracy')!.mean).toBe(1.0);
    expect(stats.get('accuracy')!.errors).toBe(19);
    const thresholds = new Map([['accuracy', new rs.Gate('>=', 0.8)]]);
    const problems = rs.checkRegressions(stats, thresholds);
    expect(problems).toEqual(['`accuracy`: 19 errored case(s) without a score']);
    const errors = rs.checkErrors([res]);
    expect(errors).toEqual(['**gha-errors**: 19 of 20 case(s) errored (task or scorer raised)']);
    const text = rs.renderSummary([res], stats, { dashboardsUrl: '', passThreshold: 0.5, thresholds, problems, errors });
    expect(text).toContain('| `accuracy` | 1.000 | 1 | 0 | 1 | 19 | FAIL (min 0.8) |');
    expect(text).toContain('Errored cases (job fails)');
  });

  it('fails a gate on a scorer error only without a value', () => {
    const good = () => 1.0;
    const bad = (): number => {
      throw new Error('judge down');
    };
    const res = evaluate({ name: 'gha-scorer-error', task: (x: unknown) => x, data: [{ input: 'a' }], scores: [good, bad] });
    const stats = rs.evaluationStats([res], 0.5, ['good', 'bad']);
    expect([stats.get('good')!.errors, stats.get('bad')!.errors]).toEqual([0, 1]);
    expect(rs.checkRegressions(stats, new Map([['good', new rs.Gate('>=', 0.5)]]))).toEqual([]);
    expect(rs.checkRegressions(stats, new Map([['bad', new rs.Gate('>=', 0.5)]]))).toEqual([
      '`bad`: no scores recorded (expected mean >= 0.5)',
      '`bad`: 1 errored case(s) without a score',
    ]);
  });

  it('keys gates on the evaluation name, not the scorer', () => {
    const quality = (): EvalScore => ({ name: 'answer_quality', value: 0.9 });
    const res = evaluate({ name: 'gha-names', task: (x: unknown) => x, data: [{ input: 'a' }], scores: [quality] });
    const stats = rs.evaluationStats([res], 0.5);
    expect([...stats.keys()]).toEqual(['answer_quality']);
    expect(rs.checkRegressions(stats, new Map([['answer_quality', new rs.Gate('>=', 0.8)]]))).toEqual([]);
  });

  it('counts scored cases as neither passed nor failed', () => {
    const boom = () => {
      throw new Error('x');
    };
    const verdict = (_i: unknown, o: unknown): EvalScore => ({ name: 'exact', value: Number(o === 'a'), label: o === 'a' ? 'pass' : 'fail' });
    const unjudged = evaluate({ name: 'c1', task: (x: unknown) => x, data: [{ input: 'a' }], scores: [] });
    const numeric = evaluate({ name: 'c1b', task: (x: unknown) => x, data: [{ input: 'a' }], scores: [() => 0.3] });
    const bad = evaluate({ name: 'c2', task: boom, data: [{ input: 'a' }], scores: [] });
    const judged = evaluate({ name: 'c3', task: (x: unknown) => x, data: [{ input: 'a' }, { input: 'b' }], scores: [verdict] });
    expect(rs.caseCounts(unjudged)).toEqual({ passed: 0, failed: 0, errors: 0, scored: 1, passRate: undefined });
    expect(rs.caseCounts(numeric)).toEqual({ passed: 0, failed: 0, errors: 0, scored: 1, passRate: undefined });
    expect(rs.caseCounts(bad)).toEqual({ passed: 0, failed: 0, errors: 1, scored: 0, passRate: undefined });
    expect(rs.caseCounts(judged)).toEqual({ passed: 1, failed: 1, errors: 0, scored: 0, passRate: 0.5 });
  });

  it('counts from the verdicts also when resultStatus has no scored status (SDK 0.2.0)', () => {
    const res = evaluate({ name: 'c4', task: (x: unknown) => x, data: [{ input: 'a' }], scores: [() => 0.3] });
    const old = { ...res, cases: res.cases.map((c) => ({ ...c, resultStatus: 'pass' as const, status: 'pass' })) };
    expect(rs.caseCounts(old)).toEqual({ passed: 0, failed: 0, errors: 0, scored: 1, passRate: undefined });
    const text = rs.renderSummary([old], rs.evaluationStats([old], 0.5), {
      dashboardsUrl: '',
      passThreshold: 0.5,
      thresholds: new Map(),
      problems: [],
    });
    expect(text).toContain('(pass 0, fail 0, error 0, scored 1), pass_rate -');
  });
});

describe('setupTelemetry', () => {
  const args = (...argv: string[]) => rs.parseArgs(['--suite', 'x:y', ...argv], {});
  const fakeSdk = () => {
    const register = vi.fn(async () => ({ forceFlush: async () => {}, shutdown: async () => {} }));
    return { register };
  };

  it('passes the base endpoint, unsigned', async () => {
    const sdk = fakeSdk();
    await rs.setupTelemetry(args('--endpoint', 'http://c:4318'), sdk);
    const options = sdk.register.mock.calls[0][0 as never] as Record<string, unknown>;
    expect(options).toMatchObject({ serviceName: 'agent-evals-ci', endpoint: 'http://c:4318', batch: true });
    expect(options.tracesEndpoint).toBeUndefined();
    expect(options.logsEndpoint).toBeUndefined();
    expect('sigv4' in options).toBe(false);
  });

  it('signs both OSIS pipelines with SigV4 when a region is set', async () => {
    const sdk = fakeSdk();
    await rs.setupTelemetry(
      args('--traces-endpoint', 'https://t/v1/traces', '--logs-endpoint', 'https://l/v1/logs', '--aws-region', 'us-east-1'),
      sdk,
    );
    const options = sdk.register.mock.calls[0][0 as never] as Record<string, unknown>;
    expect(options).toMatchObject({
      tracesEndpoint: 'https://t/v1/traces',
      logsEndpoint: 'https://l/v1/logs',
      sigv4: { service: 'osis', region: 'us-east-1' },
    });
    expect(options.endpoint).toBeUndefined();
  });
});

describe('main', () => {
  const fakeProvider = () => ({ forceFlush: vi.fn(async () => {}), shutdown: vi.fn(async () => {}) });

  async function runMain(suite: string, ...extra: string[]) {
    const provider = fakeProvider();
    const summary = join(tmp, 'summary.md');
    const output = join(tmp, 'output.txt');
    const code = await rs.main(
      ['--suite', suite, '--summary-file', summary, '--output-file', output, '--working-directory', tmp, ...extra],
      { env: {}, loadSdk: async () => ({ register: async () => provider }) },
    );
    const read = (f: string) => {
      try {
        return readFileSync(f, 'utf8');
      } catch {
        return '';
      }
    };
    return { code, provider, summary: read(summary), output: read(output) };
  }

  it('passes, writes the summary and the outputs', async () => {
    const { code, provider, summary, output } = await runMain(`${SAMPLE}:suite`, '--dashboards-url', 'http://osd:5601', '--fail-on-regression', 'answer_length=0.1');
    expect(code).toBe(0);
    expect(provider.forceFlush).toHaveBeenCalled();
    expect(provider.shutdown).toHaveBeenCalled();
    expect(summary).toContain('/app/agentTraces/evaluations#/runs/run_');
    expect(summary).toContain('Regression check passed.');
    expect(summary).toContain('cases: 4 (pass 3, fail 1, error 0, scored 0), pass_rate 75.0%');
    expect(output.startsWith('run-id=run_')).toBe(true);
    expect(output).toContain('run-url=http://osd:5601/app/agentTraces/evaluations');
  });

  it('exits 1 when a regression gate fails', async () => {
    const { code, summary, output } = await runMain(`${SAMPLE}:suite`, '--fail-on-regression', 'contains_expected=0.99');
    expect(code).toBe(1);
    expect(summary).toContain('contains_expected`: mean 0.750 is below 0.99');
    expect(output).not.toContain('run-url=');
  });

  it('exits 1 when cases error, without a gate', async () => {
    const { code, summary } = await runMain(`${FIXTURES}erroring_suite.ts:suite`);
    expect(code).toBe(1);
    expect(summary).toContain('pass 0, fail 0, error 2');
    expect(summary).toContain('**all-errored**: 2 of 2 case(s) errored');
  });

  it('accepts a list of results', async () => {
    const { code, summary } = await runMain(`${FIXTURES}list_suite.ts:suite`);
    expect(code).toBe(0);
    expect(summary).toContain('**list-a**');
    expect(summary).toContain('**list-b**');
  });

  it('runs without a summary or output file', async () => {
    const provider = fakeProvider();
    const code = await rs.main(['--suite', `${SAMPLE}:suite`], { env: {}, loadSdk: async () => ({ register: async () => provider }) });
    expect(code).toBe(0);
  });

  it('reports a failed export as a warning and keeps the exit code of the results', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = {
      forceFlush: vi.fn(async () => Promise.reject(new Error('connect ECONNREFUSED'))),
      shutdown: vi.fn(async () => Promise.reject('down')),
    };
    const code = await rs.main(['--suite', `${SAMPLE}:suite`], { env: {}, loadSdk: async () => ({ register: async () => provider }) });
    expect(code).toBe(0);
    expect(error).toHaveBeenCalledWith('warning: telemetry export failed: connect ECONNREFUSED');
    expect(error).toHaveBeenCalledWith('warning: telemetry shutdown failed: down');
  });

  it('exits 2 without a suite', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await rs.main(['--suite', ''], { env: {} })).toBe(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('--suite'));
  });

  it.each([['--fail-on-regression', 'a<1'], ['--pass-threshold', 'x'], ['--unknown']])('exits 2 on bad options %s', async (...argv) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await rs.main(['--suite', 'x:y', ...argv], { env: {} })).toBe(2);
  });

  it.each([
    [['--endpoint', 'http://c:4318/v1/traces']],
    [['--traces-endpoint', 'http://t:4318/v1/traces']],
  ])('exits 2 on endpoints register() rejects: %s', async (argv) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = { ...process.env };
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    try {
      const code = await rs.main(['--suite', 'x:y', '--working-directory', tmp, ...argv], {
        env: {},
        loadSdk: async () => import('../src/index.js'),
      });
      expect(code).toBe(2);
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/^error: /));
    } finally {
      process.env = env;
    }
  });

  it('exits 2 when the SDK is not installed in the working directory', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await rs.main(['--suite', 'x:y', '--working-directory', tmp], { env: {} })).toBe(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('is not installed'));
  });

  it.each(['no_colon', 'missing_file.ts:suite', `${FIXTURES}bad_suite.ts:not_callable`, `${FIXTURES}bad_suite.ts:absent`])(
    'exits 2 on a bad suite %s and shuts the provider down',
    async (suite) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { code, provider } = await runMain(suite);
      expect(code).toBe(2);
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/^error: /));
      expect(provider.shutdown).toHaveBeenCalledOnce();
    },
  );

  it.each(['not_a_result', 'empty_list'])('exits 2 when the suite does not return a BenchmarkResult (%s)', async (fn) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { code, provider } = await runMain(`${FIXTURES}bad_suite.ts:${fn}`);
    expect(code).toBe(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('BenchmarkResult'));
    expect(provider.forceFlush).toHaveBeenCalled();
    expect(provider.shutdown).toHaveBeenCalledOnce();
  });

  it('UT-EXM-018 reports a suite that returns a Benchmark like an evaluate() one', async () => {
    const { code, summary, output } = await runMain(`${FIXTURES}benchmark_suite.ts:suite`, '--fail-on-regression', 'exact=0.5');
    expect(code).toBe(0);
    // By the SDK status of each case: label verdicts, no verdict (scored), explicit status.
    expect(summary).toContain('cases: 4 (pass 1, fail 2, error 0, scored 1)');
    expect(summary).toContain('| `exact` | 0.575 |');
    expect(summary).toContain('Regression check passed.');
    expect(output.startsWith('run-id=run_')).toBe(true);

    const mixed = await runMain(`${FIXTURES}benchmark_suite.ts:mixed`);
    expect(mixed.code).toBe(1);
    expect(mixed.summary).toContain('**bench-errored**: 1 of 1 case(s) errored');
    expect(mixed.summary).toContain('**eval-run**');
  });

  it.each(['withoutCases', 'notClosable'])('UT-EXM-018 exits 2 for a Benchmark without cases (%s)', async (fn) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { code } = await runMain(`${FIXTURES}benchmark_suite.ts:${fn}`);
    expect(code).toBe(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('or a Benchmark'));
  });

  it('flushes and rethrows when the suite throws', async () => {
    const provider = fakeProvider();
    await expect(
      rs.main(['--suite', `${FIXTURES}bad_suite.ts:throws`, '--working-directory', tmp], {
        env: {},
        loadSdk: async () => ({ register: async () => provider }),
      }),
    ).rejects.toThrow('suite blew up');
    expect(provider.forceFlush).toHaveBeenCalled();
  });
});
