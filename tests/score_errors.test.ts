// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/** A per-score evaluator error (EvalScore.errorType) next to the case's other scores. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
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
    expect(failed['gen_ai.evaluation.explanation']).toBe('timed out at https://x');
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
      'whose errorType must be a non-empty string; got 5',
    );
    bench.close();
  });

  it('UT-BEN-059 an error result keeps the score explanation, with or without the log call error type', () => {
    const bench = new Benchmark('error-explanations');
    bench.log({ caseId: 'c1', scores: [{ name: 'own', explanation: 'judge 504', errorType: 'E1' }] });
    bench.log({
      caseId: 'c2',
      errorType: 'CaseError',
      scores: [
        { name: 'both', explanation: 'retry budget', errorType: 'E2' },
        { name: 'case_only', value: 0.5, explanation: 'partial' },
      ],
    });
    bench.close();
    const judged = (): EvalScore => ({ name: 'eval_own', explanation: 'rate limited', errorType: 'E3' });
    evaluate({ name: 'suite', task: (q) => q, data: [{ input: 'q' }], scores: [judged] });
    const results = byName();
    const expected: Record<string, [string, string]> = {
      own: ['E1', 'judge 504'],
      both: ['CaseError', 'retry budget'], // the log call's error type wins
      case_only: ['CaseError', 'partial'],
      eval_own: ['E3', 'rate limited'],
    };
    for (const [name, [errorType, explanation]] of Object.entries(expected)) {
      expect(results[name]['error.type'], name).toBe(errorType);
      expect(results[name]['gen_ai.evaluation.explanation'], name).toBe(explanation);
      expect(results[name]['gen_ai.evaluation.score.value'], name).toBeUndefined();
    }
  });

  it.each(['', '  ', '\t\n', 5])('UT-BEN-060 a blank error type (%j) is rejected', (bad) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bench = new Benchmark('blank-error-types');
    const errorType = bad as string;
    for (const call of [
      () => bench.log({ caseId: 'c1', scores: [{ name: 's', errorType }] }),
      () => bench.log({ caseId: 'c2', scores: { s: 1 }, errorType }),
    ]) {
      expect(call).toThrow(TypeError);
      expect(call).toThrow('errorType must be a non-empty string');
    }
    expect(bench.close().totalCases).toBe(0);
    expect(getFinishedLogRecords()).toEqual([]); // nothing sent for a rejected call

    // The same score returned by an evaluate() scorer: checked like a logged score, so the
    // scorer gets an invalid-result error result (TypeError), not an error named "  ".
    const judged = (): EvalScore[] => [
      { name: 'kept', value: 1 },
      { name: 'blank', errorType },
    ];
    const result = evaluate({ name: 'suite', task: (q) => q, data: [{ input: 'q' }], scores: [judged] });
    if (result instanceof Promise) throw new Error('expected a synchronous run');
    const [c] = result.cases;
    expect(c.resultStatus).toBe('error');
    expect(c.errorType).toBe('TypeError');
    expect(c.scores).toEqual({});
    expect(c.scorerErrors?.[0]).toContain('errorType must be a non-empty string');
    expect(Object.keys(byName())).toEqual(['judged']);
    expect(byName()['judged']['error.type']).toBe('TypeError');
    expect(warn).toHaveBeenCalled();
  });
});
