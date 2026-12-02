// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Span indices that a custom pipeline wrote, in shapes the Data Prepper template does not
 * produce: only the root marker (no operation names), only operation names (no agent names),
 * snake_case ids, and an index with service names and conversation ids but no marker, agent name
 * or test run field (with an evaluation index without evaluator names). Indices are written with
 * the bulk API and deleted afterwards.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OpenSearchTraceRetriever } from '../src/index.js';
import { OPENSEARCH_URL, unique } from './helpers.js';

/** The documents start on 2026-01-01: older than the 15-minute default window of list reads. */
const ALL_TIME = { startTime: new Date('2020-01-01T00:00:00Z') };
const MARKER_ONLY = unique('it-custom-marker');
const OPS_ONLY = unique('it-custom-ops');
/** A span index with service names and conversation ids but no marker, agent name or test run field. */
const PLAIN_SPANS = unique('it-custom-plain-spans');
/** An evaluation index with no evaluator or evaluation names. */
const PLAIN_EVALS = unique('it-custom-plain-evals');
const PLAIN_CONVERSATION = unique('plain-conv');
const PLAIN_AGENT_TRACE = 'f'.repeat(32);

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

const keyword = { type: 'keyword' };
const plainSpanMapping = {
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
  await os('PUT', `/${PLAIN_SPANS}`, { mappings: plainSpanMapping });
  // An agent trace (root and chat child) and a parentless chat span, which is no agent root.
  await bulk(PLAIN_SPANS, [
    {
      traceId: PLAIN_AGENT_TRACE,
      spanId: 'a'.repeat(16),
      parentSpanId: '',
      serviceName: 'plain-svc',
      name: 'invoke_agent legacy',
      startTime: '2026-01-01T00:00:00Z',
      endTime: '2026-01-01T00:00:01Z',
      attributes: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': PLAIN_CONVERSATION },
    },
    {
      traceId: PLAIN_AGENT_TRACE,
      spanId: 'b'.repeat(16),
      parentSpanId: 'a'.repeat(16),
      serviceName: 'plain-svc',
      name: 'chat model',
      startTime: '2026-01-01T00:00:00.5Z',
      endTime: '2026-01-01T00:00:00.9Z',
      attributes: { 'gen_ai.operation.name': 'chat' },
    },
    {
      traceId: '9'.repeat(32),
      spanId: 'c'.repeat(16),
      parentSpanId: '',
      serviceName: 'plain-svc',
      name: 'chat judge',
      startTime: '2026-01-01T00:00:10Z',
      endTime: '2026-01-01T00:00:11Z',
      attributes: { 'gen_ai.operation.name': 'chat' },
    },
  ]);
  await os('PUT', `/${PLAIN_EVALS}`, { mappings: { properties: { traceId: keyword, eventName: keyword } } });
  await bulk(PLAIN_EVALS, [{ traceId: PLAIN_AGENT_TRACE, eventName: 'gen_ai.evaluation.result' }]);
}, 60_000);

afterAll(async () => {
  await Promise.all([MARKER_ONLY, OPS_ONLY, PLAIN_SPANS, PLAIN_EVALS].map((index) => os('DELETE', `/${index}`)));
});

describe.each(['dsl', 'ppl'] as const)('custom span indices (%s)', (queryLanguage) => {
  it('IT-RET-029 lists a marked span of an index without operation names, read from snake_case fields', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: MARKER_ONLY, queryLanguage });
    const [root] = await retriever.listRootSpans(ALL_TIME);
    expect(root).toMatchObject({
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      parentSpanId: 'c'.repeat(16),
      endTime: '2026-01-01T00:00:01Z',
      name: '',
      operationName: '',
    });
  });

  it('IT-RET-020 lists parentless agent operations of an index without the marker or test run ids', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: OPS_ONLY, queryLanguage });
    const [root] = await retriever.listRootSpans({ ...ALL_TIME, excludeTestRuns: false });
    expect(root.name).toBe('invoke_agent custom');
    const plain = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: PLAIN_SPANS, queryLanguage });
    // The parentless chat span is no agent root; without test run ids, nothing is left out by default.
    const roots = await plain.listRootSpans(ALL_TIME);
    expect(roots.map((r) => [r.traceId, r.name])).toEqual([[PLAIN_AGENT_TRACE, 'invoke_agent legacy']]);
    expect(await plain.listRootSpans({ ...ALL_TIME, excludeTestRuns: false })).toHaveLength(1);
  });

  it('IT-RET-021 an agent name filter on an index without agent names matches nothing', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: OPS_ONLY, queryLanguage });
    // The index maps no agent name: nothing has it.
    vi.spyOn(console, 'info').mockImplementationOnce(() => {});
    expect(await retriever.listRootSpans({ ...ALL_TIME, agentName: 'custom' })).toEqual([]);
  });

  it('IT-RET-034 an index that maps no serviceName has no roots of a service; blank names are no filter', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: OPS_ONLY, queryLanguage });
    vi.spyOn(console, 'info').mockImplementationOnce(() => {});
    expect(await retriever.listRootSpans({ ...ALL_TIME, services: ['svc'], excludeTestRuns: false })).toEqual([]);
    // Blank names only: no service filter.
    expect(await retriever.listRootSpans({ ...ALL_TIME, services: [' ', ''], excludeTestRuns: false })).toHaveLength(1);
  });

  it('IT-RET-022 a service filter on a custom span index', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: PLAIN_SPANS, queryLanguage });
    expect(await retriever.listRootSpans({ ...ALL_TIME, services: ['plain-svc'] })).toHaveLength(1);
    expect(await retriever.listRootSpans({ ...ALL_TIME, services: ['other-svc'] })).toEqual([]);
  });

  it('IT-RET-023 a conversation lookup on a custom span index', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: PLAIN_SPANS, queryLanguage });
    const session = await retriever.getTraces(PLAIN_CONVERSATION);
    expect(session.traces.map((t) => t.traceId)).toEqual([PLAIN_AGENT_TRACE]);
    expect(session.traces[0].spans).toHaveLength(2);
  });

  it('IT-RET-024 an evaluator or evaluation name filter on results without those fields matches nothing', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: PLAIN_SPANS, evaluationIndex: PLAIN_EVALS, queryLanguage });
    expect([...(await retriever.findEvaluatedTraceIds([PLAIN_AGENT_TRACE]))]).toEqual([PLAIN_AGENT_TRACE]);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    expect((await retriever.findEvaluatedTraceIds([PLAIN_AGENT_TRACE], { evaluator: 'judge' })).size).toBe(0);
    expect((await retriever.findEvaluatedTraceIds([PLAIN_AGENT_TRACE], { evaluationName: 'x' })).size).toBe(0);
    vi.restoreAllMocks();
  });
});
