// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { trace } from '@opentelemetry/api';
import { Benchmark, BenchmarkCase, evaluate } from '../src/benchmark.js';
import { clearSpans, getFinishedLogRecords, getFinishedSpans } from './setup.js';

const tracer = () => trace.getTracer('benchmark-case-test');
const results = () => getFinishedLogRecords().filter((r) => r.eventName === 'gen_ai.evaluation.result');
const span = (name: string) => getFinishedSpans().find((s) => s.name === name)!;

/** An async agent: a root span with one child, both ended before it resolves. */
async function agent(input: string, attributes: Record<string, string> = {}): Promise<string> {
  return tracer().startActiveSpan(`invoke_agent ${input}`, { attributes }, async (root) => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    tracer().startActiveSpan(`chat ${input}`, (child) => child.end());
    root.end();
    return `answer:${input}`;
  });
}

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  clearSpans();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  log.mockRestore();
  clearSpans();
});

describe('Benchmark.case() (ts#105)', () => {
  it('UT-BEN-004 UT-BEN-024 stamps the agent root span like evaluate() and parents the case results to it', async () => {
    const bench = new Benchmark('suite', {
      agentName: 'travel',
      agentVersion: 'v3',
      ciPipeline: { 'cicd.pipeline.run.id': '42' },
    });
    const output = await bench.case({ caseId: 'c1', caseName: 'paris' }, () => agent('q1'));
    expect(output).toBe('answer:q1');
    bench.log({ caseId: 'c1', input: 'q1', output, scores: [{ name: 'accuracy', value: 1, threshold: 0.5 }] });
    const summary = bench.close();

    const root = span('invoke_agent q1');
    expect(root.parentSpanContext?.spanId).toBeUndefined();
    expect(root.attributes).toMatchObject({
      'test.suite.name': 'suite',
      'test.suite.run.id': bench.runId,
      'test.case.id': 'c1',
      'test.case.name': 'paris',
      'cicd.pipeline.run.id': '42',
      'gen_ai.agent.name': 'travel',
      'gen_ai.agent.version': 'v3',
    });
    // Only the case's root: its children are not stamped.
    expect(span('chat q1').attributes['test.case.id']).toBeUndefined();

    const [result] = results();
    expect(result.spanContext?.traceId).toBe(root.spanContext().traceId);
    expect(result.spanContext?.spanId).toBe(root.spanContext().spanId);
    expect(result.attributes['test.case.name']).toBe('paris');
    expect(summary.passCount).toBe(1);
  });

  it('UT-BEN-029 records the case trace on the local result', async () => {
    const bench = new Benchmark('suite');
    await bench.case({ caseId: 'c1' }, () => agent('q1'));
    bench.log({ caseId: 'c1', scores: { accuracy: 1 } });
    const [caseResult] = bench['_cases'];
    bench.close();
    expect(caseResult.traceId).toBe(span('invoke_agent q1').spanContext().traceId);
    expect(caseResult.spanId).toBe(span('invoke_agent q1').spanContext().spanId);
  });

  it('UT-BEN-030 runs a synchronous agent and returns its value directly', () => {
    const bench = new Benchmark('suite');
    const out = bench.case({ caseId: 'sync' }, () =>
      tracer().startActiveSpan('invoke_agent sync', (s) => {
        s.end();
        return 7;
      }),
    );
    expect(out).toBe(7);
    // The case has ended: a later span is not part of it.
    tracer().startActiveSpan('after', (s) => s.end());
    bench.close();
    expect(span('invoke_agent sync').attributes['test.case.id']).toBe('sync');
    expect(span('after').attributes['test.case.id']).toBeUndefined();
  });

  it('UT-EVL-005 is its own trace, also inside another span', async () => {
    const bench = new Benchmark('suite');
    await tracer().startActiveSpan('caller', async (caller) => {
      await bench.case({ caseId: 'c1' }, () => agent('q1'));
      caller.end();
    });
    bench.close();
    const root = span('invoke_agent q1');
    expect(root.parentSpanContext?.spanId).toBeUndefined();
    expect(root.spanContext().traceId).not.toBe(span('caller').spanContext().traceId);
    expect(span('caller').attributes['test.case.id']).toBeUndefined();
  });

  it('UT-BEN-009 passes a throw on, keeping the root so the case can be logged as an error', () => {
    const bench = new Benchmark('suite');
    expect(() =>
      bench.case({ caseId: 'boom' }, () =>
        tracer().startActiveSpan('invoke_agent boom', (s) => {
          s.end();
          throw new TypeError('agent failed');
        }),
      ),
    ).toThrow('agent failed');
    bench.log({ caseId: 'boom', error: 'agent failed', errorType: 'TypeError', scores: [{ name: 'accuracy' }] });
    const summary = bench.close();
    const [result] = results();
    expect(result.spanContext?.spanId).toBe(span('invoke_agent boom').spanContext().spanId);
    expect(result.attributes['error.type']).toBe('TypeError');
    expect(summary.errorCount).toBe(1);
  });

  it('UT-BEN-030 passes a rejection on after the case ends', async () => {
    const bench = new Benchmark('suite');
    await expect(
      bench.case({ caseId: 'rej' }, async () => {
        await agent('rej');
        throw new Error('later');
      }),
    ).rejects.toThrow('later');
    tracer().startActiveSpan('after', (s) => s.end());
    bench.close();
    expect(span('invoke_agent rej').attributes['test.case.id']).toBe('rej');
    expect(span('after').attributes['test.case.id']).toBeUndefined();
  });

  it('UT-BEN-011 keeps overlapping cases apart', async () => {
    const bench = new Benchmark('suite');
    await Promise.all([
      bench.case({ caseId: 'a' }, () => agent('a')),
      bench.case({ caseId: 'b' }, () => agent('b')),
    ]);
    bench.log({ caseId: 'a', scores: { s: 1 } });
    bench.log({ caseId: 'b', scores: { s: 1 } });
    bench.close();
    expect(span('invoke_agent a').attributes['test.case.id']).toBe('a');
    expect(span('invoke_agent b').attributes['test.case.id']).toBe('b');
    const [ra, rb] = results();
    expect(ra.spanContext?.spanId).toBe(span('invoke_agent a').spanContext().spanId);
    expect(rb.spanContext?.spanId).toBe(span('invoke_agent b').spanContext().spanId);
  });

  it('UT-AGT-001 names the agent the root span names when none is declared', async () => {
    const bench = new Benchmark('suite');
    await bench.case({ caseId: 'c1' }, () => agent('q1', { 'gen_ai.agent.name': 'weather', 'gen_ai.agent.version': '2' }));
    bench.log({ caseId: 'c1', scores: { s: 1 } });
    bench.close();
    const [result] = results();
    expect(result.attributes['gen_ai.agent.name']).toBe('weather');
    expect(result.attributes['gen_ai.agent.version']).toBe('2');
  });

  it('UT-BEN-031 an explicit traceId / spanId in log() wins over the captured root', async () => {
    const bench = new Benchmark('suite');
    await bench.case({ caseId: 'c1' }, () => agent('q1'));
    const traceId = 'abcdef1234567890abcdef1234567890';
    bench.log({ caseId: 'c1', traceId, spanId: '1234567890abcdef', scores: { s: 1 } });
    bench.close();
    expect(results()[0].spanContext?.traceId).toBe(traceId);
  });

  it('UT-BEN-032 a case whose agent starts no span gives results without trace context', () => {
    const bench = new Benchmark('suite');
    bench.case({ caseId: 'quiet' }, () => 'no spans');
    bench.log({ caseId: 'quiet', scores: { s: 1 } });
    bench.close();
    expect(results()[0].spanContext).toBeUndefined();
  });

  it('UT-BEN-032 other cases of log() are not parented to a case() root', async () => {
    const bench = new Benchmark('suite');
    await bench.case({ caseId: 'c1' }, () => agent('q1'));
    bench.log({ caseId: 'other', scores: { s: 1 } });
    bench.close();
    expect(results()[0].spanContext).toBeUndefined();
  });

  it('UT-BEN-011 does not disturb a concurrent evaluate() run', async () => {
    const bench = new Benchmark('bench');
    const [evaluated] = await Promise.all([
      evaluate({ name: 'eval', task: (q) => agent(String(q)), data: [{ input: 'e', caseId: 'e' }], scores: [] }),
      bench.case({ caseId: 'b' }, () => agent('b')),
    ]);
    bench.close();
    expect(span('invoke_agent e').attributes['test.suite.name']).toBe('eval');
    expect(span('invoke_agent b').attributes['test.suite.name']).toBe('bench');
    expect(evaluated.cases[0].spanId).toBe(span('invoke_agent e').spanContext().spanId);
  });

  it('UT-BEN-010 checks its arguments', () => {
    const bench = new Benchmark('suite');
    expect(() => bench.case({ caseId: '' }, () => 1)).toThrow(/caseId must be a non-empty string/);
    expect(() => bench.case({ caseId: '  ' }, () => 1)).toThrow(/caseId/);
    expect(() => bench.case(undefined as never, () => 1)).toThrow(/caseId/);
    expect(() => bench.case({ caseId: 'x', caseName: 3 as never }, () => 1)).toThrow(/caseName must be a string/);
    expect(() => bench.case({ caseId: 'x' }, 'not a function' as never)).toThrow(/fn must be a function/);
    bench.close();
    expect(() => bench.case({ caseId: 'x' }, () => 1)).toThrow('Benchmark is already closed');
  });
});

describe('the BenchmarkCase handle', () => {
  it('UT-BEN-005 has the case id, name, and the hex ids of the root once it started', async () => {
    const bench = new Benchmark('suite');
    let before: [string | undefined, string | undefined] = ['x', 'x'];
    let handle: BenchmarkCase | undefined;
    await bench.case({ caseId: 'c1', caseName: 'first' }, async (c) => {
      handle = c;
      before = [c.traceId, c.spanId];
      return agent('q1');
    });
    bench.close();
    expect(before).toEqual([undefined, undefined]);
    expect(handle!.caseId).toBe('c1');
    expect(handle!.caseName).toBe('first');
    expect(handle!.traceId).toBe(span('invoke_agent q1').spanContext().traceId);
    expect(handle!.spanId).toBe(span('invoke_agent q1').spanContext().spanId);
  });

  it('UT-BEN-006 c.log() and log() inside the callback default to the case', async () => {
    const bench = new Benchmark('suite');
    await bench.case({ caseId: 'c1', caseName: 'named' }, async (c) => {
      await agent('q1');
      c.log({ scores: { via_handle: 1 } });
      bench.log({ scores: { via_benchmark: 1 } });
      // An explicit caseId is another case.
      bench.log({ caseId: 'elsewhere', scores: { other: 1 } });
    });
    bench.log({ scores: { outside: 1 } });
    bench.close();
    const byName = Object.fromEntries(results().map((r) => [r.attributes['gen_ai.evaluation.name'], r]));
    const root = span('invoke_agent q1').spanContext();
    for (const name of ['via_handle', 'via_benchmark']) {
      expect(byName[name].attributes['test.case.id']).toBe('c1');
      expect(byName[name].attributes['test.case.name']).toBe('named');
      expect(byName[name].spanContext?.spanId).toBe(root.spanId);
    }
    expect(byName['other'].attributes['test.case.id']).toBe('elsewhere');
    expect(byName['outside'].attributes['test.case.id']).not.toBe('c1');
  });

  it("UT-BEN-006 log() inside another Benchmark's case does not take that case", async () => {
    const a = new Benchmark('a');
    const b = new Benchmark('b');
    await a.case({ caseId: 'ca' }, () => {
      b.log({ scores: { s: 1 } });
    });
    a.close();
    b.close();
    expect(results()[0].attributes['test.case.id']).not.toBe('ca');
  });

  it('UT-BEN-007 log({ caseId }) after the callback finds the case again', async () => {
    const bench = new Benchmark('suite');
    await bench.case({ caseId: 'later' }, () => agent('q2'));
    bench.log({ caseId: 'later', scores: { s: 1 } });
    bench.close();
    expect(results()[0].spanContext?.spanId).toBe(span('invoke_agent q2').spanContext().spanId);
  });

  it('UT-BEN-008 the latest run of a case id wins', async () => {
    const bench = new Benchmark('suite');
    await bench.case({ caseId: 'twice' }, () => agent('run1'));
    await bench.case({ caseId: 'twice' }, () => agent('run2'));
    bench.log({ caseId: 'twice', scores: { s: 1 } });
    bench.close();
    expect(results()[0].spanContext?.spanId).toBe(span('invoke_agent run2').spanContext().spanId);
  });
});
