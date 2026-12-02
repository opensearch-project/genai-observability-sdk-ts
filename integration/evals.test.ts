// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * score(), evaluate() and Benchmark -> gen_ai.evaluation.result events -> Data Prepper ->
 * otel-v1-genai-evaluation*, parented to the agent root spans in otel-v1-apm-span-*.
 */

import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Benchmark,
  defineScorer,
  enrich,
  evaluate,
  observe,
  Op,
  register,
  score,
  OpenSearchTraceRetriever,
  type BenchmarkResult,
  type BenchmarkSummary,
} from '../src/index.js';
import { attrs, EVALUATION_INDEX, LOGS_INDEX, OPENSEARCH_URL, OTLP_HTTP_URL, resultsOf, search, spansOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-evals');
let provider: BasicTracerProvider;

const agent = observe({ name: 'qa_agent', op: Op.INVOKE_AGENT }, async (question: string) => {
  enrich({ model: 'mock', inputMessages: [{ role: 'user', content: question }] });
  if (question === 'explode') throw new RangeError('agent blew up');
  return `answer:${question}`;
});
const exact = defineScorer(
  { name: 'exact_match', threshold: 1, scoreMin: 0, scoreMax: 1, evaluator: 'it_exact', evaluatorType: 'code' },
  (_input, output, expected) => (output === expected ? 1 : 0),
);
const relevance = async () => 0.42; // no verdict
const judge = defineScorer(
  { name: 'quality', evaluatorType: 'llm_judge', judgeModel: 'mock-judge', evaluatorDescription: 'Is it good?' },
  async () => ({ name: 'quality', value: 4, label: 'Good', passed: true, explanation: 'fine' }),
);

let evaluated: BenchmarkResult;
let summary: BenchmarkSummary;
let benchRunId: string;
let results: Record<string, unknown>[];
let spans: Record<string, unknown>[];

beforeAll(async () => {
  provider = (await register({
    endpoint: OTLP_HTTP_URL,
    serviceName: SERVICE,
    agentName: 'qa_agent',
    agentVersion: '1.0.0',
    autoInstrument: false,
    compression: 'gzip',
  })) as unknown as BasicTracerProvider;
  vi.spyOn(console, 'log').mockImplementation(() => {});

  evaluated = await evaluate({
    name: 'it-offline',
    runName: 'integration run',
    runDescription: 'evaluate() through the whole pipeline',
    task: (q) => agent(String(q)),
    data: [
      { input: 'q1', expected: 'answer:q1', caseId: 'pass-case', caseName: 'passes' },
      { input: 'q2', expected: 'something else', caseId: 'fail-case' },
      { input: 'explode', caseId: 'error-case' },
    ],
    scores: [exact, relevance, judge],
    metadata: { dataset: 'it' },
    ciPipeline: { 'cicd.pipeline.name': 'it', 'cicd.pipeline.run.id': '7' },
  });

  const bench = new Benchmark('it-bench', { runName: 'bench run', metadata: { harness: 'custom' } });
  benchRunId = bench.runId;
  const out = await bench.case({ caseId: 'b-1', caseName: 'bench case' }, () => agent('b1'));
  bench.log({ caseId: 'b-1', input: 'b1', output: out, expected: 'answer:b1', scores: [{ name: 'accuracy', value: 1, threshold: 0.5 }] });
  bench.log({ caseId: 'b-2', input: 'b2', scores: { latency_ms: 120 } });
  bench.log({ caseId: 'b-3', error: 'timeout', errorType: 'TimeoutError', scores: [{ name: 'accuracy' }], evaluator: 'deepeval' });
  summary = bench.close();

  score({ name: 'session_quality', value: 5, traceId: evaluated.cases[0].traceId, level: 'trace', evaluator: 'it_online' });
  await provider.forceFlush();

  // 3 cases x 3 scorers + 3 Benchmark results + 1 score().
  results = await waitFor(() => resultsOf(SERVICE), (r) => r.length >= 13, { what: 'every evaluation result' });
  spans = await waitFor(() => spansOf(SERVICE), (s) => s.length >= 4, { what: 'the agent spans' });
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await provider?.shutdown();
});

const resultOf = (caseId: string, name: string) =>
  results.find((r) => attrs(r)['test.case.id'] === caseId && attrs(r)['gen_ai.evaluation.name'] === name)!;

describe('evaluate()', () => {
  it('IT-EVL-007 summarizes the run locally: error > fail > pass > scored', () => {
    expect(evaluated.cases.map((c) => c.resultStatus)).toEqual(['pass', 'fail', 'error']);
    expect(evaluated.summary).toMatchObject({ passCount: 1, failCount: 1, errorCount: 1, scoredCount: 0, passRate: 0.5 });
  });

  it('IT-EVL-001 stamps test.* and cicd.* on the agent root span of each case', () => {
    const root = spans.find((s) => attrs(s)['test.case.id'] === 'pass-case')!;
    expect(root['name']).toBe('invoke_agent qa_agent');
    expect(attrs(root)).toMatchObject({
      'test.suite.name': 'it-offline',
      'test.suite.run.id': evaluated.summary.runId,
      'test.case.name': 'passes',
      'cicd.pipeline.name': 'it',
      'cicd.pipeline.run.id': '7',
      'gen_ai.agent.name': 'qa_agent',
    });
    expect(root['traceId']).toBe(evaluated.cases[0].traceId);
    expect(root['spanId']).toBe(evaluated.cases[0].spanId);
  });

  it('IT-EVL-002 sends one result per scorer, parented to the root span, with the verdict as label', () => {
    const pass = resultOf('pass-case', 'exact_match');
    expect(pass['eventName']).toBe('gen_ai.evaluation.result');
    expect(pass['traceId']).toBe(evaluated.cases[0].traceId);
    expect(pass['spanId']).toBe(evaluated.cases[0].spanId);
    expect(attrs(pass)).toMatchObject({
      'gen_ai.evaluation.score.value': 1,
      'gen_ai.evaluation.score.label': 'pass',
      'opensearch.gen_ai.evaluation.evaluator.name': 'it_exact',
      'opensearch.gen_ai.evaluation.evaluator.type': 'code',
      'opensearch.gen_ai.evaluation.score.threshold': 1,
      'opensearch.test.suite.run.name': 'integration run',
      'opensearch.test.case.expected': 'answer:q1',
      'gen_ai.agent.name': 'qa_agent',
      'gen_ai.agent.version': '1.0.0',
      dataset: 'it',
    });
    expect(attrs(resultOf('fail-case', 'exact_match'))['gen_ai.evaluation.score.label']).toBe('fail');
  });

  it('IT-EVL-003 sends a no-verdict score without a label, and the judge context of a judge', () => {
    const scored = resultOf('pass-case', 'relevance');
    expect(attrs(scored)['gen_ai.evaluation.score.value']).toBe(0.42);
    expect(attrs(scored)['gen_ai.evaluation.score.label']).toBeUndefined();
    const judged = attrs(resultOf('pass-case', 'quality'));
    expect(judged).toMatchObject({
      'gen_ai.evaluation.score.label': 'pass',
      'opensearch.gen_ai.evaluation.judge_label': 'Good',
      'gen_ai.request.model': 'mock-judge',
      'opensearch.gen_ai.evaluation.evaluator.description': 'Is it good?',
      'gen_ai.evaluation.explanation': 'fine',
    });
  });

  it('IT-EVL-019 sends an error result for every scorer when the task throws', () => {
    const errored = attrs(resultOf('error-case', 'exact_match'));
    expect(errored['error.type']).toBe('RangeError');
    expect(errored['gen_ai.evaluation.score.value']).toBeUndefined();
  });
});

describe('Benchmark', () => {
  it('IT-EVL-007 summarizes: a dict score with no verdict is scored, not passed', () => {
    expect(summary).toMatchObject({ passCount: 1, failCount: 0, scoredCount: 1, errorCount: 1, passRate: 1, runName: 'bench run' });
  });

  it('IT-EVL-004 case() stamps the root span and log() parents its results to it', () => {
    const root = spans.find((s) => attrs(s)['test.case.id'] === 'b-1')!;
    expect(attrs(root)).toMatchObject({ 'test.suite.name': 'it-bench', 'test.suite.run.id': benchRunId, 'test.case.name': 'bench case' });
    const result = resultOf('b-1', 'accuracy');
    expect(result['traceId']).toBe(root['traceId']);
    expect(result['spanId']).toBe(root['spanId']);
    expect(attrs(result)).toMatchObject({ 'test.case.name': 'bench case', harness: 'custom', 'gen_ai.evaluation.score.label': 'pass' });
  });

  it('IT-EVL-009 log() without case() sends results without trace context, and errors as error results', () => {
    expect(resultOf('b-2', 'latency_ms')['traceId']).toBe('');
    const errored = attrs(resultOf('b-3', 'accuracy'));
    expect(errored).toMatchObject({ 'error.type': 'TimeoutError', 'opensearch.gen_ai.evaluation.evaluator.name': 'deepeval' });
  });
});

describe('score()', () => {
  it('IT-EVL-006 sends a trace-level online result, without test.* attributes', () => {
    const online = results.find((r) => attrs(r)['gen_ai.evaluation.name'] === 'session_quality')!;
    expect(online['traceId']).toBe(evaluated.cases[0].traceId);
    expect(attrs(online)['opensearch.gen_ai.evaluation.level']).toBe('trace');
    expect(attrs(online)['test.suite.run.id']).toBeUndefined();
    // Whole numbers are sent as doubles, so the field maps as a number.
    expect(attrs(online)['gen_ai.evaluation.score.value']).toBe(5);
  });

  it('IT-EVL-008 every result of a run carries the suite, run name, CI and run metadata, and goes to the evaluation index only', async () => {
    const run = results.filter((r) => attrs(r)['test.suite.run.id'] === evaluated.summary.runId);
    expect(run).toHaveLength(9);
    for (const r of run) {
      expect(r['eventName']).toBe('gen_ai.evaluation.result');
      expect(attrs(r)).toMatchObject({
        'test.suite.name': 'it-offline',
        'opensearch.test.suite.run.name': 'integration run',
        'cicd.pipeline.name': 'it',
        'cicd.pipeline.run.id': '7',
        dataset: 'it',
      });
    }
    const inLogs = await search(LOGS_INDEX, { term: { 'resource.attributes.service.name': SERVICE } });
    expect(inLogs).toEqual([]);
    expect(await search(EVALUATION_INDEX, { term: { eventName: 'gen_ai.evaluation.result' } }, 1)).toHaveLength(1);
  });
});

describe('offline runs and traffic', () => {
  it.each(['dsl', 'ppl'] as const)('IT-RET-026 offline runs in a service are not listed as its traffic, and are listed on request (%s)', async (queryLanguage) => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage });
    // Every agent run of the service is an evaluate() or Benchmark case.
    expect(await retriever.listRootSpans({ services: [SERVICE] })).toEqual([]);
    const all = await retriever.listRootSpans({ services: [SERVICE], excludeTestRuns: false });
    const runIds = all.map((r) => attrs(r.raw)['test.suite.run.id']);
    expect(runIds.sort()).toEqual([benchRunId, ...Array(3).fill(evaluated.summary.runId)].sort());
  });
});
