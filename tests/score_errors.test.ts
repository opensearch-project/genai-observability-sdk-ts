// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/** A per-score evaluator error (EvalScore.errorType) next to the case's other scores. */

import { beforeEach, describe, expect, it } from 'vitest';
import { Benchmark, evaluate, type EvalScore } from '../src/benchmark.js';
import { clearSpans, getFinishedLogRecords } from './setup.js';

beforeEach(() => clearSpans());

function byName() {
  return Object.fromEntries(getFinishedLogRecords().map((r) => [r.attributes['gen_ai.evaluation.name'], r.attributes]));
}

describe('per-score error', () => {
  it('UT-BEN-058 Benchmark.log(): the failed score is an error result, the others keep their values, the case errors', () => {
    const bench = new Benchmark('per-score');
    bench.log({
      caseId: 'c1',
      scores: [
        { name: 'relevance', value: 0.9, threshold: 0.5 },
        // A timed-out judge may report NaN: value, label and passed are not checked.
        { name: 'faithfulness', value: NaN, label: 'fail', explanation: 'timed out at https://x', errorType: 'TimeoutError', evaluator: 'judge' },
      ],
    });
    const summary = bench.close();
    const results = byName();
    expect(results['relevance']['gen_ai.evaluation.score.value']).toBe(0.9);
    expect(results['relevance']['error.type']).toBeUndefined();
    const failed = results['faithfulness'];
    expect(failed['error.type']).toBe('TimeoutError');
    expect(failed['gen_ai.evaluation.score.value']).toBeUndefined();
    expect(failed['gen_ai.evaluation.score.label']).toBeUndefined();
    expect(failed['gen_ai.evaluation.explanation']).toBeUndefined();
    expect(failed['opensearch.gen_ai.evaluation.evaluator.name']).toBe('judge');
    expect(summary.errorCount).toBe(1);
    expect(Object.keys(summary.scores)).toEqual(['relevance']);
  });

  it('UT-BEN-058 evaluate(): a scorer that returns a failed score errors the case, the other scores are sent', () => {
    const judged = (): EvalScore[] => [
      { name: 'quality', value: 4 },
      { name: 'safety', errorType: 'RateLimitError' },
    ];
    const result = evaluate({ name: 'per-score-eval', task: (q) => q, data: [{ input: 'q', caseId: 'c1' }], scores: [judged] });
    if (result instanceof Promise) throw new Error('expected a synchronous run');
    const results = byName();
    expect(results['quality']['gen_ai.evaluation.score.value']).toBe(4);
    expect(results['safety']['error.type']).toBe('RateLimitError');
    expect(results['safety']['gen_ai.evaluation.score.value']).toBeUndefined();
    expect(result.cases[0].resultStatus).toBe('error');
    expect(result.cases[0].errorType).toBe('RateLimitError');
    expect(result.summary.errorCount).toBe(1);
  });

  it('UT-BEN-058 an errorType that is not a string is rejected like any malformed score', () => {
    const bench = new Benchmark('bad-error');
    expect(() => bench.log({ caseId: 'c', scores: [{ name: 'x', value: 1, errorType: 5 as unknown as string }] })).toThrow(
      'whose errorType is not a string',
    );
    bench.close();
  });
});
