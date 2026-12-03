// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * How evaluate(), Benchmark and score() record the values they are given: expected outputs of
 * any type (JSON, a function, circular, over the 8192-character cap), a run description over the
 * 1024-character cap, reserved metadata keys, the agent version read from the evaluated span, and
 * an inline score under a remote (non-recording) parent span. Checked in OpenSearch.
 */

import { context, ROOT_CONTEXT, trace, TraceFlags } from '@opentelemetry/api';
import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Benchmark, enrich, evaluate, observe, Op, register, score } from '../src/index.js';
import { normalizeSpanId, normalizeTraceId, resetWarnedKeys, resolveAgent } from '../src/internal.js';
import { attrs, OTLP_HTTP_URL, resultsOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-inputs');
const REMOTE_TRACE = 'c0ffee00c0ffee00c0ffee00c0ffee00';
const REMOTE_SPAN = 'beadbeadbeadbead';
let provider: BasicTracerProvider;
let results: Record<string, unknown>[];
let warnings: string[];

const circular: Record<string, unknown> = { kind: 'loop' };
circular.self = circular;
function expectedFn() {
  return 'not data';
}
const LONG = '\u{1F600}'.repeat(8200);

const agent = observe({ name: 'versioned_agent', op: Op.INVOKE_AGENT }, async (q: string) => {
  enrich({ 'gen_ai.agent.version': '3.1.4' });
  return `answer:${q}`;
});

beforeAll(async () => {
  provider = (await register({
    endpoint: OTLP_HTTP_URL,
    serviceName: SERVICE,
    autoInstrument: false,
    agentName: 'default_agent',
    agentVersion: '0.0.1',
  })) as unknown as BasicTracerProvider;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await evaluate({
    name: 'inputs-suite',
    runName: 'inputs run',
    runDescription: 'd'.repeat(1100),
    task: (q) => agent(String(q)),
    data: [
      { input: 'json', expected: { answer: 42, tags: ['a'] }, caseId: 'json-case' },
      { input: 'fn', expected: expectedFn, caseId: 'fn-case' },
      { input: 'circular', expected: circular, caseId: 'circular-case' },
      { input: 'long', expected: LONG, caseId: 'long-case' },
    ],
    scores: [() => 1],
    metadata: { 'test.case.id': 'reserved', team: 'it' },
  });
  // 600 emoji: 1200 UTF-16 units but 600 characters, so within the 1024-character cap.
  const bench = new Benchmark('inputs-bench', {
    runName: '   ',
    runDescription: '\u{1F680}'.repeat(600),
    metadata: { 'gen_ai.operation.name': 'reserved' },
  });
  bench.log({ caseId: 'bench-case', expected: 7, scores: { accuracy: 1 } });
  bench.close();
  // An inline score under a remote parent: the active span is not recording and exposes no attributes.
  const remote = trace.setSpanContext(ROOT_CONTEXT, { traceId: REMOTE_TRACE, spanId: REMOTE_SPAN, traceFlags: TraceFlags.SAMPLED, isRemote: true });
  context.with(remote, () => score({ name: 'remote_parent_score', value: 1 }));
  // An inline score in a span that names no agent: the register() default agent is used.
  observe(function plainStep() { score({ name: 'plain_span_score', value: 1 }); })();
  warnings = warn.mock.calls.map((c) => String(c[0]));
  await provider.forceFlush();
  results = await waitFor(() => resultsOf(SERVICE), (r) => r.length >= 7, { what: 'every result' });
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await provider?.shutdown();
});

const resultOf = (caseId: string) => results.find((r) => attrs(r)['test.case.id'] === caseId)!;

describe('recorded inputs in OpenSearch', () => {
  it('IT-EVL-020 expected outputs: JSON, String() of a function or a circular value, capped at 8192 characters', () => {
    expect(attrs(resultOf('json-case'))['opensearch.test.case.expected']).toBe('{"answer":42,"tags":["a"]}');
    expect(attrs(resultOf('fn-case'))['opensearch.test.case.expected']).toBe(String(expectedFn));
    expect(attrs(resultOf('circular-case'))['opensearch.test.case.expected']).toBe('[object Object]');
    const long = attrs(resultOf('long-case'));
    expect(Array.from(String(long['opensearch.test.case.expected']))).toHaveLength(8192);
    expect(long['opensearch.test.case.expected_truncated']).toBe(true);
    expect(attrs(resultOf('bench-case'))['opensearch.test.case.expected']).toBe('7');
  });

  it('IT-RUN-003 a run description is capped at 1024 characters; a blank run name is left out', () => {
    expect(String(attrs(resultOf('json-case'))['opensearch.test.suite.run.description'])).toHaveLength(1024);
    expect(attrs(resultOf('json-case'))['opensearch.test.suite.run.name']).toBe('inputs run');
    expect(attrs(resultOf('bench-case'))).not.toHaveProperty('opensearch.test.suite.run.name');
    expect(attrs(resultOf('bench-case'))['opensearch.test.suite.run.description']).toBe('\u{1F680}'.repeat(600));
  });

  it('IT-EVL-018 reserved metadata keys warn once each and do not replace SDK attributes', () => {
    expect(warnings.filter((m) => m.includes('Key "test.case.id" is reserved'))).toHaveLength(1);
    expect(warnings.some((m) => m.includes('Key "gen_ai.operation.name" is reserved'))).toBe(true);
    expect(attrs(resultOf('json-case'))['team']).toBe('it');
  });

  it('IT-EVL-021 the agent version comes from the evaluated span', () => {
    expect(attrs(resultOf('json-case'))).toMatchObject({ 'gen_ai.agent.name': 'versioned_agent', 'gen_ai.agent.version': '3.1.4' });
  });

  it('IT-EVL-022 an inline score under a remote parent is parented to it; the agent is the register() default', () => {
    const result = results.find((r) => attrs(r)['gen_ai.evaluation.name'] === 'remote_parent_score')!;
    expect([result['traceId'], result['spanId']]).toEqual([REMOTE_TRACE, REMOTE_SPAN]);
    expect(attrs(result)).toMatchObject({ 'gen_ai.agent.name': 'default_agent', 'gen_ai.agent.version': '0.0.1' });
  });

  it('IT-EVL-022 an inline score in a span that names no agent carries the register() default agent', () => {
    const result = results.find((r) => attrs(r)['gen_ai.evaluation.name'] === 'plain_span_score')!;
    expect(attrs(result)).toMatchObject({ 'gen_ai.agent.name': 'default_agent', 'gen_ai.agent.version': '0.0.1' });
    expect(resolveAgent()).toEqual({ 'gen_ai.agent.name': 'default_agent', 'gen_ai.agent.version': '0.0.1' });
  });

  it('IT-EVL-018 after resetWarnedKeys(), a reserved key warns again', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetWarnedKeys();
    new Benchmark('again', { metadata: { 'test.case.id': 'x' } }).close();
    expect(warn.mock.calls.some((c) => String(c[0]).includes('Key "test.case.id" is reserved'))).toBe(true);
    warn.mockRestore();
  });

  it('IT-EDGE-006 a hex id is read with or without 0x', () => {
    expect([normalizeTraceId('0xABC'), normalizeTraceId('abc')]).toEqual(['0'.repeat(29) + 'abc', '0'.repeat(29) + 'abc']);
    expect([normalizeSpanId('0x10'), normalizeSpanId('zz'), normalizeTraceId('0x0')]).toEqual(['0'.repeat(14) + '10', null, null]);
  });

  it('IT-EVL-025 evaluate with invalid options throws at the call, before any task runs, also for an async task', () => {
    let ran = false;
    const asyncTask = async () => {
      ran = true;
      return 1;
    };
    expect(() => evaluate({ name: 'bad', runId: '', task: asyncTask, data: [{ input: 1 }], scores: [] })).toThrow(/runId must be a non-empty string/);
    expect(() => evaluate({ name: 'bad', runDescription: 3 as never, task: asyncTask, data: [{ input: 1 }], scores: [] })).toThrow(
      /runDescription must be a string/,
    );
    expect(ran).toBe(false);
  });

  it('IT-CFG-013 a run name that is not a string is rejected before the run starts', () => {
    expect(() => evaluate({ name: 'bad', runName: 7 as never, task: () => 1, data: [{ input: 1 }], scores: [] })).toThrow(
      /runName must be a string; got number/,
    );
  });
});
