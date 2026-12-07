// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * propagateAttributes() end to end: every span of a session (agent, tool and LLM spans) carries
 * gen_ai.conversation.id in OpenSearch, getSession() returns them, and the attributes cross to
 * another service in the W3C baggage header.
 */

import { context, propagation, ROOT_CONTEXT, SpanKind } from '@opentelemetry/api';
import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { enrich, observe, Op, OpenSearchTraceRetriever, propagateAttributes, register, SESSION_ID_KEY, USER_ID_KEY } from '../src/index.js';
import { attrs, OPENSEARCH_URL, OTLP_HTTP_URL, spansOf, unique, waitFor } from './helpers.js';

const FRONT = unique('it-prop-front');
const BACK = unique('it-prop-back');
const SESSION = unique('session');
let front: BasicTracerProvider;
let back: BasicTracerProvider;

beforeAll(async () => {
  front = (await register({ endpoint: OTLP_HTTP_URL, serviceName: FRONT, autoInstrument: false, batch: false })) as unknown as BasicTracerProvider;
  // A second service in the same process: its own pipeline, as a separate deployment would have.
  // It opts in to the keys it trusts from its callers' baggage.
  back = (await register({
    endpoint: OTLP_HTTP_URL,
    serviceName: BACK,
    autoInstrument: false,
    batch: false,
    setGlobal: false,
    logs: false,
    baggageKeyPredicate: (key) => [SESSION_ID_KEY, USER_ID_KEY, 'gen_ai.agent.version'].includes(key),
  })) as unknown as BasicTracerProvider;

  const tool = observe({ name: 'lookup', op: Op.EXECUTE_TOOL }, (q: string) => `found ${q}`);
  const llm = observe({ name: 'mock-llm', op: Op.CHAT }, async (q: string) => {
    enrich({ model: 'mock-llm' });
    return `reply ${q}`;
  });
  /** The downstream service: extracts the request headers and handles the call. */
  const backend = (headers: Record<string, string>) =>
    // From the root context, as in another process: only the headers carry anything.
    context.with(propagation.extract(ROOT_CONTEXT, headers), () =>
      back.getTracer('backend').startActiveSpan('POST /search', { kind: SpanKind.SERVER }, (span) => {
        span.end();
      }),
    );
  const agent = observe({ name: 'prop_agent', op: Op.INVOKE_AGENT }, async (q: string) => {
    tool(q);
    const headers: Record<string, string> = {};
    propagation.inject(context.active(), headers);
    backend(headers);
    return llm(q);
  });
  for (const q of ['first', 'second']) {
    await propagateAttributes({ sessionId: SESSION, userId: 'it-user', version: 'v9', metadata: { 'app.channel': 'web' }, asBaggage: true }, () => agent(q));
  }
  await Promise.all([front.forceFlush(), back.forceFlush()]);
  await waitFor(() => spansOf(FRONT), (s) => s.length >= 6, { what: 'the front spans' });
  await waitFor(() => spansOf(BACK), (s) => s.length >= 2, { what: 'the back spans' });
}, 120_000);

afterAll(async () => {
  await Promise.all([front?.shutdown(), back?.shutdown()]);
});

describe.each(['dsl', 'ppl'] as const)('propagateAttributes (%s)', (queryLanguage) => {
  const retriever = () => new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage });

  it('IT-PRP-001 every span of the session (agent, tool, LLM) carries the session, user, version and metadata', async () => {
    const spans = await spansOf(FRONT);
    expect(spans.map((s) => s['name']).sort()).toEqual(
      ['chat mock-llm', 'chat mock-llm', 'execute_tool lookup', 'execute_tool lookup', 'invoke_agent prop_agent', 'invoke_agent prop_agent'],
    );
    for (const span of spans) {
      expect(attrs(span)).toMatchObject({
        'gen_ai.conversation.id': SESSION,
        'user.id': 'it-user',
        'gen_ai.agent.version': 'v9',
        'app.channel': 'web',
      });
    }
    const session = await retriever().getSession(SESSION);
    expect(session?.traces).toHaveLength(2);
    // Each trace holds the front spans and the downstream server span.
    expect(session?.traces.every((t) => t.spans.length === 4)).toBe(true);
  });

  it('IT-PRP-002 with asBaggage, a downstream service that opts in stamps its spans from the W3C baggage header', async () => {
    const [server] = await spansOf(BACK);
    expect(attrs(server)).toMatchObject({ 'gen_ai.conversation.id': SESSION, 'user.id': 'it-user', 'gen_ai.agent.version': 'v9' });
    // Only the keys its baggageKeyPredicate accepts.
    expect(attrs(server)['app.channel']).toBeUndefined();
    const traces = await retriever().listTraces({ services: BACK, sessionId: SESSION });
    expect(traces).toHaveLength(2);
  });
});

describe('propagateAttributes on generators and invalid values', () => {
  const GEN = unique('it-prop-gen');
  const SESSION_GEN = unique('session-gen');
  let provider: BasicTracerProvider;

  beforeAll(async () => {
    provider = (await register({ endpoint: OTLP_HTTP_URL, serviceName: GEN, autoInstrument: false, batch: false, setGlobal: false, logs: false })) as unknown as BasicTracerProvider;
  });
  afterAll(async () => {
    await provider?.shutdown();
  });

  it('IT-PRP-003 a streaming agent (sync and async generators) stamps the spans of every step, and they reach OpenSearch', async () => {
    const tracer = provider.getTracer('it-prop-gen');
    const stream = propagateAttributes({ sessionId: SESSION_GEN, userId: 'gen-user', metadata: { 'app.step': 1 } }, function* () {
      tracer.startSpan('gen step 1').end();
      yield 'a';
      tracer.startSpan('gen step 2').end();
      yield 'b';
    });
    expect([...stream]).toEqual(['a', 'b']);
    const asyncStream = propagateAttributes({ sessionId: SESSION_GEN }, async function* () {
      await new Promise((resolve) => setTimeout(resolve, 1));
      tracer.startSpan('async gen step').end();
      yield 'c';
    });
    const got: string[] = [];
    for await (const item of asyncStream) got.push(item);
    expect(got).toEqual(['c']);
    // A consumer that stops early, or throws into the stream: the body's cleanup runs in the scope.
    const early = propagateAttributes({ sessionId: SESSION_GEN }, async function* () {
      try {
        yield 1;
        yield 2;
      } finally {
        tracer.startSpan('async gen cleanup').end();
      }
    });
    for await (const n of early) if (n === 1) break;
    const thrown = propagateAttributes({ sessionId: SESSION_GEN }, async function* () {
      try {
        yield 1;
      } catch {
        tracer.startSpan('async gen caught').end();
      }
    });
    await thrown.next();
    await thrown.throw(new Error('stop'));
    await provider.forceFlush();
    const spans = await waitFor(() => spansOf(GEN), (s) => s.length >= 5, { what: 'the generator spans' });
    for (const span of spans) expect(attrs(span)['gen_ai.conversation.id']).toBe(SESSION_GEN);
    expect(attrs(spans.find((s) => s['name'] === 'gen step 1')!)).toMatchObject({ 'user.id': 'gen-user', 'app.step': '1' });
  });

  it('IT-PRP-004 invalid values are dropped with a warning and the call goes on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(
        propagateAttributes(
          { sessionId: 'x'.repeat(201), userId: 5 as never, metadata: { 'gen_ai.conversation.id': 'no', ' ': 'blank', ok: 'yes' } },
          () => 'ran',
        ),
      ).toBe('ran');
      expect(propagateAttributes({ metadata: [] as never }, () => 1)).toBe(1);
      // A value that is not a string, number or boolean; the same drop again warns once.
      expect(propagateAttributes({ sessionId: {} as never }, () => 2)).toBe(2);
      expect(propagateAttributes({ sessionId: {} as never }, () => 3)).toBe(3);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('must be a string, number or boolean'))).toHaveLength(1);
      const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(text).toContain('propagateAttributes(): dropped');
      expect(text).toContain('the SDK sets this key');
      expect(text).toContain('metadata must be an object');
    } finally {
      warn.mockRestore();
    }
  });
});

