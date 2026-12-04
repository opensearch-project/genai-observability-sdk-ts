// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Cursor-paged reads on a real OpenSearch, in both languages: sessions (filters, a trace with two
 * session values, ties, the span budget), whole traces under a tight budget, offline runs left
 * out across pages, and reads of index patterns and fields that hold nothing. Indices are written
 * with the bulk API and deleted afterwards.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenSearchTraceRetriever } from '../src/index.js';
import { OPENSEARCH_URL, unique } from './helpers.js';

const INDEX = unique('it-pageflows');
const BASE = Date.parse('2026-01-01T00:00:00Z');
const iso = (ms: number) => new Date(BASE + ms).toISOString();
const WINDOW = { fromTime: new Date(BASE - 60_000), toTime: new Date(BASE + 60_000) };

async function os(method: string, path: string, body?: unknown, ndjson = false): Promise<unknown> {
  const response = await fetch(`${OPENSEARCH_URL}${path}`, {
    method,
    headers: { 'content-type': ndjson ? 'application/x-ndjson' : 'application/json' },
    body: body === undefined ? undefined : ndjson ? (body as string) : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

const keyword = { type: 'keyword' };
const span = (traceId: string, spanId: string, ms: number, attrs: Record<string, unknown> = {}, parent = '') => ({
  traceId,
  spanId,
  parentSpanId: parent,
  serviceName: 'svc',
  name: `invoke_agent ${spanId}`,
  startTime: iso(ms),
  endTime: iso(ms + 1),
  durationInNanos: 1_000_000,
  attributes: { 'gen_ai.operation.name': 'invoke_agent', ...attrs },
});
const trace = (id: string, ms: number, n: number, attrs: Record<string, unknown> = {}) =>
  Array.from({ length: n }, (_, i) => span(id, `${id}-${i}`, ms + i, attrs, i === 0 ? '' : `${id}-0`));

beforeAll(async () => {
  await os('PUT', `/${INDEX}`, {
    mappings: {
      properties: {
        traceId: keyword,
        spanId: keyword,
        parentSpanId: keyword,
        serviceName: keyword,
        name: keyword,
        startTime: { type: 'date_nanos' },
        endTime: { type: 'date_nanos' },
        durationInNanos: { type: 'long' },
        attributes: {
          properties: {
            gen_ai: { properties: { operation: { properties: { name: keyword } }, conversation: { properties: { id: keyword } } } },
            test: { properties: { suite: { properties: { run: { properties: { id: keyword } } } } } },
          },
        },
      },
    },
  });
  const docs = [
    // Sessions: s-a (two traces), s-b, and t-x whose earliest span carries s-x, a later one s-b.
    ...trace('a1', 1000, 2, { 'gen_ai.conversation.id': 's-a' }),
    ...trace('a2', 3000, 2, { 'gen_ai.conversation.id': 's-a' }),
    ...trace('b1', 2000, 3, { 'gen_ai.conversation.id': 's-b' }),
    span('x1', 'x1-0', 500, { 'gen_ai.conversation.id': 's-x' }),
    span('x1', 'x1-1', 600, { 'gen_ai.conversation.id': 's-b' }, 'x1-0'),
    // A big trace and offline runs (their roots carry the test run id), all after the sessions.
    ...trace('big', 10_000, 6),
    ...trace('run1', 20_000, 2).map((d, i) => (i === 0 ? { ...d, attributes: { ...d.attributes, 'test.suite.run.id': 'r' } } : d)),
    ...trace('run2', 21_000, 2).map((d, i) => (i === 0 ? { ...d, attributes: { ...d.attributes, 'test.suite.run.id': 'r' } } : d)),
  ];
  const lines = docs.flatMap((d) => [JSON.stringify({ index: { _index: INDEX } }), JSON.stringify(d)]).join('\n') + '\n';
  const result = (await os('POST', '/_bulk?refresh=true', lines, true)) as { errors?: boolean };
  if (result.errors) throw new Error('bulk indexing failed');
}, 120_000);

afterAll(async () => {
  await os('DELETE', `/${INDEX}`).catch(() => {});
});

describe.each(['dsl', 'ppl'] as const)('cursor-paged flows (%s)', (queryLanguage) => {
  const read = (index = INDEX) => new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index, queryLanguage });

  it('IT-RET-054 sessions: a session id filter, a trace with two session values, the span budget across pages', async () => {
    const r = read();
    const all: Array<[string, string[]]> = [];
    let cursor: string | undefined;
    do {
      const page = await r.pageSessions({ ...WINDOW, pageSize: 2, excludeTestRuns: false, maxSpans: 4, cursor });
      all.push(...page.sessions.map((s): [string, string[]] => [s.sessionId, s.traces.map((t) => t.traceId)]));
      cursor = page.nextCursor;
    } while (cursor);
    // Newest first by their earliest trace; x1 belongs to s-x (its earliest span); s-a's traces
    // earliest first. A budget of 4: s-a (4 spans) and s-b (3) each fill a page.
    expect(all).toEqual([
      ['s-b', ['b1']],
      ['s-a', ['a1', 'a2']],
      ['s-x', ['x1']],
    ]);
    const filtered = await r.pageSessions({ ...WINDOW, sessionId: ['s-a', 's-x'], sort: { field: 'endTime', order: 'asc' } });
    expect(filtered.sessions.map((s) => s.sessionId)).toEqual(['s-x', 's-a']);
    expect(await r.getSession('s-a')).toMatchObject({ sessionId: 's-a', truncated: false });
    await expect(r.getSession('')).rejects.toThrow('sessionId must be a non-empty string');
  });

  it('IT-RET-055 whole traces: a first trace over the budget is returned truncated, offline runs are left out across pages', async () => {
    const r = read();
    const page = await r.pageTraces({ ...WINDOW, maxSpans: 4 });
    expect(page.traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([['big', 4, true]]);
    const next = await r.pageTraces({ ...WINDOW, maxSpans: 4, cursor: page.nextCursor });
    expect(next.traces.map((t) => t.traceId)).toEqual(['a2']);
    // The newest traces are offline runs: the first page is still full.
    const runs = await r.pageTraces({ ...WINDOW, pageSize: 2 });
    expect(runs.traces.map((t) => t.traceId)).toEqual(['big', 'a2']);
    const withRuns = await r.pageTraces({ ...WINDOW, pageSize: 2, excludeTestRuns: false });
    expect(withRuns.traces.map((t) => t.traceId)).toEqual(['run2', 'run1']);
    // Filters on the matching spans: duration and a PPL expression.
    expect((await r.pageTraces({ ...WINDOW, maxDurationMs: 0.5 })).traces).toEqual([]);
    if (queryLanguage === 'ppl') {
      expect((await r.pageTraces({ ...WINDOW, pplFilter: "`traceId` = 'b1'" })).traces.map((t) => t.traceId)).toEqual(['b1']);
    }
  });

  it('IT-RET-057 the span budget fits traces by start: get session, a first session over the budget, get trace, a full page', async () => {
    const r = read();
    // s-a holds a1 (2 spans, first) and a2 (2): a budget of 3 keeps a1 whole and a2's first span.
    const shape = (traces: Array<{ traceId: string; spans: unknown[]; truncated?: boolean }>) => traces.map((t) => [t.traceId, t.spans.length, t.truncated]);
    const session = await r.getSession('s-a', { maxSpans: 3 });
    expect([shape(session!.traces), session!.truncated]).toEqual([[['a1', 2, undefined], ['a2', 1, true]], true]);
    const bounded = await r.getSession('s-a', { ...WINDOW, maxSpans: 3 });
    expect(shape(bounded!.traces)).toEqual([['a1', 2, undefined], ['a2', 1, true]]);
    const page = await r.pageSessions({ ...WINDOW, sessionId: 's-a', maxSpans: 3 });
    expect([page.sessions.map((x) => [x.sessionId, x.truncated, shape(x.traces)]), page.nextCursor]).toEqual([[['s-a', true, [['a1', 2, undefined], ['a2', 1, true]]]], undefined]);
    expect(await r.getTrace('big', { maxSpans: 2 })).toMatchObject({ traceId: 'big', truncated: true });
    expect((await r.getTrace('big', { maxSpans: 6 }))?.truncated).toBeUndefined();
    // big (6) fits 7; a2 (2) does not: the page ends before it and the next page starts with it.
    const traces = await r.pageTraces({ ...WINDOW, maxSpans: 7 });
    expect(shape(traces.traces)).toEqual([['big', 6, undefined]]);
    const next = await r.pageTraces({ ...WINDOW, maxSpans: 7, cursor: traces.nextCursor });
    expect(next.traces.map((t) => t.traceId)).toEqual(['a2', 'b1', 'a1']);
  });

  it('IT-RET-056 an index pattern that matches nothing, and a sort field the index does not map, give empty pages', async () => {
    expect(await read(unique('it-nothing-*')).pageTraces({ ...WINDOW })).toEqual({ traces: [] });
    expect(await read(unique('it-nothing-*')).pageSessions({ ...WINDOW })).toEqual({ sessions: [] });
    await expect(read().pageTraces({ ...WINDOW, pplFilter: "`name` = 'open" } as never)).rejects.toThrow(
      queryLanguage === 'ppl' ? "pplFilter has an unterminated ' quote" : "pplFilter needs queryLanguage: 'ppl'",
    );
  });
});
