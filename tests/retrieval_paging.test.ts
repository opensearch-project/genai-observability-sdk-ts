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
      const isCount = aggs && 'trace_start' in ((body['aggs'] as { by_trace: { aggs?: Doc } }).by_trace.aggs ?? {});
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

  it('UT-RET-120 pages are full when the budget allows: traces fit in result order by their span counts', async () => {
    // 50 traces of 150 spans: 7500 spans fit 10000, so the page holds all 50.
    const many = (spans: number) => Array.from({ length: 50 }, (_, i) => [...Array(spans).keys()].map((n) => span(`t${String(i).padStart(2, '0')}`, `t${i}-${n}`, i * 1000 + n, {}, { parent: n === 0 ? '' : `t${i}-0` }))).flat();
    for (const r of [dsl(many(150)), ppl(many(150))]) {
      const page = await r.pageTraces({ ...ALL, maxSpans: 10_000 });
      expect([page.traces.length, page.traces.every((t) => t.spans.length === 150 && !t.truncated), page.nextCursor]).toEqual([50, true, undefined]);
    }
    // 300 spans each: 33 fit (9900), newest first; the next page starts with the 34th.
    for (const r of [dsl(many(300)), ppl(many(300))]) {
      const page = await r.pageTraces({ ...ALL, maxSpans: 10_000 });
      expect(page.traces.map((t) => t.traceId)).toEqual(Array.from({ length: 33 }, (_, i) => `t${String(49 - i).padStart(2, '0')}`));
      const next = await r.pageTraces({ ...ALL, maxSpans: 10_000, cursor: page.nextCursor });
      expect(next.traces[0].traceId).toBe('t16');
    }
  }, 120_000);

  it('UT-RET-120 spans arriving after the count cut only the trace read last by id, returned truncated; getTrace is truncated only when over its own budget', async () => {
    const docs = [...three('a', 200), ...three('m', 100), ...three('z', 300)];
    // The counts miss a span of each trace (they arrived after the count): all three fit 6 by count.
    const r = new OpenSearchTraceRetriever({ client: { search: lying(docs, { stale: { a: 2, m: 2, z: 2 } }) }, queryLanguage: 'dsl' });
    const page = await r.pageTraces({ ...ALL, maxSpans: 7 });
    // By id the read holds a (3), m (3), then z's first span: z is cut, the others whole.
    expect(page.traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([
      ['z', 1, true],
      ['a', 3, undefined],
      ['m', 3, undefined],
    ]);
    // With a budget the read fills before z: z is unread, so the page ends before it (first in result order: read alone, whole).
    const tight = await r.pageTraces({ ...ALL, maxSpans: 6 });
    expect(tight.traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([['z', 3, undefined]]);
    // z last in result order: the page ends before it, and the next page reads it.
    const late = [...three('a', 300), ...three('m', 200), ...three('z', 100)];
    const later = new OpenSearchTraceRetriever({ client: { search: lying(late, { stale: { a: 1, m: 1, z: 1 } }) }, queryLanguage: 'dsl' });
    const first = await later.pageTraces({ ...ALL, maxSpans: 4 });
    expect(first.traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([
      ['a', 3, undefined],
      ['m', 1, true],
    ]);
    const rest = await later.pageTraces({ ...ALL, maxSpans: 4, cursor: first.nextCursor });
    expect([rest.traces.map((t) => [t.traceId, t.spans.length, t.truncated]), rest.nextCursor]).toEqual([[['z', 3, undefined]], undefined]);
    // Sessions: the page ends before the first session with an unread trace (first: read alone).
    for (const [aAt, zAt, pages] of [
      [300, 100, [['s-a'], ['s-z']]],
      [100, 300, [['s-z'], ['s-a']]],
    ] as const) {
      const sdocs = [...three('a', aAt, { 'gen_ai.conversation.id': 's-a' }), ...three('z', zAt, { 'gen_ai.conversation.id': 's-z' })];
      const sr = new OpenSearchTraceRetriever({ client: { search: lying(sdocs, { stale: { a: 1, z: 1 }, times: 1 }) }, queryLanguage: 'dsl' });
      const one = await sr.pageSessions({ ...ALL, maxSpans: 3 });
      const two = await sr.pageSessions({ ...ALL, maxSpans: 3, cursor: one.nextCursor });
      expect([one.sessions, two.sessions].map((ss) => ss.map((x) => x.sessionId))).toEqual(pages);
      expect([...one.sessions, ...two.sessions].map((x) => [x.traces[0].spans.length, x.truncated])).toEqual([
        [3, false],
        [3, false],
      ]);
      expect(two.nextCursor).toBeUndefined();
    }
    // A session whose trace read last by id is cut: that trace and the session are truncated.
    const cutDocs = [...three('a', 100, { 'gen_ai.conversation.id': 's-a' }), ...three('m', 200, { 'gen_ai.conversation.id': 's-a' })];
    const cutter = new OpenSearchTraceRetriever({ client: { search: lying(cutDocs, { stale: { a: 1, m: 1 } }) }, queryLanguage: 'dsl' });
    const cutPage = await cutter.pageSessions({ ...ALL, maxSpans: 4 });
    expect(cutPage.sessions.map((x) => [x.truncated, x.traces.map((t) => [t.traceId, t.spans.length, t.truncated])])).toEqual([
      [true, [['a', 3, undefined], ['m', 1, true]]],
    ]);
    for (const reader of [dsl(docs), ppl(docs)]) {
      expect((await reader.getTrace('a', { maxSpans: 3 }))?.truncated).toBeUndefined();
      expect((await reader.getTrace('a', { maxSpans: 2 }))).toMatchObject({ traceId: 'a', truncated: true });
    }
  });

  it('UT-RET-121 traces and sessions gone since they were found are skipped, and the walk goes on', async () => {
    const docs = [...three('a1', 0, { 'gen_ai.conversation.id': 's-a' }), ...three('x1', 100, { 'gen_ai.conversation.id': 's-x' })];
    // Deleted after the count: the read finds nothing for x1.
    const r = new OpenSearchTraceRetriever({ client: { search: lying(docs, { gone: ['x1'] }) }, queryLanguage: 'dsl' });
    expect((await r.pageTraces({ ...ALL })).traces.map((t) => t.traceId)).toEqual(['a1']);
    expect((await r.pageSessions({ ...ALL })).sessions.map((x) => x.sessionId)).toEqual(['s-a']);
    // A first trace over the budget, deleted after the count: skipped, and the walk goes on.
    const over = await r.pageTraces({ ...ALL, maxSpans: 2 });
    expect(over.traces.map((t) => [t.traceId, t.truncated])).toEqual([['a1', true]]);
    // Gone before the count: the trace or session is skipped and the walk continues.
    const counted = new OpenSearchTraceRetriever({ client: { search: lying(docs, { goneFromCounts: ['x1'] }) }, queryLanguage: 'dsl' });
    expect((await counted.pageTraces({ ...ALL })).traces.map((t) => t.traceId)).toEqual(['a1']);
    const page = await counted.pageSessions({ ...ALL, pageSize: 1 });
    expect([page.sessions.map((x) => x.sessionId), page.nextCursor]).toEqual([['s-a'], undefined]);
    // Any other error of the read is the caller's.
    const failing = new OpenSearchTraceRetriever({ client: { search: async () => { throw new Error('boom'); } }, queryLanguage: 'dsl' });
    await expect(failing.pageSessions({ ...ALL })).rejects.toThrow('boom');
  });

  it('UT-RET-113 sessions: full pages; a first session over the budget walks its traces in start order, no early trace dropped', async () => {
    const docs = [
      ...three('n1', 500, { 'gen_ai.conversation.id': 's-new' }),
      // s-old: o1 (earliest) and o2; by id o2 < o1 is not the start order.
      ...three('o2', 200, { 'gen_ai.conversation.id': 's-old' }),
      ...three('o1', 100, { 'gen_ai.conversation.id': 's-old' }),
    ];
    for (const r of [dsl(docs), ppl(docs)]) {
      const full = await r.pageSessions({ ...ALL, maxSpans: 9 });
      expect([full.sessions.map((x) => [x.sessionId, x.traces.map((t) => t.traceId)]), full.nextCursor]).toEqual([
        [
          ['s-new', ['n1']],
          ['s-old', ['o1', 'o2']],
        ],
        undefined,
      ]);
      // A budget of 5: s-new fits; s-old does not and ends the page.
      const page = await r.pageSessions({ ...ALL, maxSpans: 5 });
      expect(page.sessions.map((x) => x.sessionId)).toEqual(['s-new']);
      // Alone with 5: o1 whole (start order), then o2 with the 2 spans left, truncated.
      const next = await r.pageSessions({ ...ALL, maxSpans: 5, cursor: page.nextCursor });
      expect([next.sessions.map((x) => [x.sessionId, x.traces.map((t) => [t.traceId, t.spans.length, t.truncated]), x.truncated]), next.nextCursor]).toEqual([
        [['s-old', [['o1', 3, undefined], ['o2', 2, true]], true]],
        undefined,
      ]);
    }
  });

  it('UT-RET-122 more than 1000 trace ids are read in requests of 1000; PPL with an unmapped startTime reads nothing', async () => {
    const docs = Array.from({ length: 1500 }, (_, i) => span(`c${String(i).padStart(4, '0')}`, `c${i}-0`, i));
    const search = fakeSearch(docs);
    const r = new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl' });
    const page = await r.pageTraces({ ...ALL, pageSize: 1500 });
    expect(page.traces).toHaveLength(1500);
    const sizes = search.calls.map((c) => JSON.stringify(c).match(/"terms":\{"traceId":\[([^\]]*)\]/)?.[1].split(',').length ?? 0);
    expect(Math.max(...sizes)).toBe(1000);
    // A budget filled by the first 1000 ids reads no more.
    const inSession = docs.map((d) => ({ ...d, attributes: { 'gen_ai.conversation.id': 's' } }));
    const sessionSearch = fakeSearch(inSession);
    const session = await new OpenSearchTraceRetriever({ client: { search: sessionSearch }, queryLanguage: 'dsl' }).getSession('s', { maxTraces: 1500, maxSpans: 10 });
    expect([session?.traces.length, session?.truncated]).toEqual([10, true]);
    const unmapped = new OpenSearchTraceRetriever({ client: fakePplClient([]).client, queryLanguage: 'ppl' });
    expect(await unmapped.getTrace('a')).toBeUndefined();
    // Paged by end over an index that does not map startTime: the count finds no spans, an empty page.
    const fake = fakePplClient(three('e', 0)).client;
    const answer = fake.transport.request;
    fake.transport.request = async (params) => {
      if (/fields `startTime` \| head 1$/.test(params.body.query)) throw Object.assign(new Error('Response Error'), { meta: { statusCode: 400, body: { error: { reason: 'Field [startTime] not found.', code: 'FIELD_NOT_FOUND' } } } });
      return answer(params);
    };
    const noStart = new OpenSearchTraceRetriever({ client: fake, queryLanguage: 'ppl' });
    expect((await noStart.pageTraces({ ...ALL, timeField: 'endTime', sort: { field: 'endTime', order: 'desc' } })).traces).toEqual([]);
  }, 60_000);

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

describe('page reads: v2 review', () => {
  const lying = (docs: Doc[], o: { stale?: Record<string, number>; times?: number; gone?: string[]; noAggs?: boolean }) => {
    const inner = fakeSearch(docs);
    let counted = 0;
    return async (params: Doc) => {
      const response = (await inner(params)) as { body: { aggregations?: { by_trace?: { buckets: Doc[] } }; hits?: { hits: Doc[] } } };
      const body = params['body'] as Doc;
      const isCount = response.body.aggregations && 'trace_start' in ((body['aggs'] as { by_trace: { aggs?: Doc } }).by_trace.aggs ?? {});
      if (isCount) {
        counted += 1;
        if (o.noAggs) {
          if (counted === 1) delete response.body.aggregations;
          else response.body.aggregations = {};
          return response;
        }
        if (counted <= (o.times ?? Infinity)) {
          for (const b of response.body.aggregations!.by_trace!.buckets) if (o.stale?.[String(b['key'])] !== undefined) b['doc_count'] = o.stale[String(b['key'])];
        }
      }
      if (response.body.hits) response.body.hits.hits = response.body.hits.hits.filter((h) => !(o.gone ?? []).includes(String((h['_source'] as Doc)['traceId'])));
      return response;
    };
  };
  const three = (t: string, ms: number, attrs: Doc = {}, endMs?: number) =>
    [0, 1, 2].map((n) => span(t, `${t}-${n}`, ms + n, attrs, { parent: n === 0 ? '' : `${t}-0`, ...(endMs !== undefined && n === 0 ? { endMs } : {}) }));
  const shape = (traces: Array<{ traceId: string; spans: unknown[]; truncated?: boolean }>) => traces.map((t) => [t.traceId, t.spans.length, t.truncated]);
  const inS = (id: string) => ({ 'gen_ai.conversation.id': id });

  it('UT-RET-123 get session fits its traces earliest first by span count; the one the budget cuts is truncated', async () => {
    const docs = [...three('b', 100, inS('s')), ...three('a', 200, inS('s'))];
    for (const r of [dsl(docs), ppl(docs)]) {
      const session = await r.getSession('s', { maxSpans: 4 });
      expect([shape(session!.traces), session!.truncated]).toEqual([[['b', 3, undefined], ['a', 1, true]], true]);
    }
    // Ties at the start by trace id; a trace without a start time sorts first.
    const tied = [span('y', 'y-0', 50, inS('t')), span('x', 'x-0', 50, inS('t')), { ...span('u', 'u-0', 0, inS('t')), startTime: undefined }];
    expect((await dsl(tied).getSession('t'))!.traces.map((t) => t.traceId)).toEqual(['u', 'x', 'y']);
  });

  it('UT-RET-123 an overflow of the fitted read keeps the traces before the first unread one by start, reads no more, and keeps the cut one truncated', async () => {
    // a (first) and b count 1 but hold 3; c (3) does not fit 3. The read of a and b, limited to 2, cuts a and leaves b unread.
    const docs = [...three('a', 100, inS('s')), ...three('b', 200, inS('s')), ...three('c', 300, inS('s'))];
    const r = new OpenSearchTraceRetriever({ client: { search: lying(docs, { stale: { a: 1, b: 1 } }) }, queryLanguage: 'dsl' });
    const session = await r.getSession('s', { maxSpans: 3 });
    expect([shape(session!.traces), session!.truncated]).toEqual([[['a', 2, true]], true]);
  });

  it('UT-RET-123 PPL and DSL order traces at the same millisecond alike: by trace id, whatever sub-millisecond digits', async () => {
    const docs = [span('b', 'b-0', 50, inS('s'), { ns: 100 }), span('a', 'a-0', 50, inS('s'), { ns: 900 })];
    const sub = new OpenSearchTraceRetriever({ client: fakePplClient(docs, undefined, true).client, queryLanguage: 'ppl' });
    for (const r of [dsl(docs), sub]) expect((await r.getSession('s'))!.traces.map((t) => t.traceId)).toEqual(['a', 'b']);
  });

  it('UT-RET-123 a first session over the budget and over maxTraces is truncated', async () => {
    const docs = [...three('a', 100, inS('s')), ...three('b', 200, inS('s'))];
    for (const r of [dsl(docs), ppl(docs)]) {
      const page = await r.pageSessions({ ...ALL, maxTraces: 1, maxSpans: 2 });
      expect(page.sessions.map((x) => [x.truncated, shape(x.traces)])).toEqual([[true, [['a', 2, true]]]]);
    }
  });

  it('UT-RET-123 get session is undefined when none of its traces has spans', async () => {
    const r = new OpenSearchTraceRetriever({ client: { search: lying(three('a', 100, inS('s')), { noAggs: true }) }, queryLanguage: 'dsl' });
    expect(await r.getSession('s')).toBeUndefined();
  });

  it('UT-RET-123 a first session over the budget fits its traces by start time, whatever the sort key', async () => {
    // By end, a (ends 203) is before b (ends 1000) in key order; by start, b is first.
    const docs = [...three('b', 100, inS('s'), 1000), ...three('a', 200, inS('s'))];
    for (const r of [dsl(docs), ppl(docs)]) {
      const page = await r.pageSessions({ ...ALL, sort: { field: 'endTime', order: 'desc' }, maxSpans: 4 });
      expect(page.sessions.map((x) => [x.truncated, shape(x.traces)])).toEqual([[true, [['b', 3, undefined], ['a', 1, true]]]]);
    }
  });

  it('UT-RET-123 a first session over the budget never reads more than maxSpans, even with spans arriving after the count', async () => {
    const docs = [...three('b', 100, inS('s')), ...three('a', 200, inS('s')), ...three('c', 300, inS('s'))];
    // b counts 1 but holds 3: b and a fit 4 of 5 by count; the read of them is limited to 4 and cuts b, so c is not read.
    const r = new OpenSearchTraceRetriever({ client: { search: lying(docs, { stale: { b: 1 } }) }, queryLanguage: 'dsl' });
    const page = await r.pageSessions({ ...ALL, maxSpans: 5 });
    expect(page.sessions.map((x) => [x.truncated, shape(x.traces)])).toEqual([[true, [['b', 1, true], ['a', 3, undefined]]]]);
  });

  it('UT-RET-123 an overflow inside the first fitted session re-reads it by start time', async () => {
    const docs = [...three('b', 100, inS('s')), ...three('a', 200, inS('s')), ...three('z', 300, inS('s'))];
    // The first count misses spans: all three fit 4; the read by id cuts b and leaves z unread.
    const r = new OpenSearchTraceRetriever({ client: { search: lying(docs, { stale: { a: 1, b: 1, z: 1 }, times: 1 }) }, queryLanguage: 'dsl' });
    const page = await r.pageSessions({ ...ALL, maxSpans: 4 });
    expect([page.sessions.map((x) => [x.truncated, shape(x.traces)]), page.nextCursor]).toEqual([[[true, [['b', 3, undefined], ['a', 1, true]]]], undefined]);
  });

  it('UT-RET-121 a trace the overflow left unread and that is gone is skipped; the page keeps the traces read', async () => {
    const docs = [...three('z', 300), ...three('a', 200), ...three('m', 100)];
    const r = new OpenSearchTraceRetriever({ client: { search: lying(docs, { stale: { a: 1, m: 1 }, gone: ['z'] }) }, queryLanguage: 'dsl' });
    const page = await r.pageTraces({ ...ALL, maxSpans: 5 });
    expect([shape(page.traces), page.nextCursor]).toEqual([[['a', 3, undefined], ['m', 2, true]], undefined]);
  });

  it('UT-RET-121 a count answered without aggregations finds no spans', async () => {
    const docs = three('a', 100);
    const r = new OpenSearchTraceRetriever({ client: { search: lying(docs, { noAggs: true }) }, queryLanguage: 'dsl' });
    expect((await r.pageTraces({ ...ALL })).traces).toEqual([]);
    expect((await r.pageTraces({ ...ALL })).traces).toEqual([]);
  });

  it('UT-RET-122 a read whose budget fills within the first 1000 ids sends no more chunks', async () => {
    // 1500 traces of 2 spans, each counted 1: all fit 1500 by count, and the read fills in the first chunk.
    const docs = Array.from({ length: 1500 }, (_, i) => `k${String(i).padStart(4, '0')}`).flatMap((t, i) => [span(t, `${t}-0`, i), span(t, `${t}-1`, i, {}, { parent: `${t}-0` })]);
    const stale = Object.fromEntries(docs.map((d) => [String(d['traceId']), 1]));
    const search = lying(docs, { stale });
    const page = await new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl' }).pageTraces({ ...ALL, pageSize: 1500, maxSpans: 1500 });
    // The read stops at k0750 (by id), so the newest, k1499, is unread: the page is it, read alone.
    expect(shape(page.traces)).toEqual([['k1499', 2, undefined]]);
  }, 120_000);

  it('UT-RET-122 list root spans reads its id chunks one at a time', async () => {
    const docs = Array.from({ length: 1500 }, (_, i) => span(`r${String(i).padStart(4, '0')}`, `r${i}-0`, i, { 'gen_ai.operation.name': 'invoke_agent' }));
    const inner = fakeSearch(docs);
    let open = 0;
    let most = 0;
    const search = async (params: Doc) => {
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, 1));
      try {
        return await inner(params);
      } finally {
        open -= 1;
      }
    };
    const roots = await new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl' }).listRootSpans({ ...ALL, maxResults: 1500 });
    expect([roots.length, most]).toEqual([1500, 1]);
    const client = fakePplClient(docs).client;
    const transport = client.transport.request.bind(client.transport);
    open = 0;
    most = 0;
    client.transport.request = async (params: Doc) => {
      // The chunk reads only (the mapping probes run side by side).
      if (!String((params['body'] as { query?: string } | undefined)?.query).includes('`traceId` in (')) return transport(params);
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, 1));
      try {
        return await transport(params);
      } finally {
        open -= 1;
      }
    };
    const pplRoots = await new OpenSearchTraceRetriever({ client, queryLanguage: 'ppl' }).listRootSpans({ ...ALL, maxResults: 1500 });
    expect([pplRoots.length, most]).toEqual([1500, 1]);
  }, 120_000);
});

describe('page reads: round 15 review', () => {
  /** A search whose count aggregations and span reads leave out `gone` traces, and that answers session lookups (`noSessionAggs`) without aggregations. */
  const vanishing = (docs: Doc[], o: { gone?: string[]; noSessionAggs?: boolean }) => {
    const inner = fakeSearch(docs);
    const gone = (id: unknown) => (o.gone ?? []).includes(String(id));
    return async (params: Doc) => {
      const response = (await inner(params)) as { body: { aggregations?: { by_trace?: { buckets: Doc[] } }; hits?: { hits: Doc[] } } };
      const sub = ((params['body'] as Doc)['aggs'] as { by_trace?: { aggs?: Doc } } | undefined)?.by_trace?.aggs ?? {};
      if ('session' in sub && o.noSessionAggs) delete response.body.aggregations;
      const buckets = response.body.aggregations?.by_trace?.buckets;
      if ('trace_start' in sub && buckets) response.body.aggregations!.by_trace!.buckets = buckets.filter((b) => !gone(b['key']));
      if (response.body.hits) response.body.hits.hits = response.body.hits.hits.filter((h) => !gone((h['_source'] as Doc)['traceId']));
      return response;
    };
  };
  const inS = (id: string) => ({ 'gen_ai.conversation.id': id });

  it('UT-RET-127 a page whose candidates are all gone before the read is empty but keeps a cursor past them', async () => {
    const docs = [span('c', 'c-0', 300, inS('s-c')), span('b', 'b-0', 200, inS('s-b')), span('a', 'a-0', 100, inS('s-a'))];
    const r = new OpenSearchTraceRetriever({ client: { search: vanishing(docs, { gone: ['c', 'b'] }) }, queryLanguage: 'dsl' });
    const page = await r.pageTraces({ ...ALL, pageSize: 2 });
    expect(page.traces).toEqual([]);
    expect(decodeCursor(page.nextCursor!).key[1]).toBe('b');
    const next = await r.pageTraces({ ...ALL, pageSize: 2, cursor: page.nextCursor });
    expect([next.traces.map((t) => t.traceId), next.nextCursor]).toEqual([['a'], undefined]);
    // A session page skips its gone sessions and walks on to the next one.
    const sessions = await r.pageSessions({ ...ALL, pageSize: 1 });
    expect([sessions.sessions.map((x) => x.sessionId), sessions.nextCursor]).toEqual([['s-a'], undefined]);
  });

  it('UT-RET-128 a DSL session lookup answered without aggregations finds no session ids', async () => {
    const docs = [span('a', 'a-0', 100, inS('s-a'))];
    const r = new OpenSearchTraceRetriever({ client: { search: vanishing(docs, { noSessionAggs: true }) }, queryLanguage: 'dsl' });
    expect(await r.pageSessions({ ...ALL })).toEqual({ sessions: [] });
  });
});
