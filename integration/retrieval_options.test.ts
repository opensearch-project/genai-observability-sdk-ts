// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * OpenSearchTraceRetriever options against the real OpenSearch: a client passed as is,
 * clientOptions, timeouts, messages carried in span events, conversation ids written by older
 * SDK versions, and the option checks.
 */

import { Client } from '@opensearch-project/opensearch';
import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { trace } from '@opentelemetry/api';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { enrich, observe, Op, OpenSearchTraceRetriever, register } from '../src/index.js';
import { optionalModules, sigV4ServiceForHost } from '../src/retrieval.js';
import { OPENSEARCH_URL, OTLP_HTTP_URL, spansOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-retrieval-options');
const LEGACY_CONVERSATION = unique('legacy-conv');
let provider: BasicTracerProvider;

beforeAll(async () => {
  provider = (await register({ endpoint: OTLP_HTTP_URL, serviceName: SERVICE, autoInstrument: false })) as unknown as BasicTracerProvider;
  // Messages as span events (older GenAI conventions), and an older conversation attribute.
  const agent = observe({ name: 'event_agent', op: Op.INVOKE_AGENT }, async () => {
    const span = trace.getActiveSpan()!;
    span.addEvent('gen_ai.client.inference.operation.details', {
      'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: 'from an event' }] }]),
      'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', content: 'event reply' }]),
    });
    enrich({ conversation_id: LEGACY_CONVERSATION });
    return 'done';
  });
  await agent();
  // Message attributes in the shapes instrumentations write: one object, simple content,
  // parts without text, null items, an empty string.
  const odd = observe({ name: 'odd_agent', op: Op.INVOKE_AGENT }, async () => {
    enrich({
      inputMessages: { role: 'system', content: 'be brief' },
      outputMessages: '',
      'gen_ai.tool.call.arguments': '{"city":"oslo"}',
    });
    trace.getActiveSpan()!.addEvent('gen_ai.choice', {
      'gen_ai.output.messages': JSON.stringify([null, 'x', { role: 'assistant', parts: [{ type: 'image' }] }, { parts: [{ type: 'text' }] }]),
    });
    return 'odd';
  });
  await odd();
  await provider.forceFlush();
  await waitFor(() => spansOf(SERVICE), (s) => s.length >= 2, { what: 'the agent spans' });
}, 120_000);

afterAll(async () => {
  await provider?.shutdown();
});

describe.each(['dsl', 'ppl'] as const)('span events and older attributes (%s)', (queryLanguage) => {
  it('reads messages from span events', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage });
    const [root] = await retriever.listRootSpans({ services: [SERVICE], agentName: 'event_agent' });
    expect(root.inputMessages).toEqual([{ role: 'user', content: 'from an event' }]);
    expect(root.outputMessages).toEqual([{ role: 'assistant', content: 'event reply' }]);
  });

  it('parses the message shapes instrumentations write', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage });
    const [root] = await retriever.listRootSpans({ services: [SERVICE], agentName: 'odd_agent' });
    expect(root.inputMessages).toEqual([{ role: 'system', content: 'be brief' }]);
    expect(root.outputMessages).toEqual([{ role: 'unknown', content: '' }]);
    expect(root.toolCallArguments).toBe('{"city":"oslo"}');
  });

  it('finds a conversation by the attribute older SDK versions wrote', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage });
    const session = await retriever.getTraces(LEGACY_CONVERSATION);
    expect(session.traces).toHaveLength(1);
    expect(session.traces[0].spans[0].name).toBe('invoke_agent event_agent');
  });
});

describe('client options', () => {
  it('uses a client passed as is, for DSL and PPL', async () => {
    const client = new Client({ node: OPENSEARCH_URL });
    for (const queryLanguage of ['dsl', 'ppl'] as const) {
      const retriever = new OpenSearchTraceRetriever({ client, queryLanguage });
      expect(await retriever.listRootSpans({ services: [SERVICE] })).toHaveLength(2);
    }
  });

  it('passes clientOptions, requestTimeout, maxRetries and basic auth to the client it builds', async () => {
    const retriever = new OpenSearchTraceRetriever({
      host: OPENSEARCH_URL,
      // The security plugin is off here, so the credentials are not checked.
      auth: { username: 'reader', password: 'unused' },
      verifyCerts: false,
      requestTimeout: 15_000,
      maxRetries: 2,
      clientOptions: { compression: 'gzip', name: 'it-reader' },
    });
    expect(await retriever.listRootSpans({ services: [SERVICE] })).toHaveLength(2);
  });

  it('times out with a tiny requestTimeout', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, requestTimeout: 1, maxRetries: 0 });
    await expect(retriever.listRootSpans({ services: [SERVICE] })).rejects.toThrow(/timed out/i);
  });

  it('rejects invalid options before connecting', () => {
    const client = new Client({ node: OPENSEARCH_URL });
    expect(() => new OpenSearchTraceRetriever({ client, maxRetries: 1 })).toThrow(/uses the client as is/);
    expect(() => new OpenSearchTraceRetriever({ client: 5 })).toThrow(/client must be/);
    expect(() => new OpenSearchTraceRetriever({ requestTimeout: 0 })).toThrow(/requestTimeout must be/);
    expect(() => new OpenSearchTraceRetriever({ maxRetries: -1 })).toThrow(/maxRetries must be/);
    expect(() => new OpenSearchTraceRetriever({ clientOptions: { node: 'x' } })).toThrow(/clientOptions cannot set node/);
    expect(() => new OpenSearchTraceRetriever({ clientOptions: 'x' as never })).toThrow(/clientOptions must be an object/);
    expect(() => new OpenSearchTraceRetriever({ queryLanguage: 'sql' as never })).toThrow(/queryLanguage/);
    expect(() => new OpenSearchTraceRetriever({ auth: { type: 'iam' } as never })).toThrow(/auth.type/);
    expect(() => new OpenSearchTraceRetriever({ auth: { type: 'awsSigV4', region: 'r', service: 'x' as never } })).toThrow(/auth.service/);
    expect(() => new OpenSearchTraceRetriever({ auth: 42 as never })).toThrow(/auth must be/);
    vi.stubEnv('AWS_REGION', '');
    vi.stubEnv('AWS_DEFAULT_REGION', '');
    try {
      expect(() => new OpenSearchTraceRetriever({ auth: 'awsSigV4' })).toThrow(/No AWS region found/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('explains missing optional packages', async () => {
    const real = { ...optionalModules };
    try {
      optionalModules.opensearch = () => Promise.reject(new Error('Cannot find package'));
      await expect(new OpenSearchTraceRetriever({ host: OPENSEARCH_URL }).listRootSpans()).rejects.toThrow(
        /npm install @opensearch-project\/opensearch/,
      );
      Object.assign(optionalModules, real);
      optionalModules.credentialProviders = () => Promise.reject(new Error('Cannot find package'));
      await expect(
        new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, auth: { type: 'awsSigV4', region: 'us-east-1' } }).listRootSpans(),
      ).rejects.toThrow(/credential-providers' is required/);
      Object.assign(optionalModules, real);
      optionalModules.opensearchAws = async () => ({
        default: (await real.opensearchAws()) as Record<string, unknown>,
      });
      const signed = new OpenSearchTraceRetriever({
        host: OPENSEARCH_URL,
        auth: { type: 'awsSigV4', region: 'us-east-1', credentials: async () => ({ accessKeyId: 'AKID', secretAccessKey: 's' }) },
      });
      // The cluster does not check signatures: a signed read works too.
      expect(await signed.listRootSpans({ services: [SERVICE] })).toHaveLength(2);
    } finally {
      Object.assign(optionalModules, real);
    }
  });
});

describe('PPL field checks', () => {
  it('remember mapped fields, and check unmapped ones again after a minute', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage: 'ppl' });
    await retriever.listRootSpans({ services: [SERVICE], agentName: 'event_agent' });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 120_000);
      expect(await retriever.listRootSpans({ services: [SERVICE], agentName: 'event_agent' })).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('other indices', () => {
  it.each(['dsl', 'ppl'] as const)('the logs index has no agent roots, traces or evaluated spans (%s)', async (queryLanguage) => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: 'logs-otel-v1*', evaluationIndex: 'otel-v1-apm-span-*', queryLanguage });
    vi.spyOn(console, 'info').mockImplementationOnce(() => {});
    expect(await retriever.listRootSpans()).toEqual([]);
    expect((await retriever.getTraces('0123456789abcdef0123456789abcdef')).traces).toEqual([]);
    expect((await retriever.findEvaluatedTraceIds(['0123456789abcdef0123456789abcdef'])).size).toBe(0);
  });

  it('infers the SigV4 service from the host', () => {
    expect(sigV4ServiceForHost('https://abc.us-east-1.aoss.amazonaws.com')).toBe('aoss');
    expect(sigV4ServiceForHost('search-d.us-east-1.es.amazonaws.com')).toBe('es');
  });
});
