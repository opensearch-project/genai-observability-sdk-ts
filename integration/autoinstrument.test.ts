// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * register({ autoInstrument }) end to end: the OpenAI client and the Bedrock Runtime client call
 * small local mock servers, and the chat spans the instrumentations create land in OpenSearch,
 * under the agent span that made the call.
 */

import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, type BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { observe, Op, register } from '../src/index.js';
import { autoInstrument, instrumentationsFor } from '../src/register.js';
import { attrs, OTLP_HTTP_URL, spansOf, unique, waitFor } from './helpers.js';

// CommonJS require: the instrumentations patch through require-in-the-middle, which hooks require().
const require = createRequire(import.meta.url);

const CHAT_COMPLETION = {
  id: 'chatcmpl-it',
  object: 'chat.completion',
  created: 1,
  model: 'mock-gpt',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hi' } }],
  usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
};
const CONVERSE = {
  output: { message: { role: 'assistant', content: [{ text: 'Hi' }] } },
  stopReason: 'end_turn',
  usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
  metrics: { latencyMs: 1 },
};

let server: Server;
let mockUrl: string;
const requests: string[] = [];

async function chat(): Promise<void> {
  const { OpenAI } = require('openai') as typeof import('openai');
  const client = new OpenAI({ apiKey: 'test', baseURL: `${mockUrl}/v1` });
  await client.chat.completions.create({ model: 'mock-gpt', messages: [{ role: 'user', content: 'Hello' }] });
}

async function converse(): Promise<void> {
  const { BedrockRuntimeClient, ConverseCommand } = require(
    '@aws-sdk/client-bedrock-runtime',
  ) as typeof import('@aws-sdk/client-bedrock-runtime');
  // The default handler speaks HTTP/2; the mock server speaks HTTP/1.1. (Transitive dependency of the AWS SDK.)
  const { NodeHttpHandler } = require('@smithy/node-http-handler') as { NodeHttpHandler: new () => never };
  const client = new BedrockRuntimeClient({
    region: 'us-west-2',
    endpoint: mockUrl,
    requestHandler: new NodeHttpHandler(),
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  await client.send(new ConverseCommand({ modelId: 'mock-claude', messages: [{ role: 'user', content: [{ text: 'Hello' }] }] }));
}

const agentCalling = (name: string, call: () => Promise<void>) =>
  observe({ name, op: Op.INVOKE_AGENT }, async () => {
    await call();
    return 'done';
  });

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => {
      const body = req.url?.includes('/converse') ? CONVERSE : CHAT_COMPLETION;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  mockUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('register() auto-instrumentation into OpenSearch', () => {
  let first: BasicTracerProvider;
  let second: BasicTracerProvider;
  const firstService = unique('it-auto-openai');
  const secondService = unique('it-auto-bedrock');

  afterAll(async () => {
    await second?.shutdown();
  });

  it('IT-AUTO-001 the default turns on OpenAI: a chat call becomes a child span of the agent', async () => {
    first = (await register({ endpoint: OTLP_HTTP_URL, serviceName: firstService })) as unknown as BasicTracerProvider;
    await agentCalling('openai_agent', chat)();
    await first.forceFlush();
    const spans = await waitFor(() => spansOf(firstService), (s) => s.length >= 2, { what: 'the OpenAI spans' });
    const agent = spans.find((s) => s['name'] === 'invoke_agent openai_agent')!;
    const llm = spans.find((s) => attrs(s)['gen_ai.operation.name'] === 'chat')!;
    expect(llm['name']).toBe('chat mock-gpt');
    expect(llm['parentSpanId']).toBe(agent['spanId']);
    expect(attrs(llm)).toMatchObject({ 'gen_ai.request.model': 'mock-gpt', 'gen_ai.usage.input_tokens': 3 });
    expect(requests).toContain('POST /v1/chat/completions');
  });

  it('IT-AUTO-007 a new global register() takes the instrumentations; { awsSdk: true } adds Bedrock', async () => {
    await first.shutdown();
    trace.disable();
    second = (await register({
      endpoint: OTLP_HTTP_URL,
      serviceName: secondService,
      autoInstrument: { awsSdk: true },
    })) as unknown as BasicTracerProvider;
    await agentCalling('bedrock_agent', async () => {
      await converse();
      await chat();
    })();
    await second.forceFlush();
    const spans = await waitFor(() => spansOf(secondService), (s) => s.length >= 3, { what: 'the Bedrock and OpenAI spans' });
    const agent = spans.find((s) => s['name'] === 'invoke_agent bedrock_agent')!;
    const chats = spans.filter((s) => attrs(s)['gen_ai.operation.name'] === 'chat');
    expect(chats.map((s) => attrs(s)['gen_ai.request.model']).sort()).toEqual(['mock-claude', 'mock-gpt']);
    expect(chats.every((s) => s['parentSpanId'] === agent['spanId'])).toBe(true);
    const bedrock = chats.find((s) => attrs(s)['gen_ai.request.model'] === 'mock-claude')!;
    expect(attrs(bedrock)['gen_ai.usage.input_tokens']).toBe(5);
  });

  it('IT-AUTO-008 a setGlobal: false side pipeline does not take the instrumentations', async () => {
    const debug = new InMemorySpanExporter();
    const side = await register({ exporter: debug, batch: false, logs: false, setGlobal: false, autoInstrument: true });
    try {
      await chat();
    } finally {
      await side.shutdown();
    }
    expect(debug.getFinishedSpans()).toHaveLength(0);
    await second.forceFlush();
    await waitFor(
      () => spansOf(secondService),
      (s) => s.filter((d) => attrs(d)['gen_ai.request.model'] === 'mock-gpt').length >= 2,
      { what: 'the side call on the global pipeline' },
    );
  });

  it('IT-AUTO-003 autoInstrument() skips a package that is not installed and warns for one that fails to load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const enabled = await autoInstrument(second, [
      { packageName: '@opentelemetry/instrumentation-not-installed', exportName: 'X', supported: '*' },
      { packageName: new URL('../tests/fixtures/broken-instrumentation.mjs', import.meta.url).href, exportName: 'X', supported: '~0.1.0' },
      { packageName: '@opentelemetry/instrumentation-openai', exportName: 'NoSuchExport', supported: '*' },
    ]);
    expect(enabled).toEqual([]);
    const messages = warn.mock.calls.map((c) => String(c[0]));
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain('broken-instrumentation.mjs');
    expect(messages[1]).toContain('it has no NoSuchExport export');
    warn.mockRestore();
  });

  it('IT-AUTO-009 which instrumentations each autoInstrument value turns on', () => {
    const names = (v: Parameters<typeof instrumentationsFor>[0]) => instrumentationsFor(v).map((s) => s.exportName);
    expect(names(undefined)).toEqual(['OpenAIInstrumentation']);
    expect(names(true)).toEqual(['OpenAIInstrumentation']);
    expect(names(false)).toEqual([]);
    expect(names(null)).toEqual([]);
    expect(names({ openai: false, awsSdk: true })).toEqual(['AwsInstrumentation']);
    expect(names({ openai: false })).toEqual([]);
  });
});

describe('autoInstrument() with instrumentations that misbehave', () => {
  const fixture = (name: string) => new URL(`../tests/fixtures/${name}`, import.meta.url).href;
  const EDGE = fixture('edge-instrumentations.mjs');
  const spec = (packageName: string, exportName: string) => ({ packageName, exportName, supported: '*' });
  let side: BasicTracerProvider;
  let warn: ReturnType<typeof vi.spyOn>;
  const messages = () => warn.mock.calls.map((c) => String(c[0]));

  beforeAll(async () => {
    side = (await register({ exporter: new InMemorySpanExporter(), logs: false, setGlobal: false, autoInstrument: false })) as unknown as BasicTracerProvider;
  });
  afterAll(async () => {
    await side.shutdown();
  });
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it('IT-AUTO-003 warns with what import, the constructor or setTracerProvider() threw, Error or not', async () => {
    const enabled = await autoInstrument(side, [
      spec(fixture('throws-non-error-instrumentation.mjs'), 'X'),
      spec(EDGE, 'CtorThrowsNonError'),
      spec(EDGE, 'ProviderThrowsNonError'),
      spec(EDGE, 'CtorThrowsError'),
    ]);
    expect(enabled).toEqual([]);
    expect(messages()).toHaveLength(4);
    expect(messages()[3]).toContain('incompatible @opentelemetry/instrumentation');
    expect(messages()[0]).toContain('instrumentation module exploded');
    expect(messages()[1]).toContain('cannot construct');
    expect(messages()[2]).toContain('provider rejected');
  });

  it('IT-AUTO-010 skips a package that already failed, without warning again', async () => {
    expect(await autoInstrument(side, [spec(EDGE, 'CtorThrowsNonError')])).toEqual([]);
    expect(messages()).toEqual([]);
  });

  it('IT-AUTO-010 warns once when the same failing package loads in two concurrent calls', async () => {
    const url = `${fixture('throws-non-error-instrumentation.mjs')}?concurrent`;
    expect(await Promise.all([autoInstrument(side, [spec(url, 'X')]), autoInstrument(side, [spec(url, 'X')])])).toEqual([[], []]);
    expect(messages()).toHaveLength(1);
  });

  it('IT-AUTO-011 a missing dependency of an installed package is a broken install, and warns', async () => {
    expect(await autoInstrument(side, [spec(fixture('missing-dependency-instrumentation.mjs'), 'Unreachable')])).toEqual([]);
    expect(messages()[0]).toContain('opensearch-sdk-ts-fixture-dependency-that-does-not-exist');
  });

  it('IT-AUTO-002 does not enable an instrumentation that is already enabled', async () => {
    const state = () => (globalThis as unknown as { __edgeInstrumentations?: { enableCalls: number } }).__edgeInstrumentations;
    expect(await autoInstrument(side, [spec(EDGE, 'AlreadyEnabled')])).toEqual([EDGE]);
    expect(state()?.enableCalls ?? 0).toBe(0);
  });

  it('IT-AUTO-005 leaves functions another instrumentation wrapped alone, and never unwraps them', async () => {
    const { targets } = (await import(/* @vite-ignore */ EDGE)) as {
      targets: Record<'foreignA' | 'foreignB' | 'plain', { create: () => string }>;
    };
    const foreign = targets.foreignA.create;
    expect(await autoInstrument(side, [spec(EDGE, 'WrapsTargets')])).toEqual([EDGE]);
    expect(targets.foreignA.create).toBe(foreign);
    expect(targets.foreignB.create).toBe(foreign);
    expect(targets.plain.create()).toBe('wrapped plain');
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toContain('Pass autoInstrument: false to silence');
    const { instances } = (globalThis as unknown as { __edgeInstrumentations: { instances: Array<{ disable(): void }> } })
      .__edgeInstrumentations;
    instances.at(-1)!.disable();
    expect(targets.foreignA.create).toBe(foreign);
    expect(targets.plain.create()).toBe('plain');
  });
});
