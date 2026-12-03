// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Benchmark, evaluate, type EvalScore, type Scorer } from '../src/benchmark.js';
import { resetWarnedKeys } from '../src/internal.js';
import { clearSpans, getFinishedLogRecords } from './setup.js';

const results = () => getFinishedLogRecords().filter((r) => r.eventName === 'gen_ai.evaluation.result');
let log: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  clearSpans();
  resetWarnedKeys();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  log.mockRestore();
  warn.mockRestore();
});

describe('error types of thrown values', () => {
  it('UT-EVL-014 a task that throws a non-Error records its type and text', () => {
    const result = evaluate({ name: 's', task: () => { throw 'plain'; }, data: [{ input: 'q' }], scores: [] });
    expect(result.cases[0]).toMatchObject({ resultStatus: 'error', error: 'plain', errorType: 'string' });
  });

  it('UT-EVL-014 a scorer that throws a non-Error records its type and text', () => {
    const result = evaluate({ name: 's', task: (q) => q, data: [{ input: 'q' }], scores: [function judge() { throw 42; }] });
    expect(result.cases[0].scorerErrors).toEqual(['42']);
    expect(results()[0].attributes['error.type']).toBe('number');
  });

  it("UT-EVL-014 an Error without a constructor name uses its name, else 'Error'", () => {
    const named = new Error('x');
    Object.defineProperty(named, 'constructor', { value: undefined });
    named.name = 'Custom';
    const bare = new Error('y');
    Object.defineProperty(bare, 'constructor', { value: { name: '' } });
    bare.name = '';
    const result = evaluate({
      name: 's',
      task: (q) => { throw q; },
      data: [{ input: named }, { input: bare }],
      scores: [],
    });
    expect(result.cases.map((c) => c.errorType)).toEqual(['Custom', 'Error']);
  });
});

describe('Benchmark.log() checks', () => {
  it('UT-BEN-013 spanId requires traceId', () => {
    const bench = new Benchmark('s');
    expect(() => bench.log({ spanId: '1234567890abcdef', scores: { a: 1 } })).toThrow('spanId requires traceId');
  });

  it('UT-BEN-025 a traceId alone gives a trace-level result', () => {
    const bench = new Benchmark('s');
    bench.log({ traceId: 'abcdef1234567890abcdef1234567890', scores: { a: 1 } });
    const [caseResult] = bench['_cases'];
    bench.close();
    expect(caseResult.traceId).toBeUndefined();
    expect(results()[0].spanContext?.traceId).toBe('abcdef1234567890abcdef1234567890');
  });

  it('UT-BEN-026 names what is wrong with a score', () => {
    const bench = new Benchmark('s');
    expect(() => bench.log({ scores: [7 as never] })).toThrow('scores has 7');
    expect(() => bench.log({ scores: [[1] as never] })).toThrow('scores has an array');
    expect(() => bench.log({ scores: ['x' as never] })).toThrow('scores has a string');
    expect(() => bench.log({ scores: [{ name: 'p', passed: 'yes' } as never] })).toThrow('whose passed is not a boolean');
    expect(() => bench.log({ scores: [{ name: 'l', label: 5 } as never] })).toThrow('whose label is not a string');
    expect(() => bench.log({ scores: [{ name: 'v', value: {} } as never] })).toThrow('whose value is an object');
  });

  it('UT-BEN-027 ids that are not hex give a result without trace context, with a warning once', () => {
    const bench = new Benchmark('s');
    bench.log({ traceId: 'not-hex', spanId: 'nope', scores: { a: 1 } });
    bench.log({ traceId: 'also-bad', spanId: 'zz', scores: { a: 1 } });
    const [caseResult] = bench['_cases'];
    bench.close();
    expect(caseResult.traceId).toBeUndefined();
    expect(results()[0].spanContext).toBeUndefined();
    const warnings = warn.mock.calls.filter((c) => String(c[0]).includes('invalid traceId/spanId'));
    expect(warnings).toHaveLength(1);
  });

  it('UT-BEN-027 ids are 1 to 32 / 1 to 16 hex digits with an optional 0x: longer ones are not used', () => {
    const bench = new Benchmark('s');
    bench.log({ traceId: '0x' + 'a'.repeat(32), spanId: '0x' + 'b'.repeat(16), scores: { ok: 1 } });
    bench.log({ traceId: 'a'.repeat(33), spanId: 'b'.repeat(16), scores: { long: 1 } });
    bench.log({ traceId: 'abc', spanId: 'b'.repeat(17), scores: { longspan: 1 } });
    bench.close();
    const [ok, long, longspan] = results();
    expect([ok.spanContext?.traceId, ok.spanContext?.spanId]).toEqual(['a'.repeat(32), 'b'.repeat(16)]);
    expect(long.spanContext?.traceId).toBeUndefined();
    // A valid trace id with an invalid span id: a trace-level result, no span.
    expect(longspan.spanContext?.spanId || undefined).toBeUndefined();
  });

  it('UT-BEN-028 keeps only string, number and boolean metadata values as attributes', () => {
    const bench = new Benchmark('s');
    bench.log({ scores: [{ name: 'a', value: 1, metadata: { s: 'x', n: 2, b: false, o: { nested: 1 }, u: undefined } }] });
    bench.close();
    const attrs = results()[0].attributes;
    expect(attrs).toMatchObject({ s: 'x', n: 2, b: false });
    expect(attrs['o']).toBeUndefined();
    expect('u' in attrs).toBe(false);
  });

  it('UT-EVL-010 warns about an unused log() evaluatorType once per evaluator and type per process', () => {
    for (const name of ['first', 'second']) {
      const bench = new Benchmark(name);
      bench.log({ evaluator: 'mine', evaluatorType: 'code', scores: [{ name: 'f', value: 1, evaluator: 'ragas' }] });
      bench.close();
    }
    const unused = warn.mock.calls.filter((c) => String(c[0]).includes('applied to no score'));
    expect(unused).toHaveLength(1);
  });
});

describe('a scorer with a hand-made scorerSpec', () => {
  it('UT-EVL-010 lists its declared fields when the declaration applies to no result', () => {
    const scorer = Object.assign(() => ({ name: 'f', value: 1, evaluator: 'ragas' }) as EvalScore, {
      scorerSpec: { name: 'f', threshold: 0.5 },
    }) as unknown as Scorer;
    evaluate({ name: 's', task: (q) => q, data: [{ input: 'q' }], scores: [scorer] });
    const [message] = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('applied to no result'));
    expect(message).toContain('declares threshold');
  });
});
