// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Span indices that a custom pipeline wrote, in shapes the Data Prepper template does not
 * produce: only the root marker (no operation names), only operation names (no agent names),
 * and snake_case ids. Indices are written with the bulk API and deleted afterwards.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OpenSearchTraceRetriever } from '../src/index.js';
import { OPENSEARCH_URL, unique } from './helpers.js';

const MARKER_ONLY = unique('it-custom-marker');
const OPS_ONLY = unique('it-custom-ops');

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
  const lines = docs.flatMap((d) => [JSON.stringify({ index: { _index: index } }), JSON.stringify(d)]).join('\n') + '\n';
  await os('POST', '/_bulk?refresh=true', lines, true);
}

const keywordIds = {
  properties: {
    traceId: { type: 'keyword' },
    span_id: { type: 'keyword' },
    spanId: { type: 'keyword' },
    parentSpanId: { type: 'keyword' },
    parent_span_id: { type: 'keyword' },
    startTime: { type: 'date_nanos' },
  },
};

beforeAll(async () => {
  await os('PUT', `/${MARKER_ONLY}`, { mappings: keywordIds });
  await os('PUT', `/${OPS_ONLY}`, { mappings: keywordIds });
  // snake_case ids and end time, no name, no parentSpanId: listed by the marker alone.
  await bulk(MARKER_ONLY, [
    {
      traceId: 'a'.repeat(32),
      span_id: 'b'.repeat(16),
      parent_span_id: 'c'.repeat(16),
      startTime: '2026-01-01T00:00:00.5Z',
      end_time: '2026-01-01T00:00:01Z',
      attributes: { 'derived.gen_ai.is_root': true },
    },
  ]);
  await bulk(OPS_ONLY, [
    {
      traceId: 'd'.repeat(32),
      spanId: 'e'.repeat(16),
      parentSpanId: '',
      name: 'invoke_agent custom',
      startTime: '2026-01-01T00:00:00Z',
      attributes: { 'gen_ai.operation.name': 'invoke_agent' },
    },
  ]);
}, 60_000);

afterAll(async () => {
  await Promise.all([os('DELETE', `/${MARKER_ONLY}`), os('DELETE', `/${OPS_ONLY}`)]);
});

describe.each(['dsl', 'ppl'] as const)('custom span indices (%s)', (queryLanguage) => {
  it('lists a marked span of an index without operation names, read from snake_case fields', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: MARKER_ONLY, queryLanguage });
    const [root] = await retriever.listRootSpans();
    expect(root).toMatchObject({
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      parentSpanId: 'c'.repeat(16),
      endTime: '2026-01-01T00:00:01Z',
      name: '',
      operationName: '',
    });
  });

  it('lists parentless agent operations of an index without the marker, and no agent filter matches', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: OPS_ONLY, queryLanguage });
    const [root] = await retriever.listRootSpans({ excludeTestRuns: false });
    expect(root.name).toBe('invoke_agent custom');
    // The index maps no agent name: nothing has it.
    vi.spyOn(console, 'info').mockImplementationOnce(() => {});
    expect(await retriever.listRootSpans({ agentName: 'custom' })).toEqual([]);
  });

  it('an index that maps no serviceName has no roots of a service (needs a scenario id)', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: OPS_ONLY, queryLanguage });
    vi.spyOn(console, 'info').mockImplementationOnce(() => {});
    expect(await retriever.listRootSpans({ services: ['svc'], excludeTestRuns: false })).toEqual([]);
    // Blank names only: no service filter.
    expect(await retriever.listRootSpans({ services: [' ', ''], excludeTestRuns: false })).toHaveLength(1);
  });
});
