// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Server behaviour the reads rely on, pinned on a real OpenSearch in both query languages: how PPL
 * unescapes the SDK's string literals, `cast(<time> as string)` of fractions that end in zeros,
 * float literals in attribute filters, and DSL `min`/`max` on `date_nanos` when paging traces.
 * Each index is written with the bulk API and deleted afterwards.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenSearchTraceRetriever, type PageTracesOptions } from '../src/index.js';
import { OPENSEARCH_URL, unique } from './helpers.js';

const DAY = '2026-03-01T10:00:0';
const at = (seconds: string) => new Date(`${DAY}${seconds}Z`);
const WINDOW = { fromTime: at('0'), toTime: at('9.999') };
const keyword = { type: 'keyword' };

async function os(method: string, path: string, body?: unknown, ndjson = false): Promise<unknown> {
  const response = await fetch(`${OPENSEARCH_URL}${path}`, {
    method,
    headers: { 'content-type': ndjson ? 'application/x-ndjson' : 'application/json' },
    body: body === undefined ? undefined : ndjson ? (body as string) : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

/** A span from `start` to `end` (seconds after 10:00:00 on 2026-03-01, up to 9 decimals). */
const span = (traceId: string, spanId: string, start: string, end: string, attributes: Record<string, unknown> = {}, parent = '') => ({
  traceId,
  spanId,
  parentSpanId: parent,
  serviceName: 'server-svc',
  name: 'invoke_agent planner',
  startTime: `${DAY}${start}Z`,
  endTime: `${DAY}${end}Z`,
  durationInNanos: 1_000_000,
  status: { code: 0 },
  attributes,
});

const indices: string[] = [];

/** An index of its own with the span mapping (strings as keywords), holding `docs`. */
async function own(docs: Record<string, unknown>[], attributes: Record<string, unknown> = {}): Promise<string> {
  const index = unique('it-server');
  indices.push(index);
  await os('PUT', `/${index}`, {
    mappings: {
      dynamic_templates: [{ strings: { match_mapping_type: 'string', mapping: keyword } }],
      properties: {
        traceId: keyword,
        spanId: keyword,
        parentSpanId: keyword,
        serviceName: keyword,
        name: keyword,
        startTime: { type: 'date_nanos' },
        endTime: { type: 'date_nanos' },
        durationInNanos: { type: 'long' },
        status: { properties: { code: { type: 'integer' } } },
        attributes: { properties: attributes },
      },
    },
  });
  const lines = docs.flatMap((d) => [JSON.stringify({ index: { _index: index } }), JSON.stringify(d)]).join('\n') + '\n';
  const result = (await os('POST', '/_bulk?refresh=true', lines, true)) as { errors?: boolean };
  if (result.errors) throw new Error('bulk indexing failed');
  return index;
}

// A quote, a doubled quote, a backslash before a quote, before a letter and at the end.
const SESSION = "s'1\\2";
const AGENT = "it's \\agent\\'";
const TRACE = "t''\\n\\";
const VALUE = 'v\\\'"w\\\\';

const tricky = (traceId: string, spanId: string, change: (v: string) => string) =>
  span(change(traceId), spanId, '1', '2', {
    'gen_ai.operation.name': 'invoke_agent',
    'gen_ai.conversation.id': change(SESSION),
    'gen_ai.agent.name': change(AGENT),
    'it.text': change(VALUE),
  });

const FLOATS: Record<string, number> = { f15: 1.5, f7: 1e-7, f16: 1e16, f21: 1e21 };

/** A root from `start` to `end` and a child inside it: the trace's earliest start and latest end are the root's. */
const startTrace = (traceId: string, start: string, end: string) => [
  span(traceId, `${traceId}-r`, start, end),
  span(traceId, `${traceId}-c`, '2.5', '3', {}, `${traceId}-r`),
];
const NANO_TRACES = ['m-a', 'm-b', 'n-a', 'n-b', 'n-c', 'n-d', 'n-e', 'n-f'];

let escaped = '';
let zeros = '';
let floats = '';
let nanos = '';

beforeAll(async () => {
  // Decoys: the same values without their backslashes, and with them doubled (as the literal
  // would be read if the server did not unescape it).
  escaped = await own([
    tricky(TRACE, 'q1', (v) => v),
    tricky(`${TRACE}-lost`, 'q2', (v) => v.replace(/\\/g, '')),
    tricky(`${TRACE}-kept`, 'q3', (v) => v.replace(/\\/g, '\\\\')),
  ]);
  // One trace per span: z0 on the whole millisecond, z5 and z51 within it, their fractions ending in zeros.
  zeros = await own([span('z0', 'z0', '1.000', '3'), span('z5', 'z5', '1.000500', '3'), span('z51', 'z51', '1.000510', '3')]);
  floats = await own(
    Object.entries(FLOATS).map(([name, value]) => span(name, name, '1', '2', { 'it.number': value })),
    { it: { properties: { number: { type: 'double' } } } },
  );
  // Six traces starting (and ending) within one millisecond, their ids in the reverse order of
  // their starts, and two at the next millisecond.
  nanos = await own([
    ...['n-f', 'n-e', 'n-d', 'n-c', 'n-b', 'n-a'].flatMap((id, i) => startTrace(id, `2.000${i + 1}00`, `4.000${i + 1}00`)),
    ...startTrace('m-b', '2.001', '4.001'),
    ...startTrace('m-a', '2.001', '4.001'),
  ]);
}, 120_000);

afterAll(async () => {
  for (const index of indices) await os('DELETE', `/${index}`).catch(() => {});
});

const ids = (spans: Array<{ spanId: string }>) => spans.map((s) => s.spanId);

async function everyPage(r: OpenSearchTraceRetriever, options: PageTracesOptions): Promise<string[]> {
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await r.pageTraces({ ...options, cursor });
    seen.push(...page.traces.map((t) => t.traceId));
    cursor = page.nextCursor;
  } while (cursor);
  return seen;
}

describe.each(['dsl', 'ppl'] as const)('server behaviour (%s)', (queryLanguage) => {
  const read = (index: string, pageSize?: number) =>
    new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index, queryLanguage, ...(pageSize ? { pageSize } : {}) });

  it('IT-RET-058 quotes and backslashes in ids, the agent name and an attribute value read back exactly', async () => {
    const r = read(escaped);
    const session = await r.getSession(SESSION);
    expect(session?.traces.map((t) => [t.traceId, ids(t.spans)])).toEqual([[TRACE, ['q1']]]);
    expect(ids((await r.getTrace(TRACE))?.spans ?? [])).toEqual(['q1']);
    expect(ids(await r.listSpans({ ...WINDOW, agentName: AGENT }))).toEqual(['q1']);
    expect(ids(await r.listSpans({ ...WINDOW, attributes: { 'it.text': VALUE } }))).toEqual(['q1']);
    expect((await r.listSpans({ ...WINDOW, traceIds: TRACE })).map((s) => s.agentName)).toEqual([AGENT]);
  });

  it('IT-RET-059 starts whose fractions end in zeros: bounds at each millisecond edge, and pages keyed by them', async () => {
    const r = read(zeros, 1);
    const spans = async (start: string, end: string, desc = false) =>
      ids(await r.listSpans({ fromTime: at(start), toTime: at(end), ...(desc ? { sort: { field: 'startTime', order: 'desc' } } : {}) }));
    // Date bounds are whole milliseconds: from inclusive, to exclusive.
    expect(await spans('1', '1.001')).toEqual(['z0', 'z5', 'z51']);
    expect(await spans('1', '1.001', true)).toEqual(['z51', 'z5', 'z0']);
    expect(await spans('1.001', '2')).toEqual([]);
    expect(await spans('0', '1')).toEqual([]);
    expect(await r.getTrace('z5', { fromTime: at('1') })).toBeDefined();
    expect(await r.getTrace('z5', { fromTime: at('1.001') })).toBeUndefined();
    // Pages of one, keyed by those starts.
    expect(await everyPage(r, { ...WINDOW, pageSize: 1 })).toEqual(['z51', 'z5', 'z0']);
    expect(await everyPage(r, { ...WINDOW, pageSize: 1, sort: { field: 'startTime', order: 'asc' } })).toEqual(['z0', 'z5', 'z51']);
  });

  it('IT-RET-060 float attribute filters match their span and no other', async () => {
    const r = read(floats);
    const matching = async (value: number) => ids(await r.listSpans({ ...WINDOW, attributes: { 'it.number': value } }));
    for (const [name, value] of Object.entries(FLOATS)) expect(await matching(value), String(value)).toEqual([name]);
    expect(await matching(2.5)).toEqual([]);
    expect(await matching(1e-8)).toEqual([]);
  });
});

describe('trace pages within one millisecond', () => {
  const sorts: Array<PageTracesOptions['sort']> = [
    undefined,
    { field: 'startTime', order: 'asc' },
    { field: 'endTime', order: 'desc' },
    { field: 'endTime', order: 'asc' },
  ];
  const cases = [1, 4].flatMap((pageSize) => sorts.map((sort) => ({ pageSize, sort })));

  it.each(cases)('IT-RET-061 page size $pageSize, sort $sort: each trace once, DSL in the PPL order', async ({ pageSize, sort }) => {
    const orders: Record<string, string[]> = {};
    for (const queryLanguage of ['dsl', 'ppl'] as const) {
      const r = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: nanos, queryLanguage });
      orders[queryLanguage] = await everyPage(r, { ...WINDOW, pageSize, ...(sort ? { sort } : {}) });
    }
    expect(orders.dsl).toEqual(orders.ppl);
    expect([...orders.dsl].sort()).toEqual(NANO_TRACES);
    // The two traces of the later millisecond come first newest first, last oldest first.
    const later = sort?.order === 'asc' ? orders.dsl.slice(-2) : orders.dsl.slice(0, 2);
    expect(later.sort()).toEqual(['m-a', 'm-b']);
  });
});
