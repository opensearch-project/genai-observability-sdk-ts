// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * List reads pick the head of their order on a real OpenSearch, in both languages, with more
 * traces (and spans) in the window than one aggregation or read returns; the span budget never
 * drops a trace silently; roots with a to time order alike in DSL and PPL. Indices are written
 * with the bulk API and deleted afterwards.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OpenSearchTraceRetriever } from '../src/index.js';
import { WALK_LIMITS } from '../src/retrieval.js';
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

  it('IT-RET-047 list traces returns the newest traces first with more traces in the window than one aggregation returns', async () => {
    const r = read(MANY);
    expect((await r.listTraces({ ...ALL_TIME, maxTraces: 3 })).map((t) => t.traceId)).toEqual(['t10004', 't10003', 't10002']);
    expect((await r.listTraces({ ...ALL_TIME, maxTraces: 2, sort: { field: 'startTime', order: 'asc' } })).map((t) => t.traceId)).toEqual(['t00000', 't00001']);
  });

  it('IT-RET-048 the span budget reads traces in result order; a cut trace is marked truncated and none is dropped silently', async () => {
    const traces = await read(SMALL).listTraces({ fromTime: ALL_TIME.fromTime, toTime: new Date(BASE + 1000), maxSpans: 5 });
    expect(traces.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([
      ['c', 3, undefined],
      ['b', 2, true],
    ]);
    // The budget ends exactly between traces: the next one is returned empty and marked.
    const exact = await read(SMALL).listTraces({ fromTime: ALL_TIME.fromTime, toTime: new Date(BASE + 1000), maxSpans: 3 });
    expect(exact.map((t) => [t.traceId, t.spans.length, t.truncated])).toEqual([
      ['c', 3, undefined],
      ['b', 0, true],
    ]);
    // An end range, read by start (the walk keeps the side of the range every span keeps).
    const byEnd = await read(SMALL).listTraces({ timeField: 'endTime', fromTime: ALL_TIME.fromTime, toTime: new Date(BASE + 1000) });
    expect(byEnd.map((t) => t.traceId)).toEqual(['c', 'b', 'a']);
    const byEndAsc = await read(SMALL).listTraces({ timeField: 'endTime', fromTime: ALL_TIME.fromTime, toTime: new Date(BASE + 1000), sort: { field: 'startTime', order: 'asc' } });
    expect(byEndAsc.map((t) => t.traceId)).toEqual(['a', 'b', 'c']);
  });

  it('IT-RET-049 list sessions finds the newest session when every span carries the session id and the window holds more spans than one read', async () => {
    const sessions = await read(SESSIONS).listSessions({ ...ALL_TIME, maxSessions: 1 });
    expect(sessions.map((s) => [s.sessionId, s.traces.map((t) => t.traceId)])).toEqual([['s-new', ['new']]]);
  });

  it('IT-RET-051 the walk takes the filters and the session id, every sort order, and stops at its cap marking the last result', async () => {
    const r = read(SESSIONS);
    expect((await r.listSessions({ ...ALL_TIME, sessionId: 's-old', maxSessions: 1 })).map((s) => s.sessionId)).toEqual(['s-old']);
    expect((await r.listTraces({ ...ALL_TIME, sessionId: 's-new' })).map((t) => t.traceId)).toEqual(['new']);
    expect((await r.listTraces({ ...ALL_TIME, sessionId: 's-new', sort: { field: 'startTime', order: 'asc' } })).map((t) => t.traceId)).toEqual(['new']);
    expect((await r.listTraces({ ...ALL_TIME, sessionId: 's-new', sort: { field: 'endTime', order: 'asc' } })).map((t) => t.traceId)).toEqual(['new']);
    expect((await r.listTraces({ ...ALL_TIME, timeField: 'endTime', maxTraces: 1, sort: { field: 'endTime', order: 'desc' } })).map((t) => t.traceId)).toEqual(['new']);
    const saved = { ...WALK_LIMITS };
    WALK_LIMITS.maxSpans = 50;
    try {
      // Oldest first reads every span: the cap is reached among the old traces.
      const capped = await r.listTraces({ ...ALL_TIME, maxTraces: 50, sort: { field: 'startTime', order: 'asc' } });
      expect(capped.at(-1)?.truncated).toBe(true);
      const sessions = await r.listSessions({ ...ALL_TIME, maxSessions: 5, sort: { field: 'startTime', order: 'asc' } });
      expect(sessions.at(-1)?.truncated).toBe(true);
      // At the cap with nothing found (the session's trace is the newest): a warning instead.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(await r.listTraces({ ...ALL_TIME, sessionId: 's-new', sort: { field: 'startTime', order: 'asc' } })).toEqual([]);
        expect(await r.listSessions({ ...ALL_TIME, sessionId: 's-new', sort: { field: 'startTime', order: 'asc' } })).toEqual([]);
        expect(warn.mock.calls.map((c) => String(c[0]).replace(/after \d+ spans \/ \d+ traces/, 'after N'))).toEqual([
          '[opensearch-genai-observability-sdk-ts] listTraces(): stopped after N without finishing; narrow the time range or add filters.',
          '[opensearch-genai-observability-sdk-ts] listSessions(): stopped after N without finishing; narrow the time range or add filters.',
        ]);
      } finally {
        warn.mockRestore();
      }
    } finally {
      Object.assign(WALK_LIMITS, saved);
    }
  });

  it('IT-RET-050 with a to time, roots are ordered by their newest span in the range', async () => {
    const roots = await read(SMALL).listRootSpans({ fromTime: new Date(BASE + 30_000), toTime: new Date(BASE + 600_000), maxResults: 2 });
    expect(roots.map((s) => s.traceId)).toEqual(['r1', 'r2']);
  });
});
