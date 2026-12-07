// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Imported results on the stack: a result timestamp in the past, and a per-score evaluator
 * error next to the case's scored results.
 */

import type { BasicTracerProvider } from '../src/provider.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Benchmark, OpenSearchTraceRetriever, register, score } from '../src/index.js';
import { attrs, EVALUATION_INDEX, OPENSEARCH_URL, OTLP_HTTP_URL, search, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-evals-import');
let provider: BasicTracerProvider;

beforeAll(async () => {
  provider = await register({ endpoint: OTLP_HTTP_URL, serviceName: SERVICE, autoInstrument: false });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterAll(async () => {
  await provider.shutdown();
});

const hex = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');

describe('imported results', () => {
  it('IT-EVL-026 a result sent with a past timestamp is found in a window around it, not in the last minutes', async () => {
    const traceId = hex(32);
    const at = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    score({ name: 'imported_quality', value: 1, traceId, evaluator: 'importer', timestamp: at });
    await provider.forceFlush();
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL });
    const around = { fromTime: new Date(at.getTime() - 60_000), toTime: new Date(at.getTime() + 60_000) };
    const found = await waitFor(
      () => retriever.findEvaluatedTraceIds([traceId], { evaluator: 'importer', ...around }),
      (ids) => ids.size === 1,
      { what: 'the imported result in its window' },
    );
    expect([...found]).toEqual([traceId]);
    const recent = await retriever.findEvaluatedTraceIds([traceId], { fromTime: new Date(Date.now() - 10 * 60_000) });
    expect(recent.size).toBe(0);
  });

  it('IT-EVL-027 a per-score error result is indexed with error.type and no value, next to the scored result', async () => {
    const bench = new Benchmark(unique('suite-per-score'));
    bench.log({
      caseId: 'c1',
      scores: [
        { name: 'relevance', value: 0.8 },
        { name: 'faithfulness', errorType: 'TimeoutError', evaluator: 'judge' },
      ],
    });
    bench.close();
    await provider.forceFlush();
    const docs = await waitFor(
      () => search(EVALUATION_INDEX, { term: { 'attributes.test.suite.run.id': bench.runId } }),
      (r) => r.length >= 2,
      { what: 'the per-score results' },
    );
    const byName = Object.fromEntries(docs.map((d) => [attrs(d)['gen_ai.evaluation.name'], attrs(d)]));
    expect(byName['relevance']['gen_ai.evaluation.score.value']).toBe(0.8);
    expect(byName['relevance']['error.type']).toBeUndefined();
    expect(byName['faithfulness']['error.type']).toBe('TimeoutError');
    expect(byName['faithfulness']['gen_ai.evaluation.score.value']).toBeUndefined();
  });
});
