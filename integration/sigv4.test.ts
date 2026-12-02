// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * SigV4 end to end, with fake credentials: a local proxy checks the signature of every request
 * (aws4 as the reference signer) and answers 403 to a wrong one, else forwards it. In front of
 * the collector it checks register({ sigv4 }) exports; in front of OpenSearch it checks the
 * retriever's DSL and PPL reads.
 */

import { Client } from '@opensearch-project/opensearch';
import { AwsSigv4Signer } from '@opensearch-project/opensearch/aws';
import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { observe, Op, OpenSearchTraceRetriever, register, score } from '../src/index.js';
import { startSigV4Stub, type SigV4Stub } from '../tests/helpers/sigv4.js';
import { OPENSEARCH_URL, OTLP_HTTP_URL, resultsOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-sigv4');
const CREDS = { accessKeyId: 'AKIDINTEGRATION', secretAccessKey: 'integration-secret', sessionToken: 'integration-token' };

let osis: SigV4Stub;
let aos: SigV4Stub;
let aoss: SigV4Stub;
let provider: BasicTracerProvider;
const saved = { ...process.env };

beforeAll(async () => {
  // The SDK's default credential chain reads these.
  process.env.AWS_ACCESS_KEY_ID = CREDS.accessKeyId;
  process.env.AWS_SECRET_ACCESS_KEY = CREDS.secretAccessKey;
  process.env.AWS_SESSION_TOKEN = CREDS.sessionToken;
  process.env.AWS_REGION = 'us-west-2';
  delete process.env.AWS_DEFAULT_REGION;
  delete process.env.AWS_PROFILE;

  osis = await startSigV4Stub({ ...CREDS, region: 'us-west-2', service: 'osis' }, { upstream: OTLP_HTTP_URL });
  aos = await startSigV4Stub({ ...CREDS, region: 'us-west-2', service: 'es' }, { upstream: OPENSEARCH_URL });
  aoss = await startSigV4Stub({ ...CREDS, region: 'eu-central-1', service: 'aoss' }, { upstream: OPENSEARCH_URL });

  provider = (await register({
    endpoint: osis.url,
    sigv4: {},
    serviceName: SERVICE,
    agentName: 'signed_agent',
    autoInstrument: false,
  })) as unknown as BasicTracerProvider;

  const agent = observe({ name: 'signed_agent', op: Op.INVOKE_AGENT }, async (q: string) => `ok:${q}`);
  await agent('hello');
  const reader = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL });
  const [root] = await waitFor(() => (provider.forceFlush(), reader.listRootSpans({ services: [SERVICE] })), undefined, {
    what: 'the signed span',
  });
  score({ name: 'signed_score', value: 1, traceId: root.traceId, spanId: root.spanId });
  await provider.forceFlush();
  await waitFor(() => resultsOf(SERVICE), undefined, { what: 'the signed evaluation result' });
}, 120_000);

afterAll(async () => {
  await provider?.shutdown();
  await Promise.all([osis?.close(), aos?.close(), aoss?.close()]);
  process.env = saved;
});

describe('register({ sigv4 })', () => {
  it('IT-SIG-001 signs every trace and log export for osis, and they reach OpenSearch', () => {
    const paths = new Set(osis.received.map((r) => r.url));
    expect(paths).toEqual(new Set(['/v1/traces', '/v1/logs']));
    expect(osis.received.every((r) => r.problem === undefined)).toBe(true);
    expect(osis.received.every((r) => r.headers['x-amz-security-token'] === CREDS.sessionToken)).toBe(true);
  });
});

describe('OpenSearchTraceRetriever with SigV4', () => {
  it.each(['dsl', 'ppl'] as const)("IT-SIG-002 auth: 'awsSigV4' signs %s reads for es, with the default chain", async (queryLanguage) => {
    const retriever = new OpenSearchTraceRetriever({ host: aos.url, auth: 'awsSigV4', queryLanguage });
    const [root] = await retriever.listRootSpans({ services: [SERVICE] });
    expect(root.agentName).toBe('signed_agent');
    expect((await retriever.getTraces(root.traceId)).traces).toHaveLength(1);
    expect([...(await retriever.findEvaluatedTraceIds([root.traceId]))]).toEqual([root.traceId]);
    expect(aos.received.length).toBeGreaterThan(0);
    expect(aos.received.every((r) => r.problem === undefined)).toBe(true);
  });

  it.each(['dsl', 'ppl'] as const)("IT-SIG-008 signs %s reads with the client library's own SigV4 signer", async (queryLanguage) => {
    const before = aos.received.length;
    const client = new Client({
      ...AwsSigv4Signer({ region: 'us-west-2', service: 'es', getCredentials: async () => CREDS }),
      node: aos.url,
    });
    const retriever = new OpenSearchTraceRetriever({ client, queryLanguage });
    const [root] = await retriever.listRootSpans({ services: [SERVICE] });
    expect((await retriever.getTraces(root.traceId)).traces.map((t) => t.traceId)).toEqual([root.traceId]);
    expect([...(await retriever.findEvaluatedTraceIds([root.traceId, '0123456789abcdef0123456789abcdef']))]).toEqual([root.traceId]);
    const reads = aos.received.slice(before);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((r) => r.problem === undefined)).toBe(true);
  });

  it('IT-SIG-003 signs for aoss with explicit region, service and credentials', async () => {
    const retriever = new OpenSearchTraceRetriever({
      host: aoss.url,
      auth: { type: 'awsSigV4', region: 'eu-central-1', service: 'aoss', credentials: CREDS },
      requestTimeout: 20_000,
      maxRetries: 1,
    });
    expect(await retriever.listRootSpans({ services: [SERVICE] })).toHaveLength(1);
    expect(aoss.received.every((r) => r.problem === undefined && /\/aoss\/aws4_request/.test(String(r.headers['authorization'])))).toBe(true);
  });

  it('IT-SIG-004 is rejected when signed with other credentials', async () => {
    const before = aos.received.length;
    const retriever = new OpenSearchTraceRetriever({
      host: aos.url,
      auth: { type: 'awsSigV4', region: 'us-west-2', credentials: { ...CREDS, secretAccessKey: 'wrong' } },
      maxRetries: 0,
    });
    await expect(retriever.listRootSpans()).rejects.toMatchObject({ meta: { statusCode: 403 } });
    expect(aos.received[before].problem).toBe('signature does not match the request');
  });

  it('IT-SIG-009 an unsigned client is rejected by the signing proxy', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: aos.url, maxRetries: 0 });
    await expect(retriever.listRootSpans()).rejects.toMatchObject({ meta: { statusCode: 403 } });
  });
});
