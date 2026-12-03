// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * OpenSearchTraceRetriever options against the real OpenSearch: a client passed as is,
 * clientOptions, timeouts, messages carried in span events, conversation ids written by older
 * SDK versions, and the option checks.
 */

import { createServer, request as httpRequest } from 'node:http';
import { Client } from '@opensearch-project/opensearch';
import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { context, trace } from '@opentelemetry/api';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { enrich, observe, Op, OpenSearchTraceRetriever, register } from '../src/index.js';
import { optionalModules, sigV4ServiceForHost } from '../src/retrieval.js';
import { OPENSEARCH_URL, OTLP_HTTP_URL, spansOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-retrieval-options');
const LEGACY_CONVERSATION = unique('legacy-conv');
/** A second service, for a trace whose marked span starts before its parentless root. */
const LATE_SERVICE = unique('it-late-root');
let lateProvider: BasicTracerProvider;
let lateRootSpanId = '';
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

  // A parentless agent root that starts after a marked span of its trace, at a whole second,
  // with message attributes that are not message JSON.
  lateProvider = (await register({
    endpoint: OTLP_HTTP_URL,
    serviceName: LATE_SERVICE,
    autoInstrument: false,
    setGlobal: false,
  })) as unknown as BasicTracerProvider;
  const tracer = lateProvider.getTracer('it-late');
  const second = Math.floor(Date.now() / 1000) * 1000;
  const root = tracer.startSpan('invoke_agent late', {
    startTime: new Date(second + 1000),
    attributes: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.input.messages': '', 'gen_ai.output.messages': 'not json' },
  });
  lateRootSpanId = root.spanContext().spanId;
  const marked = tracer.startSpan(
    'planner',
    { startTime: new Date(second), attributes: { 'derived.gen_ai.is_root': true } },
    trace.setSpan(context.active(), root),
  );
  marked.end(new Date(second + 500));
  root.end(new Date(second + 2000));
  await lateProvider.forceFlush();
  await waitFor(() => spansOf(LATE_SERVICE), (s) => s.length >= 2, { what: 'the late root spans' });
}, 120_000);

afterAll(async () => {
  await provider?.shutdown();
  await lateProvider?.shutdown();
});

describe.each(['dsl', 'ppl'] as const)('root picking and edge inputs (%s)', (queryLanguage) => {
  const retriever = () => new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage });

  it('IT-RET-019 lists a trace by its parentless agent root, also when a marked span started earlier', async () => {
    const [root] = await retriever().listRootSpans({ services: [LATE_SERVICE] });
    expect(root.spanId).toBe(lateRootSpanId);
    // A whole-second start time has no fraction.
    expect(root.startTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    // Message attributes that are empty or not JSON give no messages.
    expect(root.inputMessages).toEqual([]);
    expect(root.outputMessages).toEqual([]);
  });

  it('IT-RET-035 answers empty requests without a query', async () => {
    expect(await retriever().listRootSpans({ services: [LATE_SERVICE], maxResults: 0 })).toEqual([]);
    expect((await retriever().findEvaluatedTraceIds([])).size).toBe(0);
  });
});

describe.each(['dsl', 'ppl'] as const)('span events and older attributes (%s)', (queryLanguage) => {
  it('IT-RET-018 reads messages from span events', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage });
    const [root] = await retriever.listRootSpans({ services: [SERVICE], agentName: 'event_agent' });
    expect(root.inputMessages).toEqual([{ role: 'user', content: 'from an event' }]);
    expect(root.outputMessages).toEqual([{ role: 'assistant', content: 'event reply' }]);
  });

  it('IT-RET-036 parses the message shapes instrumentations write', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage });
    const [root] = await retriever.listRootSpans({ services: [SERVICE], agentName: 'odd_agent' });
    expect(root.inputMessages).toEqual([{ role: 'system', content: 'be brief' }]);
    expect(root.outputMessages).toEqual([{ role: 'unknown', content: '' }]);
    expect(root.toolCallArguments).toBe('{"city":"oslo"}');
  });

  it('IT-RET-030 finds a conversation by the attribute older SDK versions wrote', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage });
    const session = await retriever.getTraces(LEGACY_CONVERSATION);
    expect(session.traces).toHaveLength(1);
    expect(session.traces[0].spans[0].name).toBe('invoke_agent event_agent');
  });
});

describe('client options', () => {
  it('IT-RET-017 uses a client passed as is, for DSL and PPL', async () => {
    const client = new Client({ node: OPENSEARCH_URL });
    for (const queryLanguage of ['dsl', 'ppl'] as const) {
      const retriever = new OpenSearchTraceRetriever({ client, queryLanguage });
      expect(await retriever.listRootSpans({ services: [SERVICE] })).toHaveLength(2);
    }
  });

  it('IT-CFG-007 passes clientOptions, requestTimeout, maxRetries and basic auth to the client it builds', async () => {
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

  it('IT-RET-028 times out with a tiny requestTimeout', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, requestTimeout: 1, maxRetries: 0 });
    await expect(retriever.listRootSpans({ services: [SERVICE] })).rejects.toThrow(/timed out/i);
  });

  it('IT-CFG-006 rejects invalid options before connecting', () => {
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
    expect(() => new OpenSearchTraceRetriever({ pageSize: 0 })).toThrow(/pageSize must be an integer/);
    expect(() => new OpenSearchTraceRetriever({ retryOnTimeout: 1 as never })).toThrow(/retryOnTimeout must be a boolean/);
    expect(new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage: 'dsl' }).queryLanguage).toBe('dsl');
    vi.stubEnv('AWS_REGION', '');
    vi.stubEnv('AWS_DEFAULT_REGION', '');
    try {
      expect(() => new OpenSearchTraceRetriever({ auth: 'awsSigV4' })).toThrow(/No AWS region found/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('IT-CFG-008 explains missing optional packages', async () => {
    const real = { ...optionalModules };
    try {
      optionalModules.resolveOpensearch = () => {
        throw new Error("Cannot find module '@opensearch-project/opensearch'");
      };
      // At construction, not at the first query.
      expect(() => new OpenSearchTraceRetriever({ host: OPENSEARCH_URL })).toThrow(/npm install @opensearch-project\/opensearch/);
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
  it('IT-RET-037 remember mapped fields, and check unmapped ones again after a minute', async () => {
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
  it.each(['dsl', 'ppl'] as const)('IT-RET-027 the logs index has no agent roots, traces or evaluated spans (%s)', async (queryLanguage) => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: 'logs-otel-v1*', evaluationIndex: 'otel-v1-apm-span-*', queryLanguage });
    vi.spyOn(console, 'info').mockImplementationOnce(() => {});
    expect(await retriever.listRootSpans()).toEqual([]);
    expect((await retriever.getTraces('0123456789abcdef0123456789abcdef')).traces).toEqual([]);
    expect((await retriever.findEvaluatedTraceIds(['0123456789abcdef0123456789abcdef'])).size).toBe(0);
  });

  it('IT-SIG-011 infers the SigV4 service from the host', () => {
    expect(sigV4ServiceForHost('https://abc.us-east-1.aoss.amazonaws.com')).toBe('aoss');
    expect(sigV4ServiceForHost('search-d.us-east-1.es.amazonaws.com')).toBe('es');
  });
});

describe('a cluster without the SQL/PPL plugin', () => {
  it('IT-RET-015 the PPL default fails with a hint to use DSL, which still works there', async () => {
    // A proxy that sends PPL requests to a path OpenSearch has no handler for, as on a cluster
    // without the plugin, so the real OpenSearch answers with its real error.
    const target = new URL(OPENSEARCH_URL);
    const proxy = createServer((req, res) => {
      const path = (req.url ?? '/').replace('/_plugins/_ppl', '/_plugins/_ppl_not_installed');
      const upstream = httpRequest(
        { host: target.hostname, port: target.port, method: req.method, path, headers: { ...req.headers, host: target.host } },
        (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        },
      );
      req.pipe(upstream);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const host = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    try {
      const error = await new OpenSearchTraceRetriever({ host, maxRetries: 0 }).listRootSpans().catch((e: Error) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("queryLanguage: 'dsl'");
      expect(((error as Error).cause as { meta: { statusCode: number } }).meta.statusCode).toBe(400);
      const dsl = new OpenSearchTraceRetriever({ host, queryLanguage: 'dsl' });
      expect(await dsl.listRootSpans({ services: [SERVICE] })).toHaveLength(2);
    } finally {
      await new Promise((resolve) => proxy.close(resolve));
    }
  });
});

describe('call limits', () => {
  it('IT-RET-014 limits are validated before any request, and capped', async () => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL });
    await expect(retriever.listRootSpans({ maxResults: NaN })).rejects.toThrow(/maxResults must be a number/);
    await expect(retriever.getTraces('x', 0)).rejects.toThrow(/maxSpans must be a positive integer/);
    await expect(retriever.findEvaluatedTraceIds('x' as never)).rejects.toThrow(/traceIds must be an array/);
    expect((await retriever.listRootSpans({ services: [SERVICE], maxResults: 0.5 })).length).toBe(1);
  });
});

describe('explicit read inputs', () => {
  it.each(['dsl', 'ppl'] as const)('IT-RET-042 time ranges, ids and limits are checked before any request; since still works (%s)', async (queryLanguage) => {
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage });
    const t = new Date();
    await expect(retriever.listSpans({ fromTime: t, toTime: t })).rejects.toThrow(/fromTime must be before toTime/);
    await expect(retriever.getTrace('', {})).rejects.toThrow(/traceId must be a non-empty string/);
    await expect(retriever.getSession('s', { toTime: new Date('x') })).rejects.toThrow(/toTime must be a valid Date/);
    await expect(retriever.listSpans({ sessionId: 's' } as never)).rejects.toThrow(/sessionId is not a span filter/);
    await expect(retriever.listSpans({ maxResults: 0 })).rejects.toThrow(/maxResults must be a positive integer/);
    await expect(retriever.listRootSpans({ since: t, fromTime: t })).rejects.toThrow(/not both/);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await retriever.listRootSpans({ services: [SERVICE], since: new Date(Date.now() - 3600_000) })).toHaveLength(2);
      expect((await retriever.listSpans({ services: [SERVICE], operationName: 'invoke_agent', excludeTestRuns: true, toTime: new Date() })).length).toBe(2);
      expect(await retriever.listSpans({ services: [SERVICE], agentName: 'nobody' })).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});
