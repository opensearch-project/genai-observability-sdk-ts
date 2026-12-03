// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// pageTraces() / pageSessions(): cursor-paged list reads, the same in DSL (the in-memory _search)
// and PPL (the in-memory PPL engine), in every sort order.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CURSOR_MISMATCH_MESSAGE,
  OpenSearchTraceRetriever,
  TOO_MANY_TRACES_MESSAGE,
  TOO_MANY_SESSION_TRACES_MESSAGE,
  decodeCursor,
  encodeCursor,
  type ListSort,
} from '../src/retrieval.js';
import { fakeSearch } from './helpers/fake_opensearch.js';
import { fakePplClient } from './helpers/fake_ppl.js';

type Doc = Record<string, unknown>;
const BASE = Date.parse('2026-01-01T00:00:00Z');
/** An ISO time `ms` milliseconds (and `ns` nanoseconds) after BASE. */
const iso = (ms: number, ns = 0) => `${new Date(BASE + ms).toISOString().slice(0, 23)}${String(ns).padStart(6, '0')}Z`;
const span = (traceId: string, spanId: string, ms: number, attrs: Doc = {}, o: { ns?: number; endMs?: number; parent?: string } = {}): Doc => ({
  traceId,
  spanId,
  parentSpanId: o.parent ?? '',
  name: `invoke_agent ${spanId}`,
  startTime: iso(ms, o.ns),
  endTime: iso(o.endMs ?? ms + 1, o.ns),
  durationInNanos: 1_000_000,
  serviceName: 'svc',
  status: { code: 0 },
  resource: { attributes: { 'service.name': 'svc' } },
  attributes: { 'gen_ai.operation.name': 'invoke_agent', ...attrs },
});
const ALL = { fromTime: new Date(BASE - 60_000), toTime: new Date(BASE + 3_600_000) };
const SORTS: ListSort[] = [
  { field: 'startTime', order: 'desc' },
  { field: 'startTime', order: 'asc' },
  { field: 'endTime', order: 'desc' },
  { field: 'endTime', order: 'asc' },
];

const dsl = (docs: Doc[]) => new OpenSearchTraceRetriever({ client: { search: fakeSearch(docs) }, queryLanguage: 'dsl' });
const ppl = (docs: Doc[], sizeLimit?: number) => new OpenSearchTraceRetriever({ client: fakePplClient(docs, sizeLimit).client, queryLanguage: 'ppl' });

/** Every trace id of all pages, in order. */
async function allPages(r: OpenSearchTraceRetriever, options: Record<string, unknown>): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await r.pageTraces({ ...options, cursor });
    ids.push(...page.traces.map((t) => t.traceId));
    cursor = page.nextCursor;
  } while (cursor);
  return ids;
}

// 12 traces; t03 and t04 share a start millisecond (and nanosecond), t05 and t06 one millisecond.
const DOCS = Array.from({ length: 12 }, (_, i) => {
  const ms = i === 4 ? 30 : i === 6 ? 50 : i * 10;
  return span(`t${String(i).padStart(2, '0')}`, `t${i}-0`, ms, {}, { ns: i === 5 ? 123 : 0, endMs: 1000 - i * 10 });
});

describe('pageTraces()', () => {
  it.each(SORTS)('UT-RET-108 pages through more traces than a page, each once, in order, PPL as DSL (%o)', async (sort) => {
    const expected = await allPages(dsl(DOCS), { ...ALL, sort, pageSize: 100 });
    expect(new Set(expected).size).toBe(12);
    expect(await allPages(dsl(DOCS), { ...ALL, sort, pageSize: 5 })).toEqual(expected);
    expect(await allPages(ppl(DOCS), { ...ALL, sort, pageSize: 5 })).toEqual(expected);
    // PPL returns at most its size_limit rows per query: the page is still full.
    expect(await allPages(ppl(DOCS, 2), { ...ALL, sort, pageSize: 5 })).toEqual(expected);
  });

  it('UT-RET-108 the order: by the trace key (earliest start or latest end, to the millisecond), ties by trace id in the same direction', async () => {
    const ids = await allPages(dsl(DOCS), { ...ALL, pageSize: 3 });
    // t03 and t04 start at 30 ms; t05 (50.000123) and t06 (50) in one millisecond: by id, descending.
    expect(ids).toEqual(['t11', 't10', 't09', 't08', 't07', 't06', 't05', 't04', 't03', 't02', 't01', 't00']);
    expect(await allPages(ppl(DOCS), { ...ALL, pageSize: 3 })).toEqual(ids);
    const asc = await allPages(dsl(DOCS), { ...ALL, pageSize: 3, sort: { field: 'startTime', order: 'asc' } });
    expect(asc).toEqual([...ids].reverse());
  });

  it('UT-RET-108 many traces in one millisecond: the pages go on by trace id within it, PPL as DSL', async () => {
    const same = Array.from({ length: 7 }, (_, i) => span(`s${i}`, `s${i}-0`, 100, {}, { ns: i * 1000 }));
    for (const sort of SORTS) {
      const fromDsl = await allPages(dsl(same), { ...ALL, sort, pageSize: 2 });
      expect(fromDsl).toEqual(sort.order === 'desc' ? ['s6', 's5', 's4', 's3', 's2', 's1', 's0'] : ['s0', 's1', 's2', 's3', 's4', 's5', 's6']);
      expect(await allPages(ppl(same), { ...ALL, sort, pageSize: 2 })).toEqual(fromDsl);
    }
  });

  it('UT-RET-109 a cursor works only with its query; a malformed cursor is a clear error', async () => {
    const r = dsl(DOCS);
    const { nextCursor } = await r.pageTraces({ ...ALL, pageSize: 2 });
    expect(nextCursor).toBeDefined();
    await expect(r.pageTraces({ ...ALL, pageSize: 2, agentName: 'other', cursor: nextCursor })).rejects.toThrow(CURSOR_MISMATCH_MESSAGE);
    await expect(r.pageTraces({ ...ALL, pageSize: 2, sort: { field: 'endTime', order: 'desc' }, cursor: nextCursor })).rejects.toThrow(CURSOR_MISMATCH_MESSAGE);
    await expect(r.pageSessions({ ...ALL, cursor: nextCursor })).rejects.toThrow(CURSOR_MISMATCH_MESSAGE);
    await expect(ppl(DOCS).pageTraces({ ...ALL, pageSize: 2, cursor: nextCursor })).rejects.toThrow(CURSOR_MISMATCH_MESSAGE);
    for (const bad of ['', 'not-a-cursor', Buffer.from('{"v":2}').toString('base64url'), 5 as never]) {
      await expect(r.pageTraces({ ...ALL, cursor: bad })).rejects.toThrow('cursor is not a valid page cursor: pass the nextCursor of a previous page');
    }
    // The page size may change between pages.
    expect((await r.pageTraces({ ...ALL, pageSize: 3, cursor: nextCursor })).traces.map((t) => t.traceId)).toEqual(['t09', 't08', 't07']);
  });

  it('UT-RET-109 the cursor format', async () => {
    const { nextCursor } = await dsl(DOCS).pageTraces({ ...ALL, pageSize: 2 });
    const decoded = JSON.parse(Buffer.from(nextCursor!, 'base64url').toString('utf8'));
    expect(Object.keys(decoded)).toEqual(['v', 'kind', 'sort', 'time_field', 'window', 'key', 'q']);
    expect(decoded).toMatchObject({
      v: 1,
      kind: 'traces',
      sort: ['startTime', 'desc'],
      time_field: 'startTime',
      window: [ALL.fromTime.toISOString(), ALL.toTime.toISOString()],
      key: [new Date(BASE + 100).toISOString(), 't10'],
    });
    expect(decoded.q).toMatch(/^[0-9a-f]{16}$/);
    expect(decodeCursor(nextCursor)).toEqual(decoded);
    const again = encodeCursor({ kind: 'traces', sort: { field: 'startTime', order: 'desc' }, timeField: 'startTime', range: { field: 'startTime', ...ALL }, key: decoded.key, q: decoded.q });
    expect(again).toBe(nextCursor);
  });

  it('UT-RET-109 the default 15-minute window is resolved on the first page and frozen into the cursor', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(BASE + 10 * 60_000));
      const r = dsl(DOCS);
      const first = await r.pageTraces({ pageSize: 4 });
      expect(first.traces.map((t) => t.traceId)).toEqual(['t11', 't10', 't09', 't08']);
      // 20 minutes later the window would hold nothing: the cursor keeps the first one.
      vi.setSystemTime(new Date(BASE + 30 * 60_000));
      const second = await r.pageTraces({ pageSize: 4, cursor: first.nextCursor });
      expect(second.traces.map((t) => t.traceId)).toEqual(['t07', 't06', 't05', 't04']);
      expect(await r.pageTraces({ pageSize: 4 })).toEqual({ traces: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('UT-RET-110 with filters, traces are selected and ordered by their matching spans, and returned whole', async () => {
    // t-a's matching span is its late child; t-b's is its root.
    const docs = [
      span('t-a', 'a0', 0),
      span('t-a', 'a1', 300, { 'gen_ai.agent.name': 'wanted' }, { parent: 'a0' }),
      span('t-b', 'b0', 200, { 'gen_ai.agent.name': 'wanted' }),
      span('t-c', 'c0', 400),
    ];
    for (const r of [dsl(docs), ppl(docs)]) {
      const page = await r.pageTraces({ ...ALL, agentName: 'wanted' });
      expect(page.traces.map((t) => [t.traceId, t.spans.length])).toEqual([
        ['t-a', 2],
        ['t-b', 1],
      ]);
      expect(page.nextCursor).toBeUndefined();
    }
  });

  it('UT-RET-111 a trace over the remaining budget ends the page before it; the next page reads it with a fresh budget', async () => {
    const docs = ['a', 'b', 'c'].flatMap((t, i) => [0, 1, 2].map((n) => span(t, `${t}-${n}`, i * 100 + n, {}, { parent: n === 0 ? '' : `${t}-0` })));
    for (const r of [dsl(docs), ppl(docs)]) {
      const page = await r.pageTraces({ ...ALL, maxSpans: 5 });
      expect(page.traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([['c', 3, undefined]]);
      const next = await r.pageTraces({ ...ALL, maxSpans: 5, cursor: page.nextCursor });
      expect(next.traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([['b', 3, undefined]]);
      const last = await r.pageTraces({ ...ALL, maxSpans: 5, cursor: next.nextCursor });
      expect([last.traces.map((t) => t.traceId), last.nextCursor]).toEqual([['a'], undefined]);
      // Within the budget: no flag at all.
      expect((await r.pageTraces({ ...ALL })).traces.every((t) => t.truncated === undefined)).toBe(true);
    }
  });

  it('UT-RET-111 a first trace over the whole budget is returned truncated and the next page moves past it', async () => {
    const docs = [...[0, 1, 2, 3].map((n) => span('big', `big-${n}`, 100 + n, {}, { parent: n === 0 ? '' : 'big-0' })), span('small', 'small-0', 0)];
    for (const r of [dsl(docs), ppl(docs)]) {
      const page = await r.pageTraces({ ...ALL, maxSpans: 2 });
      expect(page.traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([['big', 2, true]]);
      const next = await r.pageTraces({ ...ALL, maxSpans: 2, cursor: page.nextCursor });
      expect(next.traces.map((t) => [t.traceId, t.truncated])).toEqual([['small', undefined]]);
      // getTrace() of a trace over its budget: cut, truncated.
      expect(await r.getTrace('big', { maxSpans: 3 })).toMatchObject({ traceId: 'big', truncated: true });
    }
  });

  it('UT-RET-112 listTraces() is the first page with maxTraces as its size; listSessions() the first page of sessions', async () => {
    for (const r of [dsl(DOCS), ppl(DOCS)]) {
      expect(await r.listTraces({ ...ALL, maxTraces: 4 })).toEqual((await r.pageTraces({ ...ALL, pageSize: 4 })).traces);
    }
    const docs = DOCS.map((d, i) => ({ ...d, attributes: { ...(d['attributes'] as Doc), 'gen_ai.conversation.id': `s${i % 3}` } }));
    const r = dsl(docs);
    expect(await r.listSessions({ ...ALL, maxSessions: 2 })).toEqual((await r.pageSessions({ ...ALL, pageSize: 2 })).sessions);
  });

  it('UT-RET-114 offline runs are left out at the trace level, and the page is still full', async () => {
    const docs = [
      ...DOCS.slice(0, 6),
      // The newest traces are offline runs: their root carries the test run id.
      span('run1', 'r1', 500, { 'test.suite.run.id': 'run' }),
      span('run1', 'r1c', 501, {}, { parent: 'r1' }),
      span('run2', 'r2', 510, { 'test.suite.run.id': 'run' }),
    ];
    for (const r of [dsl(docs), ppl(docs)]) {
      const page = await r.pageTraces({ ...ALL, pageSize: 3 });
      expect(page.traces.map((t) => t.traceId)).toEqual(['t05', 't04', 't03']);
      expect((await r.pageTraces({ ...ALL, pageSize: 3, excludeTestRuns: false })).traces.map((t) => t.traceId)).toEqual(['run2', 'run1', 't05']);
    }
  });

  it('UT-RET-115 DSL fails clearly when the window holds more matching traces than one aggregation reads', async () => {
    const many = Array.from({ length: 10_001 }, (_, i) => span(`m${i}`, `m${i}-0`, i));
    await expect(dsl(many).pageTraces({ ...ALL })).rejects.toThrow(TOO_MANY_TRACES_MESSAGE);
    // PPL pages any number of them.
    expect((await ppl(many).pageTraces({ ...ALL, pageSize: 2 })).traces.map((t) => t.traceId)).toEqual(['m10000', 'm9999']);
  }, 60_000);
});

describe('page read edge cases', () => {
  it('UT-RET-109 a window with one bound only keeps the other open in the cursor', async () => {
    const r = dsl(DOCS);
    const first = await r.pageTraces({ toTime: ALL.toTime, fromTime: undefined, pageSize: 2 } as never);
    // Only a to bound given: no default window, the from side stays open.
    expect(decodeCursor(first.nextCursor).window).toEqual([null, ALL.toTime.toISOString()]);
    const open = encodeCursor({ kind: 'traces', sort: { field: 'startTime', order: 'desc' }, timeField: 'startTime', range: { field: 'startTime', toTime: ALL.toTime }, key: [iso(100), 't10'], q: decodeCursor(first.nextCursor).q });
    expect(decodeCursor(open).window).toEqual([null, ALL.toTime.toISOString()]);
    expect((await r.pageTraces({ toTime: ALL.toTime, fromTime: undefined, pageSize: 2, cursor: open } as never)).traces.map((t) => t.traceId)).toEqual(['t09', 't08']);
    // A from bound only: the to side stays open.
    const fromOnly = await r.pageTraces({ fromTime: ALL.fromTime, pageSize: 2 });
    expect(decodeCursor(fromOnly.nextCursor).window).toEqual([ALL.fromTime.toISOString(), null]);
    expect((await r.pageTraces({ fromTime: ALL.fromTime, pageSize: 2, cursor: fromOnly.nextCursor })).traces.map((t) => t.traceId)).toEqual(['t09', 't08']);
  });

  it('UT-RET-108 a PPL candidate read with no condition has no where command', async () => {
    const r = ppl(DOCS);
    const candidates = (r as unknown as { _candidates: (q: object, sort: ListSort, limit: number) => Promise<Array<{ traceId: string }>> })._candidates.bind(r);
    expect((await candidates({ range: { field: 'startTime' } }, { field: 'startTime', order: 'desc' }, 2)).map((c) => c.traceId)).toEqual(['t11', 't10']);
  });

  it('UT-RET-088 PPL rows without a trace id count for no trace', async () => {
    const docs = [span('a', 'a-0', 0), { ...span('x', 'x-0', 1), traceId: null }];
    const r = ppl(docs);
    const where = (r as unknown as { _traceIdsWhere: (ids: string[] | undefined, q: object) => Promise<Set<string>> })._traceIdsWhere.bind(r);
    expect([...(await where(undefined, { range: { field: 'startTime' } }))]).toEqual(['a']);
  });
});

describe('page reads: review fixes', () => {
  it('UT-RET-116 a DSL read over an index pattern that matches nothing (no aggregation in the response) returns an empty page', async () => {
    const r = new OpenSearchTraceRetriever({ client: { search: async () => ({ body: { hits: { hits: [] } } }) }, queryLanguage: 'dsl', index: 'nothing-*' });
    expect(await r.pageTraces({ ...ALL })).toEqual({ traces: [] });
    expect(await r.pageSessions({ ...ALL })).toEqual({ sessions: [] });
  });

  it('UT-RET-117 a PPL session page over more matching traces than it places throws, as DSL does', async () => {
    const many = Array.from({ length: 10_001 }, (_, i) => span(`m${i}`, `m${i}-0`, i, { 'gen_ai.conversation.id': 's' }));
    const r = new OpenSearchTraceRetriever({ client: fakePplClient(many).client, queryLanguage: 'ppl', pageSize: 10_000 });
    await expect(r.pageSessions({ ...ALL })).rejects.toThrow(TOO_MANY_SESSION_TRACES_MESSAGE);
    expect(TOO_MANY_SESSION_TRACES_MESSAGE).toBe('the time range holds more than 10000 matching traces: narrow the time range or add filters');
  }, 60_000);

  it('UT-RET-109 the default window is [now - 15 minutes, now) of the first page, frozen into the cursor', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const now = new Date(BASE + 10 * 60_000);
      vi.setSystemTime(now);
      const { nextCursor } = await dsl(DOCS).pageTraces({ pageSize: 2 });
      expect(decodeCursor(nextCursor).window).toEqual([new Date(now.getTime() - 15 * 60_000).toISOString(), now.toISOString()]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('UT-RET-118 a trace without a value of the sort field (no key) is left out, in both languages', async () => {
    const { endTime: _drop, ...noEnd } = span('no-end', 'n0', 500);
    const docs = [...DOCS.slice(0, 3), noEnd];
    for (const r of [dsl(docs), ppl(docs)]) {
      expect(await allPages(r, { ...ALL, sort: { field: 'endTime', order: 'desc' }, pageSize: 2 })).toEqual(['t00', 't01', 't02']);
      expect(await allPages(r, { ...ALL, sort: { field: 'endTime', order: 'asc' }, pageSize: 2 })).toEqual(['t02', 't01', 't00']);
    }
  });

  it('UT-RET-109 invalid dates throw their own error, also with a cursor', async () => {
    const r = dsl(DOCS);
    const { nextCursor } = await r.pageTraces({ ...ALL, pageSize: 2 });
    await expect(r.pageTraces({ ...ALL, fromTime: new Date('nope'), cursor: nextCursor })).rejects.toThrow('fromTime must be a valid Date');
  });

  it('UT-RET-119 the query hash does not depend on the order of filter values or attribute names', async () => {
    const docs = DOCS.map((d) => ({ ...d, attributes: { ...(d['attributes'] as Doc), 'gen_ai.agent.name': 'a', x: 1, y: 2 } }));
    const r = dsl(docs);
    const first = await r.pageTraces({ ...ALL, pageSize: 2, agentName: ['a', 'b'], attributes: { x: 1, y: 2 } });
    const next = await r.pageTraces({ ...ALL, pageSize: 2, agentName: ['b', 'a'], attributes: { y: 2, x: 1 }, cursor: first.nextCursor });
    expect(next.traces.map((t) => t.traceId)).toEqual(['t09', 't08']);
  });

  it('UT-RET-113 a last session that spends the budget exactly leaves no cursor; with a session after it, the cursor is set', async () => {
    const one = [0, 1].map((n) => span('a1', `a1-${n}`, n, { 'gen_ai.conversation.id': 's-a' }, { parent: n === 0 ? '' : 'a1-0' }));
    const two = [...one, span('b1', 'b1-0', -100, { 'gen_ai.conversation.id': 's-b' })];
    for (const make of [dsl, (d: Doc[]) => ppl(d)]) {
      expect((await make(one).pageSessions({ ...ALL, maxSpans: 2 })).nextCursor).toBeUndefined();
      const page = await make(two).pageSessions({ ...ALL, maxSpans: 2 });
      expect([page.sessions.map((x) => x.sessionId), page.nextCursor !== undefined]).toEqual([['s-a'], true]);
    }
  });

  it('UT-RET-113 a session\'s traces are ordered by start time, earliest first, whatever the sort field', async () => {
    const docs = [
      span('long', 'long-0', 100, { 'gen_ai.conversation.id': 's' }, { endMs: 900 }),
      span('short', 'short-0', 200, { 'gen_ai.conversation.id': 's' }, { endMs: 300 }),
    ];
    for (const r of [dsl(docs), ppl(docs)]) {
      for (const sort of SORTS) {
        expect((await r.pageSessions({ ...ALL, sort })).sessions[0].traces.map((t) => t.traceId)).toEqual(['long', 'short']);
      }
    }
  });

  it('UT-RET-113 a session over the remaining budget ends the page before it; the next page reads it with a fresh budget', async () => {
    const docs = [
      ...[0, 1, 2].map((n) => span('a1', `a1-${n}`, 300 + n, { 'gen_ai.conversation.id': 's-a' }, { parent: n === 0 ? '' : 'a1-0' })),
      ...[0, 1, 2].map((n) => span('b1', `b1-${n}`, 100 + n, { 'gen_ai.conversation.id': 's-b' }, { parent: n === 0 ? '' : 'b1-0' })),
    ];
    for (const r of [dsl(docs), ppl(docs)]) {
      const page = await r.pageSessions({ ...ALL, maxSpans: 4 });
      expect(page.sessions.map((x) => [x.sessionId, x.truncated])).toEqual([['s-a', false]]);
      const next = await r.pageSessions({ ...ALL, maxSpans: 4, cursor: page.nextCursor });
      expect([next.sessions.map((x) => [x.sessionId, x.traces[0].spans.length, x.truncated]), next.nextCursor]).toEqual([[['s-b', 3, false]], undefined]);
    }
  });
});

describe('page reads: final review', () => {
  /** A search whose span counts lie for some traces (`stale`) the first `times` counts, and whose span reads leave out `gone` traces. */
  const lying = (docs: Doc[], o: { stale?: Record<string, number>; times?: number; gone?: string[]; goneFromCounts?: string[] }) => {
    const inner = fakeSearch(docs);
    let counted = 0;
    return async (params: Doc) => {
      const response = (await inner(params)) as { body: { aggregations?: { by_trace: { buckets: Doc[] } }; hits?: { hits: Doc[] } } };
      const body = params['body'] as Doc;
      const aggs = response.body.aggregations;
      const isCount = aggs && !(body['aggs'] as { by_trace: { aggs?: Doc } }).by_trace.aggs;
      if (isCount) {
        counted += 1;
        aggs!.by_trace.buckets = aggs!.by_trace.buckets.filter((b) => !(o.goneFromCounts ?? []).includes(String(b['key'])));
        if (counted <= (o.times ?? Infinity)) {
          for (const b of aggs!.by_trace.buckets) if (o.stale?.[String(b['key'])] !== undefined) b['doc_count'] = o.stale[String(b['key'])];
        }
      }
      if (response.body.hits) {
        response.body.hits.hits = response.body.hits.hits.filter((h) => !(o.gone ?? []).includes(String((h['_source'] as Doc)['traceId'])));
      }
      return response;
    };
  };
  const three = (t: string, ms: number, attrs: Doc = {}) => [0, 1, 2].map((n) => span(t, `${t}-${n}`, ms + n, attrs, { parent: n === 0 ? '' : `${t}-0` }));

  it('UT-RET-120 the read is sorted by trace id: a cut trace in the middle of the result order defers it and every trace after it; traces read whole before it are returned', async () => {
    // Result order (newest first): z, a, m. By trace id the read holds a, m, then z is cut.
    const docs = [...three('a', 200), ...three('m', 100), ...three('z', 300)];
    for (const r of [dsl(docs), ppl(docs)]) {
      const page = await r.pageTraces({ ...ALL, maxSpans: 7 });
      // z is first in the result order but cut: it is read alone, whole (3 spans fit the budget).
      expect(page.traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([['z', 3, undefined]]);
      const next = await r.pageTraces({ ...ALL, maxSpans: 7, cursor: page.nextCursor });
      expect([next.traces.map((t) => [t.traceId, t.spans.length]), next.nextCursor]).toEqual([[['a', 3], ['m', 3]], undefined]);
      // m (by id after the cut a) is deferred: a first trace whole, then the next page.
      const tight = await r.pageTraces({ ...ALL, maxSpans: 4, cursor: page.nextCursor });
      expect(tight.traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([['a', 3, undefined]]);
      // getTrace() is cut only when the trace itself is over its budget.
      expect(await r.getTrace('a', { maxSpans: 3 })).toEqual(expect.objectContaining({ traceId: 'a' }));
      expect((await r.getTrace('a', { maxSpans: 3 }))?.truncated).toBeUndefined();
      expect((await r.getTrace('a', { maxSpans: 2 }))?.truncated).toBe(true);
    }
  });

  it('UT-RET-121 traces and sessions gone since they were found are skipped', async () => {
    const docs = [...three('a1', 0, { 'gen_ai.conversation.id': 's-a' }), ...three('x1', 100, { 'gen_ai.conversation.id': 's-x' })];
    const r = new OpenSearchTraceRetriever({ client: { search: lying(docs, { gone: ['x1'] }) }, queryLanguage: 'dsl' });
    expect((await r.pageTraces({ ...ALL })).traces.map((t) => t.traceId)).toEqual(['a1']);
    const page = await r.pageSessions({ ...ALL });
    expect([page.sessions.map((x) => x.sessionId), page.nextCursor]).toEqual([['s-a'], undefined]);
    // A first trace over the budget that is gone by its own read is passed over.
    const big = [...[0, 1, 2, 3].map((n) => span('big', `big-${n}`, 100 + n, {}, { parent: n === 0 ? '' : 'big-0' })), span('small', 'small-0', 0)];
    let reads = 0;
    const inner = fakeSearch(big);
    const goneLater = async (params: Doc) => {
      const response = (await inner(params)) as { body: { hits?: { hits: Doc[] } } };
      // The read of the page sees big; its own read finds it gone.
      if (response.body.hits && JSON.stringify(params).includes('"big"') && !JSON.stringify(params).includes('"small"')) {
        reads += 1;
        response.body.hits.hits = [];
      }
      return response;
    };
    const vanishing = new OpenSearchTraceRetriever({ client: { search: goneLater }, queryLanguage: 'dsl' });
    const first = await vanishing.pageTraces({ ...ALL, maxSpans: 2 });
    expect([first.traces.map((t) => t.traceId), first.nextCursor, reads > 0]).toEqual([['small'], undefined, true]);
    // A first session over the budget whose traces are gone by its own read: no session, and the
    // next page goes on after it.
    const sessionDocs = [
      ...[0, 1, 2, 3].map((n) => span('big', `big-${n}`, 100 + n, { 'gen_ai.conversation.id': 's-big' }, { parent: n === 0 ? '' : 'big-0' })),
      span('small', 'small-0', 0, { 'gen_ai.conversation.id': 's-small' }),
    ];
    const sessionInner = fakeSearch(sessionDocs);
    const sessionsGone = async (params: Doc) => {
      const response = (await sessionInner(params)) as { body: { hits?: { hits: Doc[] } } };
      if (response.body.hits && JSON.stringify(params).includes('"big"') && !JSON.stringify(params).includes('"small"')) response.body.hits.hits = [];
      return response;
    };
    const vanishingSessions = new OpenSearchTraceRetriever({ client: { search: sessionsGone }, queryLanguage: 'dsl' });
    const firstSessions = await vanishingSessions.pageSessions({ ...ALL, maxSpans: 2 });
    expect(firstSessions.sessions).toEqual([]);
    expect((await vanishingSessions.pageSessions({ ...ALL, maxSpans: 2, cursor: firstSessions.nextCursor })).sessions.map((x) => x.sessionId)).toEqual(['s-small']);
    // Any other error of the read is the caller's.
    const failing = new OpenSearchTraceRetriever({ client: { search: async () => { throw new Error('boom'); } }, queryLanguage: 'dsl' });
    await expect(failing.pageSessions({ ...ALL })).rejects.toThrow('boom');
  });

  it('UT-RET-113 after a first session read alone, the page ends: the sessions after it come on the next page, none is lost', async () => {
    // By trace id the page's read holds a1, a2 and cuts b1 (s-b, newest): s-b is read alone, whole.
    const docs = [...three('b1', 200, { 'gen_ai.conversation.id': 's-b' }), ...three('a1', 0, { 'gen_ai.conversation.id': 's-a' }), ...three('a2', 100, { 'gen_ai.conversation.id': 's-a' })];
    for (const r of [dsl(docs), ppl(docs)]) {
      const all: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await r.pageSessions({ ...ALL, maxSpans: 6, cursor });
        all.push(...page.sessions.map((x) => `${x.sessionId}:${x.traces.map((t) => t.traceId).join(',')}`));
        cursor = page.nextCursor;
      } while (cursor);
      expect(all).toEqual(['s-b:b1', 's-a:a1,a2']);
    }
  });

  it('UT-RET-113 a cut session is read alone: whole when it fits, else its traces by start up to the cut one', async () => {
    const docs = [...three('s2', 100, { 'gen_ai.conversation.id': 's-two' }), ...three('s1', 0, { 'gen_ai.conversation.id': 's-two' }), ...three('n', 200, { 'gen_ai.conversation.id': 's-new' })];
    for (const r of [dsl(docs), ppl(docs)]) {
      // s-new (newest) and s-two: by id n, then s1, s2 are read; a budget of 5 cuts s1.
      const page = await r.pageSessions({ ...ALL, maxSpans: 5 });
      expect(page.sessions.map((x) => [x.sessionId, x.traces.map((t) => t.traceId), x.truncated])).toEqual([['s-new', ['n'], false]]);
      const next = await r.pageSessions({ ...ALL, maxSpans: 5, cursor: page.nextCursor });
      // s-two alone (6 spans, budget 5): s1 whole by start, s2 cut with what is left.
      expect(next.sessions.map((x) => [x.sessionId, x.traces.map((t) => [t.traceId, t.spans.length, t.truncated]), x.truncated])).toEqual([
        ['s-two', [['s1', 3, undefined], ['s2', 2, true]], true],
      ]);
      expect(next.nextCursor).toBeUndefined();
    }
  });

  it('UT-RET-113 a session\'s traces are ordered by their normalized start time, whatever digits the times have', async () => {
    const at = (traceId: string, start: string) => ({ ...span(traceId, `${traceId}-0`, 0, { 'gen_ai.conversation.id': 's' }), startTime: start, endTime: start });
    // 01Z is before 01.5Z, though 'Z' sorts after '.' as text.
    const docs = [at('later', '2026-01-01T00:00:01.5Z'), at('earlier', '2026-01-01T00:00:01Z')];
    for (const r of [dsl(docs), ppl(docs)]) {
      expect((await r.pageSessions({ ...ALL })).sessions[0].traces.map((t) => t.traceId)).toEqual(['earlier', 'later']);
    }
  });

  it('UT-RET-117 a DSL session page over more matching traces than it places throws the session message, without the PPL hint', async () => {
    const many = Array.from({ length: 10_001 }, (_, i) => span(`m${i}`, `m${i}-0`, i, { 'gen_ai.conversation.id': 's' }));
    await expect(dsl(many).pageSessions({ ...ALL })).rejects.toThrow(new Error(TOO_MANY_SESSION_TRACES_MESSAGE));
  }, 60_000);

  it('UT-RET-108 PPL keys at the millisecond also when the engine aggregates below it: pages as DSL', async () => {
    for (const sort of SORTS) {
      const fromDsl = await allPages(dsl(DOCS), { ...ALL, sort, pageSize: 3 });
      const subMs = new OpenSearchTraceRetriever({ client: fakePplClient(DOCS, undefined, true).client, queryLanguage: 'ppl' });
      expect(await allPages(subMs, { ...ALL, sort, pageSize: 3 })).toEqual(fromDsl);
    }
  });
});

describe('pageSessions()', () => {
  afterEach(() => vi.useRealTimers());

  // Sessions s-a (traces at 0 and 300), s-b (100), s-c (200, 200: a tie with s-d), s-d (200).
  const docs = [
    span('a1', 'a1', 0, { 'gen_ai.conversation.id': 's-a' }),
    span('a2', 'a2', 300, { 'gen_ai.conversation.id': 's-a' }),
    span('b1', 'b1', 100, { 'gen_ai.conversation.id': 's-b' }),
    span('c1', 'c1', 200, { 'gen_ai.conversation.id': 's-c' }),
    span('d1', 'd1', 200, { 'gen_ai.conversation.id': 's-d' }),
    // A trace with two session values belongs to its earliest span's session.
    span('x1', 'x1', 50, { 'gen_ai.conversation.id': 's-x' }),
    span('x1', 'x2', 60, { 'gen_ai.conversation.id': 's-b' }, { parent: 'x1' }),
  ];
  const sessionPages = async (r: OpenSearchTraceRetriever, options: Record<string, unknown>) => {
    const out: Array<[string, string[]]> = [];
    let cursor: string | undefined;
    do {
      const page = await r.pageSessions({ ...ALL, ...options, cursor });
      out.push(...page.sessions.map((s): [string, string[]] => [s.sessionId, s.traces.map((t) => t.traceId)]));
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  };

  it('UT-RET-113 pages over sessions by their key (the earliest trace start), ties by session id, each with its traces', async () => {
    const expected: Array<[string, string[]]> = [
      ['s-d', ['d1']],
      ['s-c', ['c1']],
      ['s-b', ['b1']],
      ['s-x', ['x1']],
      ['s-a', ['a1', 'a2']],
    ];
    for (const r of [dsl(docs), ppl(docs)]) {
      expect(await sessionPages(r, { pageSize: 2 })).toEqual(expected);
      expect(await sessionPages(r, { pageSize: 2, sort: { field: 'startTime', order: 'asc' } })).toEqual([...expected].reverse());
    }
    // A session id filter pages that session only.
    for (const r of [dsl(docs), ppl(docs)]) expect(await sessionPages(r, { sessionId: 's-a' })).toEqual([['s-a', ['a1', 'a2']]]);
  });

  it('UT-RET-113 by end: a session\'s key is its latest trace end; its traces earliest first, ties by id; empty and untimed values', async () => {
    const more = [
      // Two traces of s-e at one start; an empty session value is no session.
      span('e2', 'e2', 700, { 'gen_ai.conversation.id': 's-e' }),
      span('e1', 'e1', 700, { 'gen_ai.conversation.id': 's-e' }),
      span('n1', 'n1', 800, { 'gen_ai.conversation.id': '' }),
      // In one trace, two sessions at one millisecond: the smaller value.
      span('y1', 'y1', 900, { 'gen_ai.conversation.id': 's-z' }),
      span('y1', 'y2', 900, { 'gen_ai.conversation.id': 's-y' }, { parent: 'y1' }),
    ];
    const { startTime: _none, ...untimed } = span('u1', 'u1', 0, { 'gen_ai.conversation.id': 's-untimed' });
    const all = [...docs, ...more, { ...untimed, parentSpanId: 'u0' }, span('u1', 'u0', 950)];
    for (const r of [dsl(all), ppl(all)]) {
      expect((await sessionPages(r, { sort: { field: 'endTime', order: 'asc' } })).map(([id]) => id).slice(0, 2)).toEqual(['s-x', 's-b']);
      const sessions = await sessionPages(r, { sort: { field: 'endTime', order: 'desc' } });
      // u1 ends last (its untimed span carries the session); y1's two sessions tie: the smaller.
      expect(sessions.slice(0, 3)).toEqual([
        ['s-untimed', ['u1']],
        ['s-y', ['y1']],
        ['s-e', ['e1', 'e2']],
      ]);
      expect(sessions.map(([id]) => id)).not.toContain('');
    }
  });

  it('UT-RET-113 a session cut by maxTraces or the span budget is truncated', async () => {
    const many = [0, 1, 2].map((n) => span(`m${n}`, `m${n}`, n, { 'gen_ai.conversation.id': 's-m' }));
    for (const r of [dsl(many), ppl(many)]) {
      expect((await r.pageSessions({ ...ALL, maxTraces: 2 })).sessions.map((s) => [s.traces.length, s.truncated])).toEqual([[2, true]]);
      // The budget ends after the first trace: the session is cut there, truncated.
      expect((await r.pageSessions({ ...ALL, maxSpans: 1 })).sessions.map((s) => [s.traces.map((t) => t.spans.length), s.truncated])).toEqual([[[1], true]]);
      expect((await r.pageSessions({ ...ALL })).sessions.map((s) => [s.traces.length, s.truncated])).toEqual([[3, false]]);
    }
  });
});
