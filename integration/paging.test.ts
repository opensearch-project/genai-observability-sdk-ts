// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Paged reads against the real OpenSearch with `plugins.query.size_limit` lowered to 7, so a
 * PPL query returns 7 rows at most (silently, without a cursor): every read must page. A trace
 * has more spans than the cap, many of them in one millisecond. Also retryOnTimeout through a
 * proxy that is slow on the first request.
 */

import { createServer, request as httpRequest } from 'node:http';
import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { context, trace, type HrTime } from '@opentelemetry/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenSearchTraceRetriever, register, score, type SpanRecord } from '../src/index.js';
import { OPENSEARCH_URL, OTLP_HTTP_URL, resultsOf, spansOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-paging');
const CAP = 7;
const SPANS = 40;
const SAME_MS = 15;
const ROOTS = 10;
let provider: BasicTracerProvider;
let traceId = '';
/** Seconds of the paged trace's start (spans start at base + n ms). */
let base = 0;
const rootTraceIds: string[] = [];

async function setSizeLimit(value: number | null): Promise<void> {
  const response = await fetch(`${OPENSEARCH_URL}/_cluster/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ transient: { 'plugins.query.size_limit': value } }),
  });
  if (!response.ok) throw new Error(`size_limit: ${response.status} ${await response.text()}`);
}

const strip = (spans: SpanRecord[]) => spans.map(({ raw: _raw, ...rest }) => rest);

beforeAll(async () => {
  provider = (await register({
    endpoint: OTLP_HTTP_URL,
    serviceName: SERVICE,
    autoInstrument: false,
    setGlobal: false,
  })) as unknown as BasicTracerProvider;
  const tracer = provider.getTracer('it-paging');
  base = Math.floor(Date.now() / 1000) - 60;
  const at = (ms: number, ns = 0): HrTime => [base + Math.floor(ms / 1000), (ms % 1000) * 1_000_000 + ns];

  // One trace with SPANS spans; SAME_MS of them start in one millisecond, nanoseconds apart.
  const root = tracer.startSpan('invoke_agent paged', {
    startTime: at(0),
    attributes: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'paged' },
  });
  traceId = root.spanContext().traceId;
  const parent = trace.setSpan(trace.deleteSpan(context.active()), root);
  for (let i = 1; i < SPANS; i++) {
    const start = i <= SAME_MS ? at(5, i * 1000) : at(10 + i);
    tracer.startSpan(`execute_tool step-${i}`, { startTime: start, attributes: { 'gen_ai.operation.name': 'execute_tool' } }, parent).end(at(100));
  }
  root.end(at(200));
  // ROOTS more agent traces of the service, for listRootSpans and findEvaluatedTraceIds.
  for (let i = 0; i < ROOTS; i++) {
    const r = tracer.startSpan(`invoke_agent agent-${i}`, {
      startTime: at(1000 + i * 10),
      attributes: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'paged' },
    });
    rootTraceIds.push(r.spanContext().traceId);
    r.end(at(1005 + i * 10));
  }
  await provider.forceFlush();
  // score() goes to the global pipeline: register one for it.
  const global = (await register({ endpoint: OTLP_HTTP_URL, serviceName: SERVICE, autoInstrument: false })) as unknown as BasicTracerProvider;
  for (const id of rootTraceIds) score({ name: 'paged_score', value: 1, traceId: id });
  await global.forceFlush();
  await waitFor(() => spansOf(SERVICE), (s) => s.length >= SPANS + ROOTS, { what: 'the paged spans' });
  await waitFor(() => resultsOf(SERVICE), (r) => r.length >= ROOTS, { what: 'the paged results' });
  await setSizeLimit(CAP);
}, 120_000);

afterAll(async () => {
  await setSizeLimit(null);
  await provider?.shutdown();
});

const both = (options: { pageSize?: number } = {}) => ({
  dsl: new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage: 'dsl', ...options }),
  ppl: new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage: 'ppl', ...options }),
});

describe('paging under a lowered plugins.query.size_limit', () => {
  it('IT-RET-013 PPL pages past the row cap and reads what DSL reads, spans in one millisecond included', async () => {
    for (const pageSize of [undefined, 5]) {
      const { dsl, ppl } = both({ pageSize });
      const [a, b] = [await dsl.getTraces(traceId), await ppl.getTraces(traceId)];
      expect(a.traces[0].spans).toHaveLength(SPANS);
      expect(new Set(b.traces[0].spans.map((s) => s.spanId)).size).toBe(SPANS);
      expect(strip(b.traces[0].spans)).toEqual(strip(a.traces[0].spans));
      const sameMs = b.traces[0].spans.filter((s) => s.name.startsWith('execute_tool step-') && Number(s.name.split('-')[1]) <= SAME_MS);
      expect(sameMs.map((s) => s.name)).toEqual(Array.from({ length: SAME_MS }, (_, i) => `execute_tool step-${i + 1}`));
      const rootsA = await dsl.listRootSpans({ services: [SERVICE], maxResults: 50 });
      const rootsB = await ppl.listRootSpans({ services: [SERVICE], maxResults: 50 });
      expect(rootsB.map((r) => r.traceId)).toEqual(rootsA.map((r) => r.traceId));
      expect(rootsB).toHaveLength(ROOTS + 1);
      const ids = [...rootTraceIds, traceId];
      expect([...(await ppl.findEvaluatedTraceIds(ids))].sort()).toEqual([...rootTraceIds].sort());
      expect([...(await dsl.findEvaluatedTraceIds(ids))].sort()).toEqual([...rootTraceIds].sort());
    }
  });

  it('IT-RET-014 the caller limits cap paged reads in both languages', async () => {
    const { dsl, ppl } = both({ pageSize: 5 });
    for (const retriever of [dsl, ppl]) {
      const session = await retriever.getTraces(traceId, 12);
      expect(session.traces[0].spans).toHaveLength(12);
      expect(session.truncated).toBe(true);
      const roots = await retriever.listRootSpans({ services: [SERVICE], maxResults: 3 });
      expect(roots).toHaveLength(3);
    }
    const [a, b] = [await dsl.listRootSpans({ services: [SERVICE], maxResults: 3 }), await ppl.listRootSpans({ services: [SERVICE], maxResults: 3 })];
    expect(strip(b)).toEqual(strip(a));
    expect(strip((await ppl.getTraces(traceId, 12)).traces[0].spans)).toEqual(strip((await dsl.getTraces(traceId, 12)).traces[0].spans));
  });
});

describe('cursor pages under the lowered size_limit', () => {
  it.each([
    { field: 'startTime', order: 'desc' },
    { field: 'startTime', order: 'asc' },
    { field: 'endTime', order: 'desc' },
    { field: 'endTime', order: 'asc' },
  ] as const)('IT-RET-052 pages through more traces than the cluster size_limit, each once, PPL as DSL (%o)', async (sort) => {
    const pages = async (r: OpenSearchTraceRetriever) => {
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await r.pageTraces({ services: SERVICE, fromTime: new Date((base - 60) * 1000), sort, pageSize: 4, cursor });
        ids.push(...page.traces.map((t) => t.traceId));
        cursor = page.nextCursor;
      } while (cursor);
      return ids;
    };
    const { dsl, ppl } = both();
    const fromDsl = await pages(dsl);
    // The paged trace and the ROOTS agent traces: more than the size_limit of 7.
    expect(fromDsl).toHaveLength(ROOTS + 1);
    expect(new Set(fromDsl).size).toBe(ROOTS + 1);
    expect(await pages(ppl)).toEqual(fromDsl);
  });
});

describe('retryOnTimeout', () => {
  it('IT-RET-016 false fails at the first timeout; true retries it', async () => {
    let requests = 0;
    const target = new URL(OPENSEARCH_URL);
    const proxy = createServer((req, res) => {
      requests++;
      const forward = () => {
        const upstream = httpRequest(
          { host: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } },
          (r) => {
            res.writeHead(r.statusCode ?? 502, r.headers);
            r.pipe(res);
          },
        );
        req.pipe(upstream);
      };
      // The first request of each retriever is slow.
      if (requests === 1 || requests === 3) setTimeout(forward, 1500);
      else forward();
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const host = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    try {
      const noRetry = new OpenSearchTraceRetriever({ host, queryLanguage: 'dsl', requestTimeout: 500, maxRetries: 2, retryOnTimeout: false });
      await expect(noRetry.getTraces(traceId, 1)).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(requests).toBe(1);
      requests = 2;
      const retry = new OpenSearchTraceRetriever({ host, queryLanguage: 'dsl', requestTimeout: 500, maxRetries: 2 });
      expect((await retry.getTraces(traceId, 1)).traces).toHaveLength(1);
      expect(requests).toBeGreaterThanOrEqual(5);
      // A dropped connection is still retried with retryOnTimeout: false.
      const dropping = createServer((req, res) => {
        dropped++;
        if (dropped === 1) {
          req.socket.destroy();
          return;
        }
        const upstream = httpRequest(
          { host: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } },
          (r) => {
            res.writeHead(r.statusCode ?? 502, r.headers);
            r.pipe(res);
          },
        );
        req.pipe(upstream);
      });
      let dropped = 0;
      await new Promise<void>((resolve) => dropping.listen(0, '127.0.0.1', resolve));
      try {
        const port = (dropping.address() as { port: number }).port;
        const viaDrop = new OpenSearchTraceRetriever({ host: `http://127.0.0.1:${port}`, retryOnTimeout: false });
        expect((await viaDrop.getTraces(traceId, 1)).traces).toHaveLength(1);
        expect(dropped).toBeGreaterThan(1);
      } finally {
        await new Promise((resolve) => dropping.close(resolve));
      }
    } finally {
      await new Promise((resolve) => proxy.close(resolve));
    }
  });
});

describe('explicit reads under the lowered size_limit', () => {
  it('IT-RET-039 getTrace, listSpans and listTraces read the same in both languages; span bounds cut at the millisecond, list reads return traces whole', async () => {
    const ms = (n: number) => new Date(base * 1000 + n);
    for (const pageSize of [undefined, 5]) {
      const { dsl, ppl } = both({ pageSize });
      const [a, b] = [await dsl.getTrace(traceId), await ppl.getTrace(traceId)];
      expect(a?.spans).toHaveLength(SPANS);
      expect(strip(b!.spans)).toEqual(strip(a!.spans));
      // The SAME_MS spans start in millisecond 5, nanoseconds apart: [5 ms, 6 ms) has exactly them.
      for (const retriever of [dsl, ppl]) {
        const inMs = await retriever.listSpans({ traceIds: traceId, fromTime: ms(5), toTime: ms(6) });
        expect(inMs.map((s) => s.name)).toEqual(Array.from({ length: SAME_MS }, (_, i) => `execute_tool step-${i + 1}`));
        expect(await retriever.listSpans({ traceIds: traceId, fromTime: ms(1), toTime: ms(5) })).toEqual([]);
        // The root starts at 0 ms exactly: in [0, 1), not in [1, ...).
        expect((await retriever.listSpans({ traceIds: traceId, fromTime: ms(0), toTime: ms(1) })).map((s) => s.name)).toEqual(['invoke_agent paged']);
        // Trace reads match the whole trace by its start (0 ms) or end (200 ms) and never cut it.
        expect(await retriever.getTrace(traceId, { fromTime: ms(1) })).toBeUndefined();
        expect((await retriever.getTrace(traceId, { fromTime: ms(0), toTime: ms(1) }))?.spans).toHaveLength(SPANS);
        expect((await retriever.getTrace(traceId, { timeField: 'endTime', fromTime: ms(200), toTime: ms(201) }))?.spans).toHaveLength(SPANS);
        expect(await retriever.getTrace(traceId, { timeField: 'endTime', toTime: ms(200) })).toBeUndefined();
        const crossing = await retriever.listTraces({ traceIds: traceId, fromTime: ms(0), toTime: ms(1) });
        expect(crossing.map((t) => t.spans.length)).toEqual([SPANS]);
        // A trace with a span in the window is returned whole, whenever it starts.
        expect((await retriever.listTraces({ traceIds: traceId, fromTime: ms(1), toTime: ms(300) })).map((t) => t.spans.length)).toEqual([SPANS]);
        expect((await retriever.listSpans({ traceIds: traceId, fromTime: ms(0), maxResults: 12 }))).toHaveLength(12);
      }
      expect(strip(await ppl.listSpans({ services: [SERVICE], fromTime: ms(0), maxResults: 25 }))).toEqual(
        strip(await dsl.listSpans({ services: [SERVICE], fromTime: ms(0), maxResults: 25 })),
      );
    }
  });
});
