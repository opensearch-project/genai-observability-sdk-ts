// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/** register({ protocol: 'grpc' }) -> OTLP/gRPC -> Collector -> Data Prepper -> OpenSearch. */

import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { observe, Op, OpenSearchTraceRetriever, register, score } from '../src/index.js';
import { attrs, OPENSEARCH_URL, OTLP_GRPC_URL, resultsOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-grpc');
let provider: BasicTracerProvider;

beforeAll(async () => {
  provider = (await register({
    endpoint: OTLP_GRPC_URL,
    protocol: 'grpc',
    serviceName: SERVICE,
    agentName: 'grpc_agent',
    autoInstrument: false,
    headers: { 'X-Tenant': 'it' },
  })) as unknown as BasicTracerProvider;
}, 60_000);

afterAll(async () => {
  await provider?.shutdown();
});

describe('OTLP/gRPC', () => {
  it('IT-OTLP-001 exports spans and evaluation results', async () => {
    const agent = observe({ name: 'grpc_agent', op: Op.INVOKE_AGENT }, (q: string) => `ok:${q}`);
    agent('ping');
    await provider.forceFlush();
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL });
    const [root] = await waitFor(() => retriever.listRootSpans({ services: [SERVICE] }), undefined, { what: 'the gRPC span' });
    expect(root.agentName).toBe('grpc_agent');
    score({ name: 'grpc_score', value: 3, traceId: root.traceId, spanId: root.spanId, label: 'pass' });
    await provider.forceFlush();
    const [result] = await waitFor(() => resultsOf(SERVICE), undefined, { what: 'the gRPC result' });
    expect(attrs(result)).toMatchObject({ 'gen_ai.evaluation.score.value': 3, 'gen_ai.evaluation.score.label': 'pass' });
    expect(result['spanId']).toBe(root.spanId);
  });
});
