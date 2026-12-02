// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Less common evaluation flows through the whole pipeline: scorers that throw or return
 * unusable values, results of other evaluators (DeepEval, RAGAS), reruns into an existing run,
 * inline and trace-level online scores, an HTTP handler started from a remote parent inside a
 * case, and the input checks of evaluate(), Benchmark and score().
 */

import { randomBytes } from 'node:crypto';
import { context, ROOT_CONTEXT, SpanKind, trace, TraceFlags } from '@opentelemetry/api';
import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Benchmark,
  defineScorer,
  evaluate,
  observe,
  Op,
  register,
  score,
  withObserve,
  type BenchmarkResult,
  type EvalScore,
} from '../src/index.js';
import { attrs, OTLP_HTTP_URL, resultsOf, spansOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-evals-flows');
let provider: BasicTracerProvider;
let warn: ReturnType<typeof vi.spyOn>;

const agent = observe({ name: 'flow_agent', op: Op.INVOKE_AGENT }, async (q: string) => `answer:${q}`);

/**
 * An agent behind an HTTP handler that continues the caller's trace from request headers: the
 * server span has a remote parent and starts in a context without the case.
 */
async function viaHttp(q: string): Promise<string> {
  const incoming = trace.setSpanContext(ROOT_CONTEXT, {
    traceId: randomBytes(16).toString('hex'),
    spanId: randomBytes(8).toString('hex'),
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  });
  return context.with(incoming, () => withObserve('POST /ask', { kind: SpanKind.SERVER }, () => agent(q)));
}

let flows: BenchmarkResult;
let rerunId: string;
let results: Record<string, unknown>[];
let spans: Record<string, unknown>[];

beforeAll(async () => {
  provider = (await register({ endpoint: OTLP_HTTP_URL, serviceName: SERVICE, autoInstrument: false })) as unknown as BasicTracerProvider;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  const throws = defineScorer({ name: 'flaky_judge', evaluator: 'flaky' }, async () => {
    throw new Error('judge timed out');
  });
  const throwsValue = function stringly() {
    throw 'not an error';
  };
  const returnsNothing = function nothing() {
    return undefined as unknown as number;
  };
  const returnsNaN = defineScorer({ name: 'nan_metric' }, () => NaN);
  const returnsArray = () => [{ name: 'deep_relevance', value: 0.9, evaluator: 'deepeval', evaluatorType: 'external' as const }];
  // Declares a rule, but every result it returns is another evaluator's: the rule applies to none.
  const ragasWrapper = defineScorer({ name: 'faithfulness', threshold: 0.8, evaluator: 'my_wrapper' }, () => ({
    name: 'faithfulness',
    value: 0.5,
    evaluator: 'ragas',
  }));
  const verdictOnly = () => ({ name: 'policy', label: 'FAIL', explanation: 'leaked a secret' }) as EvalScore;
  const bool = function grounded() {
    return true;
  };
  const badShape = function malformed() {
    return [{ name: 'x', value: 'high' }] as unknown as EvalScore[];
  };

  flows = await evaluate({
    name: 'it-flows',
    task: (q) => (q === 'http' ? viaHttp('http') : agent(String(q))),
    data: [{ input: 'q1', caseId: 'flows-1' }, { input: 'http', caseId: 'flows-http' }],
    scores: [throws, throwsValue, returnsNothing, returnsNaN, returnsArray, ragasWrapper, verdictOnly, bool, badShape],
    metadata: { 'test.suite.name': 'reserved, dropped', team: 'evals', nested: { dropped: true } },
    agentName: 'declared_agent',
    recordExpected: false,
  });

  // Re-score an existing run: same run id, a second evaluate() call.
  const rerun = await evaluate({
    name: 'it-flows',
    runId: flows.summary.runId,
    task: (q) => agent(String(q)),
    data: [{ input: 'q1', caseId: 'flows-1', expected: 'secret' }],
    scores: [defineScorer({ name: 'second_pass', threshold: 0.5, direction: 'minimize' }, () => 0.2)],
    recordExpected: false,
  });
  rerunId = rerun.summary.runId;

  const bench = new Benchmark('it-flows-bench', { agentName: 'bench_agent', recordExpected: false });
  bench.log({
    caseId: 'other-evaluators',
    expected: 'kept local only',
    evaluator: 'deepeval',
    evaluatorType: 'external',
    scores: [
      { name: 'g_eval', value: 0.7, scoreMin: 0, scoreMax: 1, metadata: { model: 'x' } },
      { name: 'answer_relevancy', value: 0.6, evaluator: 'ragas' },
    ],
  });
  // A type default that reaches no score of the run warns on close().
  bench.log({ caseId: 'unused-type', evaluator: 'mine', evaluatorType: 'code', scores: [{ name: 'f', value: 1, evaluator: 'ragas' }] });
  bench.close();

  // Online scores: inline in the agent's own span, trace-level, and an invalid span id.
  const online = observe({ name: 'online_agent', op: Op.INVOKE_AGENT }, async () => {
    score({ name: 'inline_quality', value: 3, label: 'ok', evaluatorVersion: '2', evaluatorType: 'human', judgeModel: 'm' });
    return trace.getActiveSpan()!.spanContext();
  });
  const ctx = await online();
  score({ name: 'trace_quality', value: 1, traceId: ctx.traceId, level: 'trace', attributes: { region: 'eu', 'gen_ai.evaluation.name': 'x' } });
  score({
    name: 'latency_s',
    value: 14,
    threshold: 12,
    direction: 'minimize',
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    responseId: 'resp-1',
    conversationId: 'conv-flows',
    judgeTraceId: ctx.traceId,
    judgePromptName: 'latency_rubric',
    judgePromptVersion: '3',
    attributes: { tags: ['a'], weight: 2 },
  });
  score({ name: 'bad_span', value: 1, traceId: ctx.traceId, spanId: 'zz' });
  score({ name: 'bad_trace', value: 1, traceId: 'not-hex' });
  await provider.forceFlush();

  results = await waitFor(() => resultsOf(SERVICE), (r) => r.length >= 27, { what: 'the flow results' });
  spans = await waitFor(() => spansOf(SERVICE), (s) => s.length >= 3, { what: 'the flow spans' });
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await provider?.shutdown();
});

const named = (name: string, caseId?: string) =>
  results.filter((r) => attrs(r)['gen_ai.evaluation.name'] === name && (!caseId || attrs(r)['test.case.id'] === caseId));

describe('scorers that fail', () => {
  it('send an error result, without the message, under the evaluation name', () => {
    const [flaky] = named('flaky_judge', 'flows-1');
    expect(attrs(flaky)).toMatchObject({ 'error.type': 'Error', 'opensearch.gen_ai.evaluation.evaluator.name': 'flaky' });
    expect(JSON.stringify(flaky)).not.toContain('judge timed out');
    expect(attrs(named('stringly', 'flows-1')[0])['error.type']).toBe('string');
    for (const name of ['nothing', 'nan_metric', 'malformed']) {
      expect(attrs(named(name, 'flows-1')[0])['error.type'], name).toBe('TypeError');
    }
    expect(flows.cases[0].scorerErrors).toContain('judge timed out');
    expect(flows.cases[0].resultStatus).toBe('error');
  });

  it('warns about unusable results', () => {
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('scorer "nothing" returned a undefined');
    expect(text).toContain('scorer "nan_metric" returned NaN');
    expect(text).toContain('whose value is a string');
  });
});

describe('results of other evaluators', () => {
  it('keep their own evaluator, and get none of the declaration', () => {
    const [deep] = named('deep_relevance', 'flows-1');
    expect(attrs(deep)).toMatchObject({
      'opensearch.gen_ai.evaluation.evaluator.name': 'deepeval',
      'opensearch.gen_ai.evaluation.evaluator.type': 'external',
    });
    const [ragas] = named('faithfulness', 'flows-1');
    expect(attrs(ragas)['opensearch.gen_ai.evaluation.evaluator.name']).toBe('ragas');
    expect(attrs(ragas)['opensearch.gen_ai.evaluation.score.threshold']).toBeUndefined();
    expect(warn.mock.calls.some((c) => String(c[0]).includes('which applied to no result'))).toBe(true);
  });

  it('Benchmark.log() defaults go only on the scores of the default evaluator', () => {
    const [g] = named('g_eval');
    expect(attrs(g)).toMatchObject({
      'opensearch.gen_ai.evaluation.evaluator.name': 'deepeval',
      'opensearch.gen_ai.evaluation.evaluator.type': 'external',
      'opensearch.gen_ai.evaluation.score.min': 0,
      'opensearch.gen_ai.evaluation.score.max': 1,
      'gen_ai.agent.name': 'bench_agent',
      model: 'x',
    });
    expect(attrs(g)['opensearch.test.case.expected']).toBeUndefined();
    const [relevancy] = named('answer_relevancy');
    expect(attrs(relevancy)['opensearch.gen_ai.evaluation.evaluator.type']).toBeUndefined();
    expect(warn.mock.calls.some((c) => String(c[0]).includes('applied to no score'))).toBe(true);
  });
});

describe('verdicts and metadata', () => {
  it('a FAIL label, a boolean and a minimize rule are verdicts', () => {
    expect(attrs(named('policy', 'flows-1')[0])['gen_ai.evaluation.score.label']).toBe('fail');
    expect(attrs(named('grounded', 'flows-1')[0])).toMatchObject({ 'gen_ai.evaluation.score.value': 1, 'gen_ai.evaluation.score.label': 'pass' });
    expect(attrs(named('second_pass')[0])).toMatchObject({
      'gen_ai.evaluation.score.label': 'pass',
      'opensearch.gen_ai.evaluation.score.direction': 'minimize',
    });
  });

  it('reserved metadata keys and non-scalar values are dropped; the declared agent is used', () => {
    const r = attrs(named('policy', 'flows-1')[0]);
    expect(r['team']).toBe('evals');
    expect(r['test.suite.name']).toBe('it-flows');
    expect(r['nested']).toBeUndefined();
    expect(r['gen_ai.agent.name']).toBe('declared_agent');
  });

  it('a second evaluate() with the same runId reports into the same run', () => {
    expect(rerunId).toBe(flows.summary.runId);
    const runIds = new Set(named('second_pass').map((r) => attrs(r)['test.suite.run.id']));
    expect([...runIds]).toEqual([flows.summary.runId]);
  });
});

describe('an HTTP handler inside a case', () => {
  it('a server span started from a remote parent is the case root of the only running case', () => {
    // Data Prepper holds spans of a trace whose root it never receives (the remote caller's) for
    // minutes, so the span is checked through the case result and its evaluation results.
    const caseResult = flows.cases.find((c) => c.caseId === 'flows-http')!;
    expect(caseResult.spanId).toMatch(/^[0-9a-f]{16}$/);
    const http = named('policy', 'flows-http')[0];
    expect(http['spanId']).toBe(caseResult.spanId);
    expect(http['traceId']).toBe(caseResult.traceId);
  });
});

describe('online score()', () => {
  it('inline: parented to the active span, with the judge fields', () => {
    const [inline] = named('inline_quality');
    const root = spans.find((s) => s['name'] === 'invoke_agent online_agent')!;
    expect(inline['spanId']).toBe(root['spanId']);
    expect(attrs(inline)).toMatchObject({
      'opensearch.gen_ai.evaluation.evaluator.version': '2',
      'opensearch.gen_ai.evaluation.evaluator.type': 'human',
      'gen_ai.request.model': 'm',
      'gen_ai.evaluation.score.label': 'ok',
    });
  });

  it('trace-level, with extra attributes; reserved ones are dropped with a warning', () => {
    const [t] = named('trace_quality');
    expect(t['spanId']).toBe('');
    expect(attrs(t)).toMatchObject({ region: 'eu', 'opensearch.gen_ai.evaluation.level': 'trace' });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('dropped attributes the SDK sets itself'))).toBe(true);
  });

  it('a minimize rule fails a value above the threshold; the response, conversation and judge fields go along', () => {
    expect(attrs(named('latency_s')[0])).toMatchObject({
      'gen_ai.evaluation.score.label': 'fail',
      'gen_ai.response.id': 'resp-1',
      'gen_ai.conversation.id': 'conv-flows',
      'gen_ai.prompt.name': 'latency_rubric',
      'gen_ai.prompt.version': '3',
      weight: 2,
    });
    expect(attrs(named('latency_s')[0])['tags']).toBeUndefined();
    expect(attrs(named('latency_s')[0])['opensearch.gen_ai.evaluation.judge.trace_id']).toMatch(/^[0-9a-f]{32}$/);
  });

  it('invalid ids fall back to the trace, or to no trace context, with a warning', () => {
    expect(named('bad_span')[0]['spanId']).toBe('');
    expect(named('bad_span')[0]['traceId']).not.toBe('');
    expect(named('bad_trace')[0]['traceId']).toBe('');
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('ignoring invalid spanId');
    expect(text).toContain('ignoring invalid traceId');
  });
});

describe('input checks', () => {
  it('defineScorer() rejects an invalid declaration', () => {
    expect(() => defineScorer({ direction: 'up' as never }, () => 1)).toThrow(/direction must be one of/);
    expect(() => defineScorer({ evaluatorType: 'robot' as never }, () => 1)).toThrow(/evaluatorType must be one of/);
    expect(() => defineScorer({ threshold: Infinity }, () => 1)).toThrow(/threshold must be a finite number/);
    expect(() => defineScorer({ evaluator: 3 as never }, () => 1)).toThrow(/evaluator must be a string/);
  });

  it('evaluate() and Benchmark reject an empty runId', () => {
    expect(() => evaluate({ name: 'x', runId: ' ', task: () => 1, data: [], scores: [] })).toThrow(/runId must be a non-empty string/);
    expect(() => new Benchmark('x', { runId: '' })).toThrow(/runId/);
  });

  it('Benchmark.log() rejects invalid scores and defaults, emitting nothing', () => {
    const bench = new Benchmark('checks');
    expect(() => bench.log({ evaluator: 1 as never, scores: { a: 1 } })).toThrow(/evaluator must be a string/);
    expect(() => bench.log({ evaluatorType: 'robot' as never, scores: { a: 1 } })).toThrow(/evaluatorType must be one of/);
    expect(() => bench.log({ scores: [{ name: 'a', judgeModel: 1 } as never] })).toThrow(/whose judgeModel is not a string/);
    expect(() => bench.log({ scores: [{ name: 'a', direction: 'up' } as never] })).toThrow(/whose direction must be one of/);
    expect(() => bench.log({ scores: [{ value: 1 } as never] })).toThrow(/without a string name/);
    expect(() => bench.log({ scores: [null as never] })).toThrow(/scores has null/);
    expect(() => bench.log({ status: 'great' as never })).toThrow(/status must be one of/);
    // An errored case's values are not sent, so they are not checked.
    bench.log({ errorType: 'TimeoutError', scores: [{ name: 'a', value: NaN }] });
    bench.close();
    expect(() => bench.close()).toThrow('Benchmark is already closed');
    expect(() => bench.log({})).toThrow('Benchmark is already closed');
  });

  it('score() rejects a spanId without a traceId', () => {
    expect(() => score({ name: 'x', value: 1, spanId: '1234567890abcdef' })).toThrow(/spanId requires traceId/);
  });
});
