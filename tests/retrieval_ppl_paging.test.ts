// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * PPL keyset paging against a stub that serves span reads the way OpenSearch 3.10 does: at
 * most `cap` rows per query (plugins.query.size_limit), no cursor, rows sorted by the page key
 * (the start time cast to a string, to the nanosecond), then trace and span id.
 */

import { describe, expect, it } from 'vitest';
import { OpenSearchTraceRetriever } from '../src/retrieval.js';

type Row = [string, string, string]; // page key (PPL time), traceId, spanId

/** Field checks for these fields succeed; others fail as unmapped. */
const MAPPED = new Set(['startTime']);

function pplSpans(rows: Row[], cap: number, options: { repeatLast?: boolean } = {}) {
  const queries: string[] = [];
  let previousLast: Row | undefined;
  const request = async ({ body }: { body: { query: string } }) => {
    const { query } = body;
    queries.push(query);
    const check = /\| fields `([^`]+)` \| head 1$/.exec(query);
    if (check) {
      if (MAPPED.has(check[1])) return { body: { schema: [], datarows: [] } };
      throw Object.assign(new Error('Response Error'), {
        meta: { statusCode: 400, body: { error: { code: 'FIELD_NOT_FOUND', reason: `Field [${check[1]}] not found.` } } },
      });
    }
    const head = Number(/\| head (\d+)$/.exec(query)![1]);
    const after = /sdk_page_key > '([^']*)' or \(sdk_page_key = '[^']*' and \(traceId > '([^']*)' or \(traceId = '[^']*' and spanId > '([^']*)'\)\)\)/.exec(query);
    const sorted = [...rows].sort((a, b) => (a.join('\u0000') < b.join('\u0000') ? -1 : 1));
    const rest = after ? sorted.filter((r) => r.join('\u0000') > [after[1], after[2], after[3]].join('\u0000')) : sorted;
    let page = rest.slice(0, Math.min(head, cap));
    if (options.repeatLast && after && previousLast && page.length > 0) page = [previousLast, ...page].slice(0, Math.min(head, cap));
    if (page.length > 0) previousLast = page[page.length - 1];
    return {
      body: {
        schema: [
          { name: 'spanId', type: 'string' },
          { name: 'traceId', type: 'string' },
          { name: 'parentSpanId', type: 'string' },
          { name: 'startTime', type: 'timestamp' },
          { name: 'sdk_page_key', type: 'string' },
        ],
        datarows: page.map(([key, traceId, spanId]) => [spanId, traceId, '', key, key]),
      },
    };
  };
  return { request, queries, reads: () => queries.filter((q) => !q.includes('| fields `')) };
}

/** 30 spans of one trace; 12 of them start in the same millisecond, with different nanoseconds. */
const ROWS: Row[] = [
  ...Array.from({ length: 12 }, (_, i): Row => [`2026-01-01 00:00:00.123${String(i * 7).padStart(6, '0')}`.replace(/0+$/, ''), 't', `same-ms-${String(i).padStart(2, '0')}`]),
  ...Array.from({ length: 18 }, (_, i): Row => [`2026-01-01 00:00:0${1 + Math.floor(i / 6)}.5`, 't', `later-${String(i).padStart(2, '0')}`]),
];

const retriever = (stub: ReturnType<typeof pplSpans>, pageSize?: number) =>
  new OpenSearchTraceRetriever({ client: { transport: { request: stub.request } }, pageSize });

describe('PPL keyset paging', () => {
  it('UT-RET-014 pages on startTime, traceId, spanId until a page is empty', async () => {
    const stub = pplSpans(ROWS, 1000);
    const spans = (await retriever(stub, 7).getTraces('t')).traces[0].spans;
    expect(spans).toHaveLength(30);
    // 30 rows in pages of 7, then an empty page.
    expect(stub.reads().map((q) => Number(/head (\d+)$/.exec(q)![1]))).toEqual([7, 7, 7, 7, 7, 7]);
    expect(stub.reads()[0]).toContain('| eval sdk_page_key = cast(startTime as string) | sort sdk_page_key, traceId, spanId');
    expect(stub.reads()[1]).toMatch(
      /\| where \(sdk_page_key > '.*' or \(sdk_page_key = '.*' and \(traceId > 't' or \(traceId = 't' and spanId > '.*'\)\)\)\) \| sort/,
    );
  });

  it('UT-RET-015 does not stop at a short page: the cluster row cap is not the end', async () => {
    const stub = pplSpans(ROWS, 4);
    const spans = (await retriever(stub).getTraces('t')).traces[0].spans;
    expect(spans.map((s) => s.spanId)).toEqual(ROWS.map((r) => r[2]));
    // Pages of the cap (4), asked for up to 1000 each, then an empty page.
    expect(stub.reads()).toHaveLength(Math.ceil(30 / 4) + 1);
    // The 12 spans of one millisecond come in nanosecond order, none skipped or repeated.
    expect(spans.slice(0, 12).map((s) => s.spanId)).toEqual(ROWS.slice(0, 12).map((r) => r[2]));
    expect(spans[1].startTime).toBe('2026-01-01T00:00:00.123000007Z');
  });

  it('UT-RET-016 stops at the caller limit, mid-page, and never asks past it (PPL)', async () => {
    const stub = pplSpans(ROWS, 4);
    const session = await retriever(stub, 1000).getTraces('t', 9);
    expect(session.traces[0].spans).toHaveLength(9);
    expect(session.truncated).toBe(true);
    // maxSpans + 1 = 10 rows: 4, 4, then 2.
    expect(stub.reads().map((q) => Number(/head (\d+)$/.exec(q)![1]))).toEqual([10, 6, 2]);
  });

  it('UT-RET-017 returns a span read twice across pages once (PPL)', async () => {
    const stub = pplSpans(ROWS, 5, { repeatLast: true });
    const spans = (await retriever(stub).getTraces('t')).traces[0].spans;
    expect(spans.map((s) => s.spanId)).toEqual(ROWS.map((r) => r[2]));
  });
});
