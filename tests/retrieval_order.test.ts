// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// listTraces() and listSessions() pick the head of their order whatever the size of the window,
// and a span budget never drops a trace silently (DSL, against the in-memory _search).

import { describe, expect, it, vi } from 'vitest';
import { OpenSearchTraceRetriever, sortValueTime, WALK_LIMITS } from '../src/retrieval.js';
import { fakeSearch } from './helpers/fake_opensearch.js';

type Doc = Record<string, unknown>;
const BASE = Date.parse('2026-01-01T00:00:00Z');
const iso = (ms: number) => new Date(BASE + ms).toISOString();
const span = (traceId: string, spanId: string, ms: number, attrs: Doc = {}): Doc => ({
  traceId,
  spanId,
  parentSpanId: spanId.endsWith('-0') ? '' : `${traceId}-0`,
  name: `invoke_agent ${spanId}`,
  startTime: iso(ms),
  endTime: iso(ms + 1),
  durationInNanos: 1_000_000,
  serviceName: 'svc',
  status: { code: 0 },
  resource: { attributes: { 'service.name': 'svc' } },
  attributes: { 'gen_ai.operation.name': 'invoke_agent', ...attrs },
});
const dsl = (docs: Doc[]) => new OpenSearchTraceRetriever({ client: { search: fakeSearch(docs) }, queryLanguage: 'dsl' });
const ALL = { fromTime: new Date(BASE - 1000) };

describe('listTraces() order', () => {
  // More traces than one aggregation returns (10000): the newest must still come first.
  const MANY = Array.from({ length: 10_005 }, (_, i) => span(`t${String(i).padStart(5, '0')}`, `t${i}-0`, i * 10));

  it('UT-RET-094 lists the newest traces first when the window holds more traces than one aggregation returns', async () => {
    const traces = await dsl(MANY).listTraces({ ...ALL, maxTraces: 3 });
    expect(traces.map((t) => t.traceId)).toEqual(['t10004', 't10003', 't10002']);
    const unbounded = await dsl(MANY).listTraces({ fromTime: undefined, toTime: new Date(BASE + 10 * 10_005), maxTraces: 2 });
    expect(unbounded.map((t) => t.traceId)).toEqual(['t10004', 't10003']);
  }, 60_000);

  it('UT-RET-094 in every sort: the oldest first ascending, by end as well', async () => {
    const r = dsl(MANY);
    expect((await r.listTraces({ ...ALL, maxTraces: 2, sort: { field: 'startTime', order: 'asc' } })).map((t) => t.traceId)).toEqual(['t00000', 't00001']);
    expect((await r.listTraces({ ...ALL, maxTraces: 2, sort: { field: 'endTime', order: 'desc' } })).map((t) => t.traceId)).toEqual(['t10004', 't10003']);
    expect((await r.listTraces({ ...ALL, maxTraces: 2, timeField: 'endTime', sort: { field: 'startTime', order: 'desc' } })).map((t) => t.traceId)).toEqual(['t10004', 't10003']);
  }, 60_000);

  it('UT-RET-094 a trace whose late span is newest is ordered by its start, not by that span', async () => {
    // t-long starts first but has the newest span; t-short starts later.
    const docs = [span('t-long', 't-long-0', 0), span('t-long', 't-long-1', 500), span('t-short', 't-short-0', 100)];
    const r = new OpenSearchTraceRetriever({ client: { search: fakeSearch(docs) }, queryLanguage: 'dsl', pageSize: 1 });
    expect((await r.listTraces({ ...ALL, maxTraces: 1 })).map((t) => t.traceId)).toEqual(['t-short']);
    expect((await r.listTraces({ ...ALL, maxTraces: 2 })).map((t) => t.traceId)).toEqual(['t-short', 't-long']);
  });
});

describe('listTraces() time formats', () => {
  it('UT-RET-099 the walk cursor comes from the sort value, whatever format _source has (epoch milliseconds, an offset)', async () => {
    // t-long starts first but has the newest span; t-short starts later: t-short is the newest trace.
    const asMillis = (d: Doc) => ({ ...d, startTime: Date.parse(String(d['startTime'])), endTime: Date.parse(String(d['endTime'])) });
    const asOffset = (d: Doc) => ({ ...d, startTime: String(d['startTime']).replace('Z', '+00:00'), endTime: String(d['endTime']).replace('Z', '+00:00') });
    const docs = [span('t-long', 't-long-0', 0), span('t-long', 't-long-1', 500), span('t-short', 't-short-0', 100)];
    for (const shape of [asMillis, asOffset]) {
      const r = new OpenSearchTraceRetriever({ client: { search: fakeSearch(docs.map(shape)) }, queryLanguage: 'dsl', pageSize: 1 });
      expect((await r.listTraces({ ...ALL, maxTraces: 1 })).map((t) => t.traceId)).toEqual(['t-short']);
    }
  });
});

describe('listTraces() span budget', () => {
  const docs = ['a', 'b', 'c'].flatMap((t, i) => [0, 1, 2].map((n) => span(t, `${t}-${n}`, i * 100 + n)));

  it('UT-RET-095 maxSpans reads the traces in result order: the newest whole, a cut one marked truncated, none dropped silently', async () => {
    const traces = await dsl(docs).listTraces({ ...ALL, maxSpans: 5 });
    expect(traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([
      ['c', 3, undefined],
      ['b', 2, true],
    ]);
    // The budget spent exactly: the next trace is returned empty and marked.
    const exact = await dsl(docs).listTraces({ ...ALL, maxSpans: 3 });
    expect(exact.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([
      ['c', 3, undefined],
      ['b', 0, true],
    ]);
    const all = await dsl(docs).listTraces({ ...ALL });
    expect(all.every((t) => t.truncated === undefined)).toBe(true);
    const one = await dsl(docs).getTrace('a', { maxSpans: 2 });
    expect([one?.spans.length, one?.truncated]).toEqual([2, true]);
  });
});

describe('listSessions() discovery', () => {
  it('UT-RET-096 finds the newest sessions when every span carries the session id and the window holds more spans than one read', async () => {
    // An old session with 10000 spans, then a newer one.
    const old = Array.from({ length: 10_000 }, (_, i) => span(`old${Math.floor(i / 100)}`, `old${Math.floor(i / 100)}-${i % 100}`, i, { 'gen_ai.conversation.id': 's-old' }));
    const fresh = [span('new', 'new-0', 20_000, { 'gen_ai.conversation.id': 's-new' }), span('new', 'new-1', 20_001, { 'gen_ai.conversation.id': 's-new' })];
    const sessions = await dsl([...old, ...fresh]).listSessions({ ...ALL, maxSessions: 1 });
    expect(sessions.map((s) => [s.sessionId, s.traces.map((t) => t.traceId)])).toEqual([['s-new', ['new']]]);
  }, 60_000);
});

describe('listTraces() whole-trace reads', () => {
  it('UT-RET-101 reads the selected traces in a few batched requests, not one request per trace', async () => {
    const docs = Array.from({ length: 30 }, (_, i) => [span(`t${String(i).padStart(2, '0')}`, `t${i}-0`, i * 10), span(`t${String(i).padStart(2, '0')}`, `t${i}-1`, i * 10 + 1)]).flat();
    const search = fakeSearch(docs);
    const r = new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl' });
    const before = search.calls.length;
    const traces = await (r as unknown as { _wholeTraces: (ids: string[], max: number) => Promise<Array<{ traceId: string; spans: unknown[] }>> })._wholeTraces.call(
      r,
      docs.filter((d) => String(d['spanId']).endsWith('-0')).map((d) => String(d['traceId'])).reverse(),
      45,
    );
    expect(traces.map((t) => t.spans.length)).toEqual([...Array(22).fill(2), 1]);
    expect(traces[0].traceId).toBe('t29');
    // One count, one read of the 22 traces that fit (one span more than counted, so a last page
    // confirms there is none), one read of the cut one.
    expect(search.calls.length - before).toBe(4);
  });
});

describe('listSessions() session of a trace (the aggregation)', () => {
  it('UT-RET-107 DSL reads one session bucket per trace, ordered by the earliest span (ties by value); a session with no span time sorts last', async () => {
    const { startTime: _drop, ...noTime } = span('t', 't-0', 0, { 'gen_ai.conversation.id': 'a-no-time' });
    const docs = [noTime, span('t', 't-1', 10, { 'gen_ai.conversation.id': 'z-timed' })];
    const search = fakeSearch(docs);
    const sessions = await new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl' }).listSessions({ ...ALL });
    expect(sessions.map((x) => x.sessionId)).toEqual(['z-timed']);
    const sessionAgg = search.calls
      .map((c) => ((c['body'] as Doc)['aggs'] as { by_trace?: { aggs?: { session?: { terms: Doc } } } } | undefined)?.by_trace?.aggs?.session)
      .find((x) => x !== undefined)!;
    expect(sessionAgg.terms).toMatchObject({ size: 1, order: [{ first: 'asc' }, { _key: 'asc' }] });
    // A trace whose only session has no span time still has that session.
    const { startTime: _none, ...only } = span('u', 'u-0', 0, { 'gen_ai.conversation.id': 'only-untimed' });
    const r = new OpenSearchTraceRetriever({ client: { search: fakeSearch([only]) }, queryLanguage: 'dsl' });
    const found = await (r as unknown as { _sessionIdsOf: (ids: string[]) => Promise<Map<string, string>> })._sessionIdsOf.call(r, ['u']);
    expect([...found]).toEqual([['u', 'only-untimed']]);
  });
});

describe('listSessions() session of a trace', () => {
  it('UT-RET-100 a trace with several session values belongs to the session of its earliest span that carries one (DSL)', async () => {
    const docs = [
      span('t', 't-0', 0, { 'gen_ai.conversation.id': 'z-first' }),
      span('t', 't-1', 10, { 'gen_ai.conversation.id': 'a-later' }),
      span('t', 't-2', 20, { 'gen_ai.conversation.id': 'a-later' }),
    ];
    const sessions = await dsl(docs).listSessions({ ...ALL, maxSessions: 1 });
    expect(sessions.map((s) => s.sessionId)).toEqual(['z-first']);
  });
});

describe('the list read walk', () => {
  // 2000 spans of other agents, then two traces of the agent and the session asked for.
  const noise = Array.from({ length: 2000 }, (_, i) => span(`n${String(i).padStart(4, '0')}`, `n${i}-0`, i, { 'gen_ai.agent.name': 'other' }));
  const wanted = [
    span('w1', 'w1-0', 500, { 'gen_ai.agent.name': 'wanted', 'gen_ai.conversation.id': 's-w' }),
    span('w2', 'w2-0', 900, { 'gen_ai.agent.name': 'wanted', 'gen_ai.conversation.id': 's-w' }),
  ];
  const walks = (calls: Doc[]) => calls.filter((c) => Array.isArray((c['body'] as Doc)['sort']) && Number((c['body'] as Doc)['size']) > 0 && !JSON.stringify(c).includes('"terms":{"traceId"')).length;

  it('UT-RET-102 the filters (and the session id) are pushed into the walk, so it does not page every span in the window', async () => {
    const search = fakeSearch([...noise, ...wanted]);
    const r = new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl', pageSize: 100 });
    expect((await r.listTraces({ ...ALL, agentName: 'wanted' })).map((t) => t.traceId)).toEqual(['w2', 'w1']);
    const forTraces = walks(search.calls);
    expect(forTraces).toBeLessThanOrEqual(2);
    expect((await r.listSessions({ ...ALL, sessionId: 's-w' })).map((s) => s.sessionId)).toEqual(['s-w']);
    expect(walks(search.calls) - forTraces).toBeLessThanOrEqual(2);
  });

  it('UT-RET-102 the walk stops at its cap and marks the last result truncated (traces and sessions)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const saved = { ...WALK_LIMITS };
    WALK_LIMITS.maxSpans = 300;
    try {
      // Oldest first is an order the filters cannot be pushed into: the walk reads every span.
      const r = new OpenSearchTraceRetriever({ client: { search: fakeSearch([...noise, ...wanted]) }, queryLanguage: 'dsl', pageSize: 100 });
      const traces = await r.listTraces({ ...ALL, agentName: 'wanted', sort: { field: 'startTime', order: 'asc' } });
      // The cap is reached before w1 and w2 (at 500 and 900): nothing found, so a warning instead.
      expect(traces).toEqual([]);
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
        '[opensearch-genai-observability-sdk-ts] listTraces(): stopped after 300 spans / 300 traces without finishing; narrow the time range or add filters.',
      ]);
      WALK_LIMITS.maxSpans = 600;
      const found = await r.listTraces({ ...ALL, agentName: 'wanted', sort: { field: 'startTime', order: 'asc' } });
      expect(found.map((t) => [t.traceId, t.truncated])).toEqual([['w1', true]]);
      WALK_LIMITS.maxSpans = 1;
      WALK_LIMITS.maxTraces = 1;
      const sessions = await new OpenSearchTraceRetriever({ client: { search: fakeSearch(wanted) }, queryLanguage: 'dsl', pageSize: 1 }).listSessions({ ...ALL });
      expect(sessions.map((s) => [s.sessionId, s.truncated])).toEqual([['s-w', true]]);
      // Nothing found at the cap: listSessions() warns too.
      warn.mockClear();
      WALK_LIMITS.maxSpans = 10;
      WALK_LIMITS.maxTraces = 10_000;
      const none = new OpenSearchTraceRetriever({ client: { search: fakeSearch(noise) }, queryLanguage: 'dsl', pageSize: 10 });
      expect(await none.listSessions({ ...ALL, sort: { field: 'startTime', order: 'asc' } })).toEqual([]);
      expect(String(warn.mock.calls[0][0])).toContain('listSessions(): stopped after 10 spans / 10 traces without finishing');
    } finally {
      Object.assign(WALK_LIMITS, saved);
      warn.mockRestore();
    }
  });

  it('UT-RET-105 reaching the cap on the last page is no cap: the walk finished, nothing is marked', async () => {
    const saved = { ...WALK_LIMITS };
    WALK_LIMITS.maxSpans = 2;
    try {
      const r = new OpenSearchTraceRetriever({ client: { search: fakeSearch(wanted) }, queryLanguage: 'dsl', pageSize: 1 });
      const traces = await r.listTraces({ ...ALL, sort: { field: 'startTime', order: 'asc' } });
      expect(traces.map((t) => [t.traceId, t.truncated])).toEqual([
        ['w1', undefined],
        ['w2', undefined],
      ]);
    } finally {
      Object.assign(WALK_LIMITS, saved);
    }
  });
});

describe('edge cases of the walk and the batched reads', () => {
  it('UT-RET-099 a sort value is epoch milliseconds (date) or nanoseconds (date_nanos), a number or digits', () => {
    expect(sortValueTime(1767225600123)).toBe('2026-01-01T00:00:00.123Z');
    expect(sortValueTime('1767225600123456789')).toBe('2026-01-01T00:00:00.123Z');
    expect(sortValueTime(Number('1767225600123456789'))).toBe('2026-01-01T00:00:00.123Z');
  });

  it('UT-RET-101 a trace counted but gone by the read is skipped, and an empty session value is no session', async () => {
    const docs = [span('a', 'a-0', 0, { 'gen_ai.conversation.id': '' }), span('b', 'b-0', 10, { 'gen_ai.conversation.id': 's-b' })];
    const inner = fakeSearch(docs);
    const search = async (params: Doc) => {
      const response = (await inner(params)) as { body: Doc };
      const aggs = response.body['aggregations'] as { by_trace: { buckets: Doc[] } } | undefined;
      const body = params['body'] as Doc;
      // The count says a ghost trace has a span; the read finds none.
      if (aggs && !(body['aggs'] as { by_trace: { aggs?: Doc } }).by_trace.aggs) aggs.by_trace.buckets.unshift({ key: 'ghost', doc_count: 1 });
      return response;
    };
    const r = new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl' });
    const traces = await (r as unknown as { _wholeTraces: (ids: string[], max: number) => Promise<Array<{ traceId: string }>> })._wholeTraces.call(r, ['ghost', 'a'], 10);
    expect(traces.map((t) => t.traceId)).toEqual(['a']);
    expect((await new OpenSearchTraceRetriever({ client: { search: fakeSearch(docs) }, queryLanguage: 'dsl' }).listSessions({ ...ALL })).map((s) => s.sessionId)).toEqual(['s-b']);
  });
});

describe('whole-trace reads and spans added since the count', () => {
  const docs = [0, 1, 2].map((n) => span('a', `a-${n}`, n)).concat([0, 1, 2].map((n) => span('b', `b-${n}`, 10 + n)));
  /** A search whose span counts are short for `stale` traces (spans added after counting). */
  const counting = (stale: Record<string, number>) => {
    const inner = fakeSearch(docs);
    return async (params: Doc) => {
      const response = (await inner(params)) as { body: Doc };
      const aggs = response.body['aggregations'] as { by_trace: { buckets: Doc[] } } | undefined;
      const body = params['body'] as Doc;
      if (aggs && !(body['aggs'] as { by_trace: { aggs?: Doc } }).by_trace.aggs) {
        for (const b of aggs.by_trace.buckets) if (stale[String(b['key'])] !== undefined) b['doc_count'] = stale[String(b['key'])];
      }
      return response;
    };
  };
  const whole = (r: OpenSearchTraceRetriever, ids: string[]) =>
    (r as unknown as { _wholeTraces: (ids: string[], max: number) => Promise<Array<{ traceId: string; spans: unknown[]; truncated?: true }>> })._wholeTraces.call(r, ids, 100);

  it('UT-RET-103 a trace that gained spans since the count is marked truncated and the read stops there', async () => {
    const r = new OpenSearchTraceRetriever({ client: { search: counting({ a: 2 }) }, queryLanguage: 'dsl' });
    expect((await whole(r, ['a', 'b'])).map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([['a', 3, true]]);
    const late = new OpenSearchTraceRetriever({ client: { search: counting({ b: 2 }) }, queryLanguage: 'dsl' });
    expect((await whole(late, ['a', 'b'])).map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([
      ['a', 3, undefined],
      ['b', 2, true],
    ]);
    // Newest first: b (later spans) comes first, and a gained so many spans that the read holds
    // none of b's: b is returned with no spans, marked truncated, and the read stops.
    const crowded = new OpenSearchTraceRetriever({ client: { search: counting({ a: 1, b: 2 }) }, queryLanguage: 'dsl' });
    expect((await whole(crowded, ['b', 'a'])).map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([['b', 0, true]]);
  });
});

describe('a window in the past on a busy index', () => {
  it('UT-RET-104 the pushed-down walk is bounded on both sides of a start range: newer matching spans are not paged', async () => {
    // 3000 newer traces of the agent after the window, and two in it.
    const newer = Array.from({ length: 3000 }, (_, i) => span(`z${String(i).padStart(4, '0')}`, `z${i}-0`, 100_000 + i, { 'gen_ai.agent.name': 'wanted' }));
    const inWindow = [span('w1', 'w1-0', 100, { 'gen_ai.agent.name': 'wanted' }), span('w2', 'w2-0', 200, { 'gen_ai.agent.name': 'wanted' })];
    const search = fakeSearch([...newer, ...inWindow]);
    const r = new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl', pageSize: 100 });
    const traces = await r.listTraces({ fromTime: new Date(BASE), toTime: new Date(BASE + 1000), agentName: 'wanted' });
    expect(traces.map((t) => t.traceId)).toEqual(['w2', 'w1']);
    const walks = search.calls.filter((c) => Array.isArray((c['body'] as Doc)['sort']) && !JSON.stringify(c).includes('"terms":{"traceId"'));
    expect(walks.length).toBeLessThanOrEqual(2);
  });
});
