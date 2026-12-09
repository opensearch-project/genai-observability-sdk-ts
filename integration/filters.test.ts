// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/** Every shared filter of the list reads against real span documents, in both query languages. */

import { SpanStatusCode, context, trace, type HrTime } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BasicTracerProvider } from '../src/provider.js';
import { SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenSearchTraceRetriever, type ListSpansOptions } from '../src/index.js';
import { OPENSEARCH_URL, OTLP_HTTP_URL, spansOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-filters');
const ENV = unique('env');
let provider: BasicTracerProvider;
let traceId = '';
const ids: Record<string, string> = {};

beforeAll(async () => {
  provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ 'service.name': SERVICE, 'deployment.environment.name': ENV }),
  });
  provider.addSpanProcessor(new SimpleSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${OTLP_HTTP_URL}/v1/traces` }) }));
  const tracer = provider.getTracer('it-filters');
  const base = Math.floor(Date.now() / 1000) - 30;
  const at = (ms: number): HrTime => [base + Math.floor(ms / 1000), (ms % 1000) * 1_000_000];
  const root = tracer.startSpan('invoke_agent filtered', {
    startTime: at(0),
    attributes: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'filter_agent', 'gen_ai.agent.version': 'v2', 'user.id': 'u-1' },
  });
  traceId = root.spanContext().traceId;
  ids.root = root.spanContext().spanId;
  const parent = trace.setSpan(context.active(), root);
  const chat = tracer.startSpan('chat m1', { startTime: at(10), attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'm1' } }, parent);
  chat.setStatus({ code: SpanStatusCode.ERROR, message: 'rate limited' });
  ids.chat = chat.spanContext().spanId;
  chat.end(at(60));
  const tool = tracer.startSpan('execute_tool lookup', { startTime: at(70), attributes: { 'gen_ai.operation.name': 'execute_tool', retries: 3, cached: true } }, parent);
  ids.tool = tool.spanContext().spanId;
  tool.end(at(72));
  root.end(at(100));
  await provider.forceFlush();
  await waitFor(() => spansOf(SERVICE), (s) => s.length >= 3, { what: 'the filtered spans' });
}, 120_000);

afterAll(async () => {
  await provider?.shutdown();
});

const read = (queryLanguage: 'dsl' | 'ppl') => new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage });
const names = async (r: OpenSearchTraceRetriever, filters: ListSpansOptions) =>
  (await r.listSpans({ services: SERVICE, ...filters })).map((s) => s.name);

describe.each(['dsl', 'ppl'] as const)('shared filters (%s)', (language) => {
  it('IT-RET-043 id, root, name and operation filters', async () => {
    const r = read(language);
    expect(await names(r, { traceIds: traceId })).toEqual(['invoke_agent filtered', 'chat m1', 'execute_tool lookup']);
    expect(await names(r, { spanIds: [ids.chat, ids.tool] })).toEqual(['chat m1', 'execute_tool lookup']);
    expect(await names(r, { parentSpanId: ids.root })).toEqual(['chat m1', 'execute_tool lookup']);
    expect(await names(r, { isRoot: true })).toEqual(['invoke_agent filtered']);
    expect(await names(r, { isRoot: false, name: 'execute_tool lookup' })).toEqual(['execute_tool lookup']);
    expect(await names(r, { operationName: ['chat', 'execute_tool'] })).toEqual(['chat m1', 'execute_tool lookup']);
  });

  it('IT-RET-044 error, duration, agent, version, model, environment, user and attribute filters', async () => {
    const r = read(language);
    expect(await names(r, { hasError: true })).toEqual(['chat m1']);
    expect(await names(r, { hasError: false })).toEqual(['invoke_agent filtered', 'execute_tool lookup']);
    expect(await names(r, { minDurationMs: 40, maxDurationMs: 60 })).toEqual(['chat m1']);
    expect(await names(r, { maxDurationMs: 5 })).toEqual(['execute_tool lookup']);
    expect(await names(r, { agentName: 'filter_agent', agentVersion: 'v2', userId: 'u-1' })).toEqual(['invoke_agent filtered']);
    // Data Prepper copies the model of a trace's LLM call onto its agent root span.
    expect(await names(r, { model: 'm1' })).toEqual(['invoke_agent filtered', 'chat m1']);
    expect(await names(r, { model: 'm1', isRoot: false })).toEqual(['chat m1']);
    expect(await names(r, { environment: ENV })).toHaveLength(3);
    expect(await names(r, { environment: 'other-env' })).toEqual([]);
    expect(await names(r, { attributes: { retries: 3, cached: true } })).toEqual(['execute_tool lookup']);
    expect(await names(r, { attributes: { 'gen_ai.request.model': 'm1', 'gen_ai.operation.name': 'chat' } })).toEqual(['chat m1']);
  });

  it('IT-RET-045 sort, and trace reads: a trace with one matching span is returned whole', async () => {
    const r = read(language);
    expect(await names(r, { sort: { field: 'endTime', order: 'desc' } })).toEqual(['invoke_agent filtered', 'execute_tool lookup', 'chat m1']);
    const traces = await r.listTraces({ services: SERVICE, model: 'm1' });
    expect(traces.map((t) => [t.traceId, t.spans.length])).toEqual([[traceId, 3]]);
    // All filters must match one span: no span is both the chat and the tool.
    expect(await r.listTraces({ services: SERVICE, model: 'm1', attributes: { retries: 3 } })).toEqual([]);
  });
});

describe('pplFilter', () => {
  it('IT-RET-046 a PPL expression is ANDed with the other filters in PPL, and rejected in DSL', async () => {
    expect(await names(read('ppl'), { pplFilter: 'where durationInNanos > 40000000' })).toEqual(['invoke_agent filtered', 'chat m1']);
    expect(await names(read('ppl'), { isRoot: false, pplFilter: "`name` like 'chat%'" })).toEqual(['chat m1']);
    await expect(read('ppl').listSpans({ pplFilter: 'true | head 1' })).rejects.toThrow(/outside quotes/);
    await expect(read('dsl').listSpans({ pplFilter: 'true' })).rejects.toThrow("pplFilter needs queryLanguage: 'ppl'");
  });
});

describe.each(['dsl', 'ppl'] as const)('filter and option checks (%s)', (language) => {
  it('IT-RET-042 invalid filters, sorts and time fields are rejected before any request', async () => {
    const r = read(language);
    await expect(r.listSpans({ name: 5 as never })).rejects.toThrow('name must be a string or a list of strings');
    await expect(r.listTraces({ isRoot: 'yes' as never })).rejects.toThrow('isRoot must be a boolean');
    await expect(r.listSpans({ minDurationMs: -1 })).rejects.toThrow(/minDurationMs must be a number/);
    await expect(r.listSessions({ minDurationMs: 9, maxDurationMs: 1 })).rejects.toThrow(/not be greater than/);
    await expect(r.listSpans({ attributes: [] as never })).rejects.toThrow(/attributes must be an object/);
    await expect(r.listSpans({ attributes: { a: {} } as never })).rejects.toThrow(/must be a string, number or boolean/);
    await expect(r.listTraces({ sort: { field: 'x', order: 'up' } as never })).rejects.toThrow(/sort must be/);
    await expect(r.listSpans({ timeField: 'x' as never })).rejects.toThrow(/timeField must be/);
    await expect(r.listRootSpans({ sessionId: 's' } as never)).rejects.toThrow(/sessionId is not a span filter/);
    await expect(r.listSpans({ excludeTestRuns: 'no' as never })).rejects.toThrow('excludeTestRuns must be a boolean');
  });

  it('IT-RET-045 list traces by end time ascending, and list sessions of a session id (none here)', async () => {
    const r = read(language);
    const traces = await r.listTraces({ services: SERVICE, sort: { field: 'endTime', order: 'asc' }, timeField: 'endTime' });
    expect(traces.map((t) => t.traceId)).toEqual([traceId]);
    expect(await r.listSessions({ services: SERVICE })).toEqual([]);
    expect(await r.listSessions({ services: SERVICE, sessionId: 'no-such-session' })).toEqual([]);
  });
});
