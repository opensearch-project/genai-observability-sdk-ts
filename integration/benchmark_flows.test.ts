// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Benchmark.case() and the local result keys through the whole pipeline: sync and failing
 * agents in case(), results of several evaluators that share an evaluation name, verdicts that
 * change within a case, and the checks of case() and log().
 */

import type { BasicTracerProvider } from '../src/provider.js';
import { trace } from '@opentelemetry/api';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Benchmark,
  defineScorer,
  evaluate,
  observe,
  Op,
  register,
  type BenchmarkResult,
  type BenchmarkSummary,
  type EvalScore,
} from '../src/index.js';
import { attrs, OTLP_HTTP_URL, resultsOf, spansOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-bench-flows');
let provider: BasicTracerProvider;
let warn: ReturnType<typeof vi.spyOn>;
let bench: Benchmark;
let summary: BenchmarkSummary;
let keyed: BenchmarkResult;
let results: Record<string, unknown>[];
let spans: Record<string, unknown>[];

const syncAgent = observe({ name: 'sync_agent', op: Op.INVOKE_AGENT }, (q: string) => `sync:${q}`);
const failingAgent = observe({ name: 'failing_agent', op: Op.INVOKE_AGENT }, (q: string): string => {
  throw new TypeError(`cannot answer ${q}`);
});

beforeAll(async () => {
  provider = (await register({ endpoint: OTLP_HTTP_URL, serviceName: SERVICE, agentName: 'bench_flows', autoInstrument: false })) as unknown as BasicTracerProvider;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  bench = new Benchmark('it-bench-flows');
  const out = bench.case({ caseId: 'sync' }, () => syncAgent('a'));
  bench.log({ caseId: 'sync', output: out, scores: [{ name: 'ok', passed: false }, { name: 'ok', passed: true }] });
  let thrown: unknown;
  try {
    bench.case({ caseId: 'throws', caseName: 'fails' }, () => failingAgent('b'));
  } catch (e) {
    thrown = e;
  }
  bench.log({ caseId: 'throws', error: String(thrown), errorType: (thrown as Error).name, scores: [{ name: 'ok' }] });
  // The same evaluation name from three evaluators, and a name that looks like a derived key.
  bench.log({
    caseId: 'shared-name',
    scores: [
      { name: 'relevance', value: 0.9, evaluator: 'ragas' },
      { name: 'relevance', value: 0.4, evaluator: 'deepeval' },
      { name: 'relevance (deepeval)', value: 0.1 },
      { name: 'relevance', value: 0.7 },
    ],
  });
  summary = bench.close();

  // A failing result's value is kept over a later passing one of the same evaluator and name.
  const twice = function twice() {
    return [
      { name: 'accuracy', value: 0.2, threshold: 0.5 },
      { name: 'accuracy', value: 0.9, threshold: 0.5 },
      { name: 'note' },
    ] as EvalScore[];
  };
  const anonymous = (() => () => false)();
  Object.defineProperty(anonymous, 'name', { value: '' });
  const ownerless = defineScorer({ threshold: 1 }, Object.defineProperty(() => ({ name: 'x', value: 1, evaluator: 'other' }), 'name', { value: '' }));
  keyed = await evaluate({
    name: 'it-keys',
    task: (q) => syncAgent(String(q)),
    data: [{ input: 'k1', caseId: 'k1' }],
    scores: [twice, anonymous, ownerless],
  });
  await provider.forceFlush();
  results = await waitFor(() => resultsOf(SERVICE), (r) => r.length >= 10, { what: 'the bench flow results' });
  spans = await waitFor(() => spansOf(SERVICE), (s) => s.length >= 3, { what: 'the bench flow spans' });
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await provider?.shutdown();
});

describe('Benchmark.case()', () => {
  it('IT-EVL-012 stamps a synchronous agent, and a failing one, whose case is still logged', () => {
    expect(bench.name).toBe('it-bench-flows');
    const sync = spans.find((s) => s['name'] === 'invoke_agent sync_agent' && attrs(s)['test.case.id'] === 'sync')!;
    const failed = spans.find((s) => s['name'] === 'invoke_agent failing_agent')!;
    expect(attrs(failed)).toMatchObject({ 'test.case.id': 'throws', 'test.case.name': 'fails' });
    const errorResult = results.find((r) => attrs(r)['test.case.id'] === 'throws')!;
    expect(errorResult['spanId']).toBe(failed['spanId']);
    expect(attrs(errorResult)).toMatchObject({ 'error.type': 'TypeError', 'test.case.name': 'fails' });
    const okResult = results.find((r) => attrs(r)['test.case.id'] === 'sync')!;
    expect(okResult['spanId']).toBe(sync['spanId']);
  });

  it('IT-EVL-013 a fail verdict of a name is not replaced by a later pass', () => {
    expect(summary).toMatchObject({ failCount: 1, errorCount: 1, scoredCount: 1 });
  });

  it('IT-CFG-010 checks its arguments and the run state', () => {
    const b = new Benchmark('checks');
    expect(() => b.case({ caseId: '' }, () => 1)).toThrow(/caseId/);
    expect(() => b.case(null as never, () => 1)).toThrow(/caseId/);
    expect(() => b.case({ caseId: 'x', caseName: 1 as never }, () => 1)).toThrow(/caseName/);
    expect(() => b.case({ caseId: 'x' }, null as never)).toThrow(/fn must be a function/);
    expect(() => b.log({ spanId: '1234567890abcdef' })).toThrow(/spanId requires traceId/);
    b.log({ caseId: 'no-scores' });
    b.log({ traceId: trace.getActiveSpan()?.spanContext().traceId ?? 'abcdef1234567890abcdef1234567890', scores: { a: 1 } });
    expect(() => b.log({ scores: [{ name: 'p', passed: 1 } as never] })).toThrow(/passed is not a boolean/);
    expect(() => b.log({ scores: [{ name: 'l', label: true } as never] })).toThrow(/label is not a string/);
    expect(() => b.log({ scores: [[] as never] })).toThrow(/an array/);
    expect(() => b.log({ scores: [{ name: 'o', value: {} } as never] })).toThrow(/an object/);
    expect(() => b.log({ errorType: '  ', scores: { a: 1 } })).toThrow('errorType must be a non-empty string; got "  "');
    expect(() => b.log({ scores: [{ name: 'e', errorType: 5 } as never] })).toThrow('errorType must be a non-empty string; got 5');
    b.close();
    expect(() => b.case({ caseId: 'late' }, () => 1)).toThrow('Benchmark is already closed');
  });
});

describe('local result keys', () => {
  it('IT-EDGE-003 give each evaluator of a shared name its own key, and its own result in the index', () => {
    const shared = results.filter((r) => attrs(r)['test.case.id'] === 'shared-name');
    expect(shared.map((r) => attrs(r)['opensearch.gen_ai.evaluation.evaluator.name'] ?? null).sort()).toEqual(
      ['deepeval', 'ragas', null, null].sort(),
    );
  });

  it('IT-EVL-013 IT-EVL-014 keep the failing value, and name an anonymous scorer "score"', () => {
    expect(keyed.cases[0].scores['accuracy']).toBe(0.2);
    expect(keyed.cases[0].verdicts?.['accuracy']).toBe('fail');
    expect(keyed.cases[0].verdicts?.['score']).toBe('fail');
    const names = results.filter((r) => attrs(r)['test.suite.name'] === 'it-keys').map((r) => attrs(r)['gen_ai.evaluation.name']);
    expect(names).toEqual(expect.arrayContaining(['accuracy', 'note', 'score', 'x']));
  });

  it('IT-EDGE-003 warn about a declaration that reached no result, also for a scorer without an evaluator', () => {
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toMatch(/\(evaluator none\) declares threshold/);
  });
});

describe('warnings and odd errors', () => {
  it('IT-EVL-015 names the evaluator a declaration belongs to, and warns once per process', async () => {
    const other = () => ({ name: 'm', value: 1, evaluator: 'ragas' });
    const byFunctionName = defineScorer({ threshold: 1 }, function wrapperMetric() {
      return other();
    });
    const handMade = Object.assign(() => other(), { scorerSpec: { name: 'hand', threshold: 1 } });
    for (let i = 0; i < 2; i++) {
      await evaluate({ name: 'warns', task: (q) => q, data: [{ input: 'q' }], scores: [byFunctionName, handMade as never] });
    }
    const text = warn.mock.calls.map((c) => String(c[0]));
    expect(text.filter((m) => m.includes('"wrapperMetric" (the function name)'))).toHaveLength(1);
    expect(text.filter((m) => m.includes('scorer "hand"'))).toHaveLength(1);
    for (let i = 0; i < 2; i++) {
      const b = new Benchmark('type-default');
      b.log({ evaluatorType: 'human', scores: [{ name: 'f', value: 1, evaluator: 'ragas' }] });
      b.close();
    }
    expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('(evaluator unset) applied to no score'))).toHaveLength(1);
  });

  it('IT-EVL-016 records the type of thrown non-Errors, and ignores ids that are not hex', async () => {
    const stripped = new Error('no constructor name');
    Object.defineProperty(stripped, 'constructor', { value: undefined });
    stripped.name = '';
    const result = await evaluate({
      name: 'odd-errors',
      task: (q) => {
        throw q === 'plain' ? 'plain failure' : stripped;
      },
      data: [{ input: 'plain' }, { input: 'stripped' }],
      scores: [],
    });
    expect(result.cases.map((c) => [c.errorType, c.error])).toEqual([
      ['string', 'plain failure'],
      ['Error', 'no constructor name'],
    ]);
    const b = new Benchmark('bad-ids');
    b.log({ traceId: 'not-hex', spanId: 'nope', scores: { a: 1 } });
    expect(b['_cases'][0].traceId).toBeUndefined();
    b.close();
  });
});

describe('the BenchmarkCase handle', () => {
  it('IT-EVL-005 c.log() parents the case result to the root span the handle names', async () => {
    const b = new Benchmark('it-handle');
    let ids: [string | undefined, string | undefined] = [undefined, undefined];
    await b.case({ caseId: 'h-1', caseName: 'handle' }, async (c) => {
      await Promise.resolve(syncAgent('h'));
      ids = [c.traceId, c.spanId];
      c.log({ scores: [{ name: 'via_handle', value: 1, threshold: 0.5 }] });
    });
    b.close();
    await provider.forceFlush();
    const [result] = await waitFor(
      async () => (await resultsOf(SERVICE)).filter((r) => attrs(r)['gen_ai.evaluation.name'] === 'via_handle'),
      undefined,
      { what: 'the handle result' },
    );
    expect([result['traceId'], result['spanId']]).toEqual(ids);
    expect(attrs(result)).toMatchObject({ 'test.case.id': 'h-1', 'test.case.name': 'handle' });
  });

  it('IT-EVL-009 log() inside case() is parented to the case root; an error result outside a case has no trace context', async () => {
    const b = new Benchmark('it-log-inside');
    let ids: [string | undefined, string | undefined] = [undefined, undefined];
    await b.case({ caseId: 'inside-1' }, async (c) => {
      await Promise.resolve(syncAgent('i'));
      ids = [c.traceId, c.spanId];
      b.log({ scores: [{ name: 'inside_relevance', value: 0.42 }], evaluator: 'external-judge' });
    });
    b.log({ caseId: 'outside-1', error: 'timeout', errorType: 'TimeoutError', scores: [{ name: 'outside_accuracy' }] });
    b.close();
    await provider.forceFlush();
    const docs = await waitFor(
      async () => (await resultsOf(SERVICE)).filter((r) => attrs(r)['test.suite.name'] === 'it-log-inside'),
      (d) => d.length >= 2,
      { what: 'the log() results' },
    );
    const inside = docs.find((d) => attrs(d)['gen_ai.evaluation.name'] === 'inside_relevance')!;
    expect([inside['traceId'], inside['spanId']]).toEqual(ids);
    expect(attrs(inside)).toMatchObject({ 'test.case.id': 'inside-1', 'opensearch.gen_ai.evaluation.evaluator.name': 'external-judge' });
    const outside = docs.find((d) => attrs(d)['gen_ai.evaluation.name'] === 'outside_accuracy')!;
    expect(attrs(outside)['error.type']).toBe('TimeoutError');
    expect([outside['traceId'], outside['spanId']]).toEqual(['', '']);
  });
});
