// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// getTrace(), getSession(), getSpans(), time ranges and the deprecated getTraces() / since.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_WINDOW_MS, OpenSearchTraceRetriever, resetRetrieverWarnings } from '../src/retrieval.js';
import { fakeSearch } from './helpers/fake_opensearch.js';

type Doc = Record<string, unknown>;
const span = (o: { traceId: string; spanId: string; start: string; parent?: string; op?: string; agent?: string; service?: string; conversation?: string; legacy?: boolean; testRun?: string }): Doc => ({
  traceId: o.traceId,
  spanId: o.spanId,
  parentSpanId: o.parent ?? '',
  name: `${o.op ?? 'invoke_agent'} ${o.spanId}`,
  startTime: o.start,
  serviceName: o.service ?? 'svc',
  attributes: {
    'gen_ai.operation.name': o.op ?? 'invoke_agent',
    ...(o.agent ? { 'gen_ai.agent.name': o.agent } : {}),
    ...(o.conversation ? { [o.legacy ? 'conversation_id' : 'gen_ai.conversation.id']: o.conversation } : {}),
    ...(o.testRun ? { 'test.suite.run.id': o.testRun } : {}),
  },
});

const DOCS = [
  span({ traceId: 'a', spanId: 'a1', start: '2026-01-01T00:00:00.123999999Z', conversation: 's1' }),
  span({ traceId: 'a', spanId: 'a2', parent: 'a1', op: 'chat', start: '2026-01-01T00:00:00.124000000Z' }),
  span({ traceId: 'a', spanId: 'a3', parent: 'a1', op: 'execute_tool', start: '2026-01-01T00:00:00.124000001Z', agent: 'A' }),
  span({ traceId: 'b', spanId: 'b1', start: '2026-01-01T00:00:01Z', conversation: 's1', legacy: true, agent: 'B', service: 'other' }),
  span({ traceId: 'c', spanId: 'c1', start: '2026-01-01T00:00:02Z', testRun: 'run-1', agent: 'A' }),
];
const dsl = (docs = DOCS) => new OpenSearchTraceRetriever({ client: { search: fakeSearch(docs) }, queryLanguage: 'dsl' });
const at = (iso: string) => new Date(iso);
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetRetrieverWarnings();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at('2026-01-01T00:05:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  warn.mockRestore();
});

describe('getTrace', () => {
  it('UT-RET-073 returns the spans of one trace, earliest first, or undefined', async () => {
    const trace = await dsl().getTrace('a');
    expect(trace?.traceId).toBe('a');
    expect(trace?.spans.map((s) => s.spanId)).toEqual(['a1', 'a2', 'a3']);
    expect(await dsl().getTrace('nope')).toBeUndefined();
    expect((await dsl().getTrace('a', { maxSpans: 2 }))?.spans).toHaveLength(2);
    await expect(dsl().getTrace('')).rejects.toThrow('traceId must be a non-empty string');
  });
});

describe('getSession', () => {
  it('UT-RET-074 returns the traces of a session, by the current and the older attribute, or undefined', async () => {
    const session = await dsl().getSession('s1');
    expect(session?.sessionId).toBe('s1');
    expect(session?.traces.map((t) => [t.traceId, t.spans.length])).toEqual([
      ['a', 3],
      ['b', 1],
    ]);
    expect(session?.truncated).toBe(false);
    // No fallback to a trace id, unlike getTraces().
    expect(await dsl().getSession('a')).toBeUndefined();
    const one = await dsl().getSession('s1', { maxTraces: 1, maxSpans: 2 });
    expect(one?.traces.map((t) => t.traceId)).toEqual(['a']);
    expect(one?.truncated).toBe(true);
    await expect(dsl().getSession('')).rejects.toThrow('sessionId must be a non-empty string');
  });
});

describe('getSpans', () => {
  it('UT-RET-075 filters spans by trace, session, service, agent, operation and test run, earliest first', async () => {
    const since = { startTime: at('2025-12-31T00:00:00Z') };
    const r = dsl();
    const ids = async (o: Parameters<OpenSearchTraceRetriever['getSpans']>[0]) => (await r.getSpans({ ...since, ...o })).map((s) => s.spanId);
    expect(await ids({})).toEqual(['a1', 'a2', 'a3', 'b1', 'c1']);
    expect(await ids({ traceId: 'a' })).toEqual(['a1', 'a2', 'a3']);
    expect(await ids({ sessionId: 's1' })).toEqual(['a1', 'b1']);
    expect(await ids({ services: ['other', ' '] })).toEqual(['b1']);
    expect(await ids({ agentName: 'A' })).toEqual(['a3', 'c1']);
    expect(await ids({ operationName: ['chat', 'execute_tool'] })).toEqual(['a2', 'a3']);
    expect(await ids({ excludeTestRuns: true })).toEqual(['a1', 'a2', 'a3', 'b1']);
    expect(await ids({ maxResults: 2 })).toEqual(['a1', 'a2']);
    await expect(r.getSpans({ maxResults: 0 })).rejects.toThrow(/maxResults must be a positive integer/);
    await expect(r.getSpans({ traceId: '' })).rejects.toThrow('traceId must be a non-empty string');
    await expect(r.getSpans({ sessionId: 5 as never })).rejects.toThrow('sessionId must be a non-empty string');
  });
});

describe('time ranges', () => {
  it('UT-RET-076 startTime is inclusive and endTime exclusive, at nanosecond edges', async () => {
    const r = dsl();
    const edge = at('2026-01-01T00:00:00.124Z');
    const before = await r.getSpans({ startTime: at('2025-12-31T00:00:00Z'), endTime: edge });
    expect(before.map((s) => s.spanId)).toEqual(['a1']); // .123999999 is before .124
    const after = await r.getSpans({ startTime: edge, endTime: at('2026-01-01T00:00:01Z') });
    expect(after.map((s) => s.spanId)).toEqual(['a2', 'a3']); // .124000000 is in, b1 at :01 is out
    expect((await r.getTrace('a', { startTime: edge }))?.spans.map((s) => s.spanId)).toEqual(['a2', 'a3']);
    expect((await r.getSession('s1', { endTime: edge }))?.traces.map((t) => t.spans.length)).toEqual([1]);
    const roots = await r.listRootSpans({ startTime: at('2026-01-01T00:00:00.5Z'), endTime: at('2026-01-01T00:00:01.5Z') });
    expect(roots.map((s) => s.traceId)).toEqual(['b']);
  });

  it('UT-RET-077 startTime must be before endTime, and both valid dates', async () => {
    const r = dsl();
    const t = at('2026-01-01T00:00:00Z');
    await expect(r.getSpans({ startTime: t, endTime: t })).rejects.toThrow(/startTime must be before endTime/);
    await expect(r.listRootSpans({ startTime: at('2026-01-02T00:00:00Z'), endTime: t })).rejects.toThrow(/startTime must be before endTime/);
    await expect(r.getTrace('a', { startTime: new Date('nope') })).rejects.toThrow(/startTime must be a valid Date/);
    await expect(r.getSession('s1', { endTime: '2026' as never })).rejects.toThrow(/endTime must be a valid Date/);
    await expect(r.findEvaluatedTraceIds(['a'], { startTime: t, endTime: t })).rejects.toThrow(/startTime must be before endTime/);
  });

  it('UT-RET-078 listing reads default to the last 15 minutes; reads by id have no default', async () => {
    expect(DEFAULT_TIME_WINDOW_MS).toBe(15 * 60 * 1000);
    const docs = [
      span({ traceId: 'old', spanId: 'o', start: '2026-01-01T00:04:00Z' }),
      span({ traceId: 'older', spanId: 'x', start: '2025-12-31T23:49:59Z' }),
    ];
    const r = dsl(docs);
    expect((await r.listRootSpans()).map((s) => s.traceId)).toEqual(['old']);
    expect((await r.getSpans()).map((s) => s.spanId)).toEqual(['o']);
    expect((await r.getTrace('older'))?.spans).toHaveLength(1);
  });

  it('UT-RET-079 findEvaluatedTraceIds counts only results in the time range', async () => {
    const event = (traceId: string, time: string): Doc => ({ traceId, eventName: 'gen_ai.evaluation.result', '@timestamp': time, attributes: {} });
    const r = dsl([event('t1', '2026-01-01T00:00:00Z'), event('t2', '2026-01-01T00:01:00Z')]);
    expect([...(await r.findEvaluatedTraceIds(['t1', 't2']))].sort()).toEqual(['t1', 't2']);
    expect([...(await r.findEvaluatedTraceIds(['t1', 't2'], { startTime: at('2026-01-01T00:00:30Z') }))]).toEqual(['t2']);
    expect([...(await r.findEvaluatedTraceIds(['t1', 't2'], { endTime: at('2026-01-01T00:00:30Z') }))]).toEqual(['t1']);
  });
});

describe('deprecated forms', () => {
  it('UT-RET-080 getTraces() still works as before and warns once that it is deprecated', async () => {
    const r = dsl();
    expect((await r.getTraces('s1')).traces.map((t) => t.traceId)).toEqual(['a', 'b']);
    // A trace id when no session has it.
    expect((await r.getTraces('c')).traces.map((t) => t.traceId)).toEqual(['c']);
    const deprecations = warn.mock.calls.filter((c) => String(c[0]).includes('getTraces() is deprecated'));
    expect(deprecations).toHaveLength(1);
  });

  it('UT-RET-081 since is a deprecated alias of startTime, warned once, and not combinable with it', async () => {
    const r = dsl();
    const roots = await r.listRootSpans({ since: at('2026-01-01T00:00:01.5Z') });
    expect(roots.map((s) => s.traceId)).toEqual([]);
    expect((await r.listRootSpans({ since: at('2026-01-01T00:00:00.5Z'), excludeTestRuns: false })).map((s) => s.traceId)).toEqual(['c', 'b']);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('since }) is deprecated'))).toHaveLength(1);
    await expect(r.listRootSpans({ since: at('2026-01-01T00:00:00Z'), startTime: at('2026-01-01T00:00:00Z') })).rejects.toThrow(
      'pass startTime or since (deprecated), not both',
    );
  });
});
