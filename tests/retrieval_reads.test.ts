// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// getTrace, getSession, listSpans, listTraces, listSessions, the shared filters, time ranges and
// the deprecated getTraces() / since, over DSL against the in-memory _search.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_WINDOW_MS, OpenSearchTraceRetriever, resetRetrieverWarnings } from '../src/retrieval.js';
import { fakeSearch } from './helpers/fake_opensearch.js';

type Doc = Record<string, unknown>;
interface SpanSpec {
  traceId: string;
  spanId: string;
  start: string;
  end?: string;
  parent?: string;
  name?: string;
  op?: string;
  agent?: string;
  version?: string;
  model?: string;
  service?: string;
  env?: string;
  user?: string;
  conversation?: string;
  legacy?: boolean;
  testRun?: string;
  error?: boolean;
  durationMs?: number;
  extra?: Doc;
}
const span = (o: SpanSpec): Doc => ({
  traceId: o.traceId,
  spanId: o.spanId,
  parentSpanId: o.parent ?? '',
  name: o.name ?? `${o.op ?? 'invoke_agent'} ${o.spanId}`,
  startTime: o.start,
  endTime: o.end ?? o.start,
  durationInNanos: Math.round((o.durationMs ?? 1) * 1_000_000),
  serviceName: o.service ?? 'svc',
  status: { code: o.error ? 2 : 0 },
  resource: { attributes: { 'service.name': o.service ?? 'svc', ...(o.env ? { 'deployment.environment.name': o.env } : {}) } },
  attributes: {
    'gen_ai.operation.name': o.op ?? 'invoke_agent',
    ...(o.agent ? { 'gen_ai.agent.name': o.agent } : {}),
    ...(o.version ? { 'gen_ai.agent.version': o.version } : {}),
    ...(o.model ? { 'gen_ai.request.model': o.model } : {}),
    ...(o.user ? { 'user.id': o.user } : {}),
    ...(o.conversation ? { [o.legacy ? 'conversation_id' : 'gen_ai.conversation.id']: o.conversation } : {}),
    ...(o.testRun ? { 'test.suite.run.id': o.testRun } : {}),
    ...(o.extra ?? {}),
  },
});

// Trace a starts at .123999999 and ends at :00.5; b starts at :01, ends at :03; c is an offline run.
const DOCS = [
  span({ traceId: 'a', spanId: 'a1', start: '2026-01-01T00:00:00.123999999Z', end: '2026-01-01T00:00:00.5Z', conversation: 's1', durationMs: 376 }),
  span({ traceId: 'a', spanId: 'a2', parent: 'a1', op: 'chat', model: 'gpt', start: '2026-01-01T00:00:00.124000000Z', end: '2026-01-01T00:00:00.2Z', durationMs: 76, error: true }),
  span({ traceId: 'a', spanId: 'a3', parent: 'a1', op: 'execute_tool', start: '2026-01-01T00:00:00.124000001Z', agent: 'A', version: 'v1', user: 'u1', env: 'prod', extra: { 'gen_ai.tool.name': 'lookup', retries: 2, cached: true } }),
  span({ traceId: 'b', spanId: 'b1', start: '2026-01-01T00:00:01Z', end: '2026-01-01T00:00:03Z', conversation: 's1', legacy: true, agent: 'B', service: 'other', durationMs: 2000 }),
  span({ traceId: 'c', spanId: 'c1', start: '2026-01-01T00:00:02Z', end: '2026-01-01T00:00:02.5Z', testRun: 'run-1', agent: 'A', conversation: 's2' }),
];
const dsl = (docs = DOCS) => new OpenSearchTraceRetriever({ client: { search: fakeSearch(docs) }, queryLanguage: 'dsl' });
const at = (iso: string) => new Date(iso);
const ALL = { fromTime: at('2025-12-31T00:00:00Z') };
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
  it('UT-RET-073 returns the whole trace, earliest first, or undefined', async () => {
    const trace = await dsl().getTrace('a');
    expect(trace?.spans.map((s) => s.spanId)).toEqual(['a1', 'a2', 'a3']);
    expect(await dsl().getTrace('nope')).toBeUndefined();
    expect((await dsl().getTrace('a', { maxSpans: 2 }))?.spans).toHaveLength(2);
    await expect(dsl().getTrace('')).rejects.toThrow('traceId must be a non-empty string');
  });

  it('UT-RET-082 with a time range, a trace matches by its start (or end) and is returned whole', async () => {
    const r = dsl();
    // Trace a starts at .123999999: in [.123, .124), not in [.124, ...).
    expect((await r.getTrace('a', { fromTime: at('2026-01-01T00:00:00.123Z'), toTime: at('2026-01-01T00:00:00.124Z') }))?.spans).toHaveLength(3);
    expect(await r.getTrace('a', { fromTime: at('2026-01-01T00:00:00.124Z') })).toBeUndefined();
    // By its end (latest span end, :00.5): in [.5, ...), not before.
    expect((await r.getTrace('a', { timeField: 'endTime', fromTime: at('2026-01-01T00:00:00.5Z') }))?.spans).toHaveLength(3);
    expect(await r.getTrace('a', { timeField: 'endTime', toTime: at('2026-01-01T00:00:00.5Z') })).toBeUndefined();
    expect(await r.getTrace('a', { timeField: 'endTime', fromTime: at('2026-01-01T00:00:00.6Z') })).toBeUndefined();
  });
});

describe('getSession', () => {
  it('UT-RET-074 returns the whole traces of a session, by the current and the older attribute, or undefined', async () => {
    const session = await dsl().getSession('s1');
    expect(session?.traces.map((t) => [t.traceId, t.spans.length])).toEqual([
      ['a', 3],
      ['b', 1],
    ]);
    expect(await dsl().getSession('a')).toBeUndefined();
    const one = await dsl().getSession('s1', { maxTraces: 1, maxSpans: 2 });
    expect(one?.traces.map((t) => t.traceId)).toEqual(['a']);
    expect(one?.truncated).toBe(true);
    // With a range: only the traces that start in it, whole.
    const late = await dsl().getSession('s1', { fromTime: at('2026-01-01T00:00:00.5Z') });
    expect(late?.traces.map((t) => [t.traceId, t.spans.length])).toEqual([['b', 1]]);
    const capped = await dsl().getSession('s1', { fromTime: at('2025-01-01T00:00:00Z'), maxTraces: 1 });
    expect(capped?.truncated).toBe(true);
    await expect(dsl().getSession('')).rejects.toThrow('sessionId must be a non-empty string');
  });
});

describe('listSpans', () => {
  const ids = async (o: Parameters<OpenSearchTraceRetriever['listSpans']>[0]) => (await dsl().listSpans({ ...ALL, ...o })).map((s) => s.spanId);

  it('UT-RET-075 returns the matching spans earliest first, up to the limit', async () => {
    expect(await ids({})).toEqual(['a1', 'a2', 'a3', 'b1', 'c1']);
    expect(await ids({ maxResults: 2 })).toEqual(['a1', 'a2']);
    await expect(dsl().listSpans({ maxResults: 0 })).rejects.toThrow(/maxResults must be a positive integer/);
  });

  it('UT-RET-083 filters: trace, span, parent, root, name, operation; no session filter on span reads', async () => {
    expect(await ids({ traceIds: 'a' })).toEqual(['a1', 'a2', 'a3']);
    expect(await ids({ traceIds: ['b', 'c', ' '] })).toEqual(['b1', 'c1']);
    expect(await ids({ spanIds: ['a2', 'b1'] })).toEqual(['a2', 'b1']);
    // A session id is a trace filter, not a span filter.
    await expect(dsl().listSpans({ sessionId: 's1' } as never)).rejects.toThrow('sessionId is not a span filter');
    await expect(dsl().listRootSpans({ sessionId: 's1' } as never)).rejects.toThrow('sessionId is not a span filter');
    expect(await ids({ parentSpanId: 'a1' })).toEqual(['a2', 'a3']);
    expect(await ids({ isRoot: true })).toEqual(['a1', 'b1', 'c1']);
    expect(await ids({ isRoot: false })).toEqual(['a2', 'a3']);
    expect(await ids({ name: 'chat a2' })).toEqual(['a2']);
    expect(await ids({ operationName: ['chat', 'execute_tool'] })).toEqual(['a2', 'a3']);
  });

  it('UT-RET-084 filters: error status, duration, service, agent, version, model, environment, user', async () => {
    expect(await ids({ hasError: true })).toEqual(['a2']);
    expect(await ids({ hasError: false })).toEqual(['a1', 'a3', 'b1', 'c1']);
    expect(await ids({ minDurationMs: 76 })).toEqual(['a1', 'a2', 'b1']);
    expect(await ids({ minDurationMs: 77, maxDurationMs: 376 })).toEqual(['a1']);
    expect(await ids({ services: 'other' })).toEqual(['b1']);
    expect(await ids({ agentName: 'A' })).toEqual(['a3', 'c1']);
    expect(await ids({ agentVersion: 'v1' })).toEqual(['a3']);
    expect(await ids({ model: 'gpt' })).toEqual(['a2']);
    expect(await ids({ environment: 'prod' })).toEqual(['a3']);
    expect(await ids({ userId: ['u1'] })).toEqual(['a3']);
  });

  it('UT-RET-085 attribute equality on strings, numbers and booleans, and the test run exclusion', async () => {
    expect(await ids({ attributes: { 'gen_ai.tool.name': 'lookup', retries: 2, cached: true } })).toEqual(['a3']);
    expect(await ids({ attributes: { retries: 3 } })).toEqual([]);
    expect(await ids({ excludeTestRuns: true })).toEqual(['a1', 'a2', 'a3', 'b1']);
  });

  it('UT-RET-086 sorts by start or end time, ascending or descending, ties by trace and span id', async () => {
    expect(await ids({ sort: { field: 'startTime', order: 'desc' } })).toEqual(['c1', 'b1', 'a3', 'a2', 'a1']);
    expect(await ids({ sort: { field: 'endTime', order: 'asc' } })).toEqual(['a3', 'a2', 'a1', 'c1', 'b1']);
  });

  it('UT-RET-087 filters are checked: strings, booleans, durations, attributes, sort, pplFilter in DSL', async () => {
    const r = dsl();
    await expect(r.listSpans({ name: 5 as never })).rejects.toThrow('name must be a string or a list of strings');
    await expect(r.listSpans({ isRoot: 'yes' as never })).rejects.toThrow('isRoot must be a boolean');
    await expect(r.listSpans({ minDurationMs: -1 })).rejects.toThrow('minDurationMs must be a number of milliseconds');
    await expect(r.listSpans({ minDurationMs: 5, maxDurationMs: 1 })).rejects.toThrow('minDurationMs must not be greater than maxDurationMs');
    await expect(r.listSpans({ attributes: [] as never })).rejects.toThrow('attributes must be an object');
    await expect(r.listSpans({ attributes: { a: null } as never })).rejects.toThrow('the value of "a" must be a string, number or boolean');
    await expect(r.listSpans({ sort: { field: 'duration', order: 'asc' } as never })).rejects.toThrow(/sort must be/);
    await expect(r.listSpans({ pplFilter: 'a = 1' })).rejects.toThrow("pplFilter needs queryLanguage: 'ppl'");
    // Blank values are no filter.
    expect((await r.listSpans({ ...ALL, traceIds: [' '], agentName: '' })).length).toBe(5);
  });
});

describe('listTraces', () => {
  it('UT-RET-088 returns whole traces with a matching span, newest first, offline runs left out', async () => {
    const r = dsl();
    const traces = await r.listTraces(ALL);
    expect(traces.map((t) => [t.traceId, t.spans.length])).toEqual([
      ['b', 1],
      ['a', 3],
    ]);
    // A trace matches when any span matches; every span is returned.
    expect((await r.listTraces({ ...ALL, model: 'gpt' })).map((t) => [t.traceId, t.spans.length])).toEqual([['a', 3]]);
    expect((await r.listTraces({ ...ALL, excludeTestRuns: false })).map((t) => t.traceId)).toEqual(['c', 'b', 'a']);
    expect((await r.listTraces({ ...ALL, maxTraces: 1 })).map((t) => t.traceId)).toEqual(['b']);
    // A trace matches when one of its spans matches every filter.
    expect((await r.listTraces({ ...ALL, sessionId: 's1' })).map((t) => t.traceId)).toEqual(['b', 'a']);
    expect((await r.listTraces({ ...ALL, sessionId: 's1', model: 'gpt' })).map((t) => t.traceId)).toEqual([]);
    expect((await r.listTraces({ ...ALL, sessionId: ['s1', 's2'], excludeTestRuns: false })).map((t) => t.traceId)).toEqual(['c', 'b', 'a']);
    expect((await r.listTraces({ ...ALL, sort: { field: 'startTime', order: 'asc' } })).map((t) => t.traceId)).toEqual(['a', 'b']);
    expect((await r.listTraces({ ...ALL, excludeTestRuns: false, sort: { field: 'endTime', order: 'desc' } })).map((t) => t.traceId)).toEqual(['b', 'c', 'a']);
    expect((await r.listTraces({ ...ALL, maxSpans: 2 })).flatMap((t) => t.spans)).toHaveLength(2);
  });

  it('UT-RET-089 a trace crossing the bound is returned whole when its start (or end) is in the range', async () => {
    const r = dsl();
    // Trace a starts before .124 and has spans after it: in [.123, .124), with all 3 spans.
    const crossing = await r.listTraces({ fromTime: at('2026-01-01T00:00:00.123Z'), toTime: at('2026-01-01T00:00:00.124Z') });
    expect(crossing.map((t) => [t.traceId, t.spans.length])).toEqual([['a', 3]]);
    expect(await r.listTraces({ fromTime: at('2026-01-01T00:00:00.124Z'), toTime: at('2026-01-01T00:00:00.9Z') })).toEqual([]);
    const ending = await r.listTraces({ timeField: 'endTime', fromTime: at('2026-01-01T00:00:00.4Z'), toTime: at('2026-01-01T00:00:01Z') });
    expect(ending.map((t) => [t.traceId, t.spans.length])).toEqual([['a', 3]]);
    // Unbounded (only reachable with no default window): every matching trace.
    const all = (r as unknown as { _listTraceIds: (q: object, n: number, s: object) => Promise<{ ids: string[] }> })._listTraceIds.bind(r);
    expect((await all({ range: { field: 'startTime' }, excludeTestRuns: false }, 10, { field: 'startTime', order: 'desc' })).ids).toEqual(['c', 'b', 'a']);
  });
});

describe('listSessions', () => {
  it('UT-RET-090 returns the sessions of the listed traces, newest first, each with its whole traces', async () => {
    const r = dsl();
    const sessions = await r.listSessions(ALL);
    expect(sessions.map((s) => [s.sessionId, s.traces.map((t) => t.traceId)])).toEqual([['s1', ['a', 'b']]]);
    const withRuns = await r.listSessions({ ...ALL, excludeTestRuns: false });
    expect(withRuns.map((s) => s.sessionId)).toEqual(['s2', 's1']);
    expect((await r.listSessions({ ...ALL, sessionId: 's2', excludeTestRuns: false })).map((s) => s.sessionId)).toEqual(['s2']);
    expect((await r.listSessions({ ...ALL, excludeTestRuns: false, maxSessions: 1 })).map((s) => s.sessionId)).toEqual(['s2']);
    const small = await r.listSessions({ ...ALL, maxTraces: 1, maxSpans: 2 });
    expect(small[0].traces.map((t) => t.traceId)).toEqual(['a']);
    expect(small[0].truncated).toBe(true);
    // The span budget is shared: nothing is left for a second session.
    expect(await r.listSessions({ ...ALL, excludeTestRuns: false, maxSpans: 1 })).toHaveLength(1);
    expect(await r.listSessions({ fromTime: at('2026-01-01T00:10:00Z') })).toEqual([]);
  });
});

describe('time ranges', () => {
  it('UT-RET-076 span reads bound each span by its own time field, inclusive start and exclusive end, at nanosecond edges', async () => {
    const r = dsl();
    const edge = at('2026-01-01T00:00:00.124Z');
    expect((await r.listSpans({ fromTime: at('2025-12-31T00:00:00Z'), toTime: edge })).map((s) => s.spanId)).toEqual(['a1']);
    expect((await r.listSpans({ fromTime: edge, toTime: at('2026-01-01T00:00:01Z') })).map((s) => s.spanId)).toEqual(['a2', 'a3']);
    expect((await r.listSpans({ timeField: 'endTime', fromTime: at('2026-01-01T00:00:00.2Z'), toTime: at('2026-01-01T00:00:00.5Z') })).map((s) => s.spanId)).toEqual(['a2']);
    const roots = await r.listRootSpans({ fromTime: at('2026-01-01T00:00:00.5Z'), toTime: at('2026-01-01T00:00:01.5Z') });
    expect(roots.map((s) => s.traceId)).toEqual(['b']);
    expect((await r.listRootSpans({ timeField: 'endTime', fromTime: at('2026-01-01T00:00:02.9Z') })).map((s) => s.traceId)).toEqual(['b']);
  });

  it('UT-RET-077 fromTime must be before toTime, both valid times, and timeField startTime or endTime', async () => {
    const r = dsl();
    const t = at('2026-01-01T00:00:00Z');
    await expect(r.listSpans({ fromTime: t, toTime: t })).rejects.toThrow(/fromTime must be before toTime/);
    await expect(r.getTrace('a', { fromTime: new Date('nope') })).rejects.toThrow(/fromTime must be a valid Date/);
    await expect(r.getSession('s1', { toTime: '2026' as never })).rejects.toThrow(/toTime must be a valid Date/);
    await expect(r.listTraces({ timeField: 'duration' as never })).rejects.toThrow("timeField must be 'startTime' or 'endTime'");
    await expect(r.findEvaluatedTraceIds(['a'], { fromTime: t, toTime: t })).rejects.toThrow(/fromTime must be before toTime/);
  });

  it('UT-RET-078 list reads default to the last 15 minutes; reads by id have no default', async () => {
    expect(DEFAULT_TIME_WINDOW_MS).toBe(15 * 60 * 1000);
    const r = dsl([span({ traceId: 'new', spanId: 'n', start: '2026-01-01T00:04:00Z' }), span({ traceId: 'old', spanId: 'o', start: '2025-12-31T23:49:59Z', conversation: 'old-s' })]);
    expect((await r.listRootSpans()).map((s) => s.traceId)).toEqual(['new']);
    expect((await r.listSpans()).map((s) => s.spanId)).toEqual(['n']);
    expect((await r.listTraces()).map((t) => t.traceId)).toEqual(['new']);
    expect(await r.listSessions()).toEqual([]);
    expect((await r.getTrace('old'))?.spans).toHaveLength(1);
    expect((await r.getSession('old-s'))?.traces).toHaveLength(1);
  });

  it('UT-RET-079 findEvaluatedTraceIds bounds the result time (@timestamp)', async () => {
    const event = (traceId: string, time: string): Doc => ({ traceId, eventName: 'gen_ai.evaluation.result', '@timestamp': time, attributes: {} });
    const r = dsl([event('t1', '2026-01-01T00:00:00Z'), event('t2', '2026-01-01T00:01:00Z')]);
    expect([...(await r.findEvaluatedTraceIds(['t1', 't2']))].sort()).toEqual(['t1', 't2']);
    expect([...(await r.findEvaluatedTraceIds(['t1', 't2'], { fromTime: at('2026-01-01T00:00:30Z') }))]).toEqual(['t2']);
    expect([...(await r.findEvaluatedTraceIds(['t1', 't2'], { toTime: at('2026-01-01T00:00:30Z') }))]).toEqual(['t1']);
  });
});

describe('deprecated forms', () => {
  it('UT-RET-080 getTraces() still works as before and warns once that it is deprecated', async () => {
    const r = dsl();
    expect((await r.getTraces('s1')).traces.map((t) => t.traceId)).toEqual(['a', 'b']);
    expect((await r.getTraces('c')).traces.map((t) => t.traceId)).toEqual(['c']);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('getTraces() is deprecated'))).toHaveLength(1);
  });

  it('UT-RET-081 since is a deprecated alias of fromTime, warned once, and not combinable with it', async () => {
    const r = dsl();
    expect(await r.listRootSpans({ since: at('2026-01-01T00:00:02.5Z') })).toEqual([]);
    expect((await r.listRootSpans({ since: at('2026-01-01T00:00:00.5Z'), excludeTestRuns: false })).map((s) => s.traceId)).toEqual(['c', 'b']);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('since }) is deprecated'))).toHaveLength(1);
    await expect(r.listRootSpans({ since: at('2026-01-01T00:00:00Z'), fromTime: at('2026-01-01T00:00:00Z') })).rejects.toThrow(
      'pass fromTime or since (deprecated), not both',
    );
    // since is the from bound: at or after toTime is rejected like fromTime.
    await expect(r.listRootSpans({ since: at('2026-01-01T00:00:05Z'), toTime: at('2026-01-01T00:00:05Z') })).rejects.toThrow(/fromTime must be before toTime/);
    await expect(r.listRootSpans({ since: at('2026-01-01T00:00:06Z'), toTime: at('2026-01-01T00:00:05Z') })).rejects.toThrow(/fromTime must be before toTime/);
  });
});

describe('edge cases of the list reads', () => {
  it('UT-RET-084 a maximum duration alone, and a trace that starts after toTime', async () => {
    const r = dsl();
    expect((await r.listSpans({ ...ALL, maxDurationMs: 1 })).map((s) => s.spanId)).toEqual(['a3', 'c1']);
    expect(await r.getTrace('b', { toTime: at('2026-01-01T00:00:00.5Z') })).toBeUndefined();
  });

  it('UT-RET-088 aggregation responses without buckets or bounds read as nothing', async () => {
    const inner = fakeSearch(DOCS);
    // A backend whose aggregations come back without buckets, then without bound values.
    let mode: 'none' | 'nobound' | 'nobounds' = 'none';
    const search = async (params: Doc) => {
      const response = (await inner(params)) as { body: Doc };
      const aggs = response.body['aggregations'] as { by_trace: { buckets: Doc[] } } | undefined;
      if (!aggs) return response;
      if (mode === 'none') return { body: {} };
      const isBounds = Boolean(((params['body'] as Doc)['aggs'] as { by_trace: { aggs?: Doc } }).by_trace.aggs?.['bound']);
      if (mode === 'nobounds') return isBounds ? { body: {} } : response;
      return { body: { aggregations: { by_trace: { buckets: aggs.by_trace.buckets.map((b) => ({ key: b['key'], doc_count: b['doc_count'] })) } } } };
    };
    const r = new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl' });
    expect(await r.listTraces(ALL)).toEqual([]);
    mode = 'nobound';
    // Every trace has the same (missing) bound: ties by trace id.
    expect((await r.listTraces({ ...ALL, excludeTestRuns: false })).map((t) => t.traceId)).toEqual(['c', 'b', 'a']);
    mode = 'nobounds';
    // No bounds at all: no trace has a place in the order, so none takes a slot.
    expect(await r.listTraces({ ...ALL, excludeTestRuns: false })).toEqual([]);
  });
});
