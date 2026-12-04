// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * List reads pick the head of their order on a real OpenSearch, in both languages, with more
 * traces (and spans) in the window than one aggregation or read returns; the span budget never
 * drops a trace silently; roots with a to time order alike in DSL and PPL. Indices are written
 * with the bulk API and deleted afterwards.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenSearchTraceRetriever } from '../src/index.js';
import { TOO_MANY_TRACES_MESSAGE } from '../src/retrieval.js';
import { OPENSEARCH_URL, unique } from './helpers.js';

const MANY = unique('it-order-many');
const SESSIONS = unique('it-order-sessions');
const SMALL = unique('it-order-small');
const BASE = Date.parse('2026-01-01T00:00:00Z');
const iso = (ms: number) => new Date(BASE + ms).toISOString();
const ALL_TIME = { fromTime: new Date(BASE - 60_000) };

async function os(method: string, path: string, body?: unknown, ndjson = false): Promise<unknown> {
  const response = await fetch(`${OPENSEARCH_URL}${path}`, {
    method,
    headers: { 'content-type': ndjson ? 'application/x-ndjson' : 'application/json' },
    body: body === undefined ? undefined : ndjson ? (body as string) : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

async function bulk(index: string, docs: Record<string, unknown>[]): Promise<void> {
  for (let i = 0; i < docs.length; i += 5000) {
    const lines = docs.slice(i, i + 5000).flatMap((d) => [JSON.stringify({ index: { _index: index } }), JSON.stringify(d)]).join('\n') + '\n';
    const result = (await os('POST', '/_bulk?refresh=true', lines, true)) as { errors?: boolean };
    if (result.errors) throw new Error('bulk indexing failed');
  }
}

const keyword = { type: 'keyword' };
const mapping = {
  properties: {
    traceId: keyword,
    spanId: keyword,
    parentSpanId: keyword,
    serviceName: keyword,
    name: keyword,
    startTime: { type: 'date_nanos' },
    endTime: { type: 'date_nanos' },
    attributes: {
      properties: {
        gen_ai: { properties: { operation: { properties: { name: keyword } }, conversation: { properties: { id: keyword } } } },
      },
    },
  },
};

const span = (traceId: string, spanId: string, ms: number, extra: Record<string, unknown> = {}, root = true) => ({
  traceId,
  spanId,
  parentSpanId: root ? '' : `${traceId}-root`,
  serviceName: 'svc',
  name: `invoke_agent ${spanId}`,
  startTime: iso(ms),
  endTime: iso(ms + 1),
  attributes: { 'gen_ai.operation.name': 'invoke_agent', ...extra },
});
const id = (prefix: string, n: number) => `${prefix}${String(n).padStart(5, '0')}`;

beforeAll(async () => {
  for (const index of [MANY, SESSIONS, SMALL]) await os('PUT', `/${index}`, { mappings: mapping });
  // 10005 one-span traces, newest last.
  await bulk(MANY, Array.from({ length: 10_005 }, (_, i) => span(id('t', i), `${id('t', i)}-root`, i * 10)));
  // An old session over 10000 spans in 100 traces, then a newer one.
  await bulk(SESSIONS, [
    ...Array.from({ length: 10_000 }, (_, i) =>
      span(id('old', Math.floor(i / 100)), `s${i}`, i, { 'gen_ai.conversation.id': 's-old' }, i % 100 === 0),
    ),
    span('new', 'new-root', 20_000, { 'gen_ai.conversation.id': 's-new' }),
    span('new', 'new-1', 20_001, { 'gen_ai.conversation.id': 's-new' }, false),
  ]);
  // Three traces of three spans; t1 and t2 are agent roots, t2 has a span after 00:10.
  await bulk(SMALL, [
    ...['a', 'b', 'c'].flatMap((t, i) => [0, 1, 2].map((n) => span(t, `${t}-${n === 0 ? 'root' : n}`, i * 100 + n, {}, n === 0))),
    span('r1', 'r1-root', 120_000),
    span('r2', 'r2-root', 60_000),
    span('r2', 'r2-late', 720_000, {}, false),
  ]);
}, 180_000);

afterAll(async () => {
  for (const index of [MANY, SESSIONS, SMALL]) await os('DELETE', `/${index}`).catch(() => {});
});

describe.each(['dsl', 'ppl'] as const)('the head of the order (%s)', (queryLanguage) => {
  const read = (index: string) => new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index, queryLanguage });

  it('IT-RET-047 a window with more matching traces than DSL aggregates: PPL pages it newest first, DSL throws clearly', async () => {
    const r = read(MANY);
    if (queryLanguage === 'dsl') {
      await expect(r.listTraces({ ...ALL_TIME, maxTraces: 3 })).rejects.toThrow(TOO_MANY_TRACES_MESSAGE);
      return;
    }
    expect((await r.listTraces({ ...ALL_TIME, maxTraces: 3 })).map((t) => t.traceId)).toEqual(['t10004', 't10003', 't10002']);
    expect((await r.listTraces({ ...ALL_TIME, maxTraces: 2, sort: { field: 'startTime', order: 'asc' } })).map((t) => t.traceId)).toEqual(['t00000', 't00001']);
  });

  it('IT-RET-048 a trace over the remaining span budget moves to the next page; a first trace over the whole budget is returned truncated', async () => {
    const window = { fromTime: ALL_TIME.fromTime, toTime: new Date(BASE + 1000) };
    // b does not fit what c leaves of the budget: the page ends before it, the next page reads it.
    const page = await read(SMALL).pageTraces({ ...window, maxSpans: 5 });
    expect(page.traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([['c', 3, undefined]]);
    const next = await read(SMALL).pageTraces({ ...window, maxSpans: 5, cursor: page.nextCursor });
    expect(next.traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([['b', 3, undefined]]);
    // A first trace over the whole budget: returned truncated.
    const big = await read(SMALL).pageTraces({ ...window, maxSpans: 2 });
    expect(big.traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([['c', 2, true]]);
    // An end range, read by start.
    const byEnd = await read(SMALL).listTraces({ timeField: 'endTime', fromTime: ALL_TIME.fromTime, toTime: new Date(BASE + 1000) });
    expect(byEnd.map((t) => t.traceId)).toEqual(['c', 'b', 'a']);
    const byEndAsc = await read(SMALL).listTraces({ timeField: 'endTime', fromTime: ALL_TIME.fromTime, toTime: new Date(BASE + 1000), sort: { field: 'startTime', order: 'asc' } });
    expect(byEndAsc.map((t) => t.traceId)).toEqual(['a', 'b', 'c']);
  });

  it('IT-RET-049 list sessions finds the newest session when every span carries the session id and the window holds more spans than one read', async () => {
    const sessions = await read(SESSIONS).listSessions({ ...ALL_TIME, maxSessions: 1 });
    expect(sessions.map((s) => [s.sessionId, s.traces.map((t) => t.traceId)])).toEqual([['s-new', ['new']]]);
  });

  it('IT-RET-053 cursor pages of traces and sessions on the real cluster; a cursor of another query or a malformed one is a clear error', async () => {
    const r = read(SMALL);
    const window = { fromTime: ALL_TIME.fromTime, toTime: new Date(BASE + 1000) };
    const first = await r.pageTraces({ ...window, pageSize: 2 });
    expect(first.traces.map((t) => t.traceId)).toEqual(['c', 'b']);
    const second = await r.pageTraces({ ...window, pageSize: 2, cursor: first.nextCursor });
    expect([second.traces.map((t) => t.traceId), second.nextCursor]).toEqual([['a'], undefined]);
    await expect(r.pageTraces({ ...window, pageSize: 2, isRoot: true, cursor: first.nextCursor })).rejects.toThrow('cursor does not match this query; start without a cursor');
    await expect(r.pageTraces({ ...window, cursor: 'nope' })).rejects.toThrow('cursor is not a valid page cursor');
    const sessions = read(SESSIONS);
    const page = await sessions.pageSessions({ ...ALL_TIME, pageSize: 1 });
    expect(page.sessions.map((s) => s.sessionId)).toEqual(['s-new']);
    const next = await sessions.pageSessions({ ...ALL_TIME, pageSize: 1, cursor: page.nextCursor });
    expect([next.sessions.map((s) => s.sessionId), next.nextCursor]).toEqual([['s-old'], undefined]);
    // Oldest end first: s-old's 10000 spans spend the span budget, so the page ends after it.
    const byEnd = await sessions.pageSessions({ ...ALL_TIME, sort: { field: 'endTime', order: 'asc' }, excludeTestRuns: false });
    expect([byEnd.sessions.map((s) => s.sessionId), byEnd.nextCursor !== undefined]).toEqual([['s-old'], true]);
    const rest = await sessions.pageSessions({ ...ALL_TIME, sort: { field: 'endTime', order: 'asc' }, excludeTestRuns: false, cursor: byEnd.nextCursor });
    expect(rest.sessions.map((s) => s.sessionId)).toEqual(['s-new']);
  });

  it('IT-RET-050 with a to time, roots are ordered by their newest span in the range', async () => {
    const roots = await read(SMALL).listRootSpans({ fromTime: new Date(BASE + 30_000), toTime: new Date(BASE + 600_000), maxResults: 2 });
    expect(roots.map((s) => s.traceId)).toEqual(['r1', 'r2']);
  });
});
