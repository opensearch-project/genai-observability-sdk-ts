// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * observe(), withObserve(), enrich() and markAgentRoot() -> OTLP/HTTP -> Collector -> Data Prepper
 * -> otel-v1-apm-span-*: what each kind of traced function records, as stored in OpenSearch.
 */

import { SpanKind } from '@opentelemetry/api';
import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enrich, markAgentRoot, observe, Op, register, withObserve } from '../src/index.js';
import { namedArguments, parseParams } from '../src/observe.js';
import { attrs, OTLP_HTTP_URL, spansOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-tracing');
let provider: BasicTracerProvider;
let spans: Record<string, unknown>[];

type Doc = Record<string, unknown>;
const named = (name: string): Doc[] => spans.filter((s) => s['name'] === name);
const one = (name: string): Doc => {
  const found = named(name);
  expect(found, `spans named ${name}: ${spans.map((s) => s['name']).join(', ')}`).toHaveLength(1);
  return found[0];
};
const status = (doc: Doc) => doc['status'] as { code: number; message?: string };
const events = (doc: Doc) => (doc['events'] ?? []) as Array<{ name: string; attributes: Record<string, unknown> }>;
const swallow = async (fn: () => unknown) => {
  try {
    await fn();
  } catch {
    /* the span records it */
  }
};

/** Every flow of the file, run once; the tests read the stored spans. */
async function runFlows(): Promise<number> {
  let count = 0;
  const traced = <T>(value: T, spanCount = 1): T => {
    count += spanCount;
    return value;
  };

  // A plain function: no op, no GenAI attributes, input keyed by parameter name.
  traced(observe(function greet(name: string, punctuation = '!') { return `hello ${name}${punctuation}`; })('ada'));

  // An inline arrow function has no name.
  traced(observe({ op: Op.EXECUTE_TOOL }, () => 'anonymous tool')());

  // The curried form, with an op, a kind and enrich() on every known field.
  const chat = observe({ name: 'llm_call', op: Op.CHAT, kind: SpanKind.CLIENT });
  traced(
    await chat(async (prompt: string) => {
      enrich({
        model: 'mock-model',
        provider: 'mock-provider',
        inputTokens: 11,
        outputTokens: 7,
        totalTokens: 18,
        responseId: 'resp-1',
        finishReason: 'stop',
        temperature: 0.2,
        maxTokens: 256,
        sessionId: 'session-1',
        agentId: 'agent-1',
        agentDescription: 'answers questions',
        toolDefinitions: [{ name: 'lookup' }],
        systemInstructions: 'be brief',
        inputMessages: [{ role: 'user', content: prompt }],
        outputMessages: [{ role: 'assistant', content: 'set inside' }],
        'custom.flag': true,
        skipped: undefined,
        alsoSkipped: null,
      });
      return { content: 'returned value' };
    })('what is OTel?'),
  );

  // An agent with nested tool and LLM calls; markAgentRoot() on the agent span.
  const lookup = observe({ name: 'lookup', op: Op.EXECUTE_TOOL }, (city: string) => ({ city, temp: 21 }));
  const think = observe({ name: 'think', op: Op.GENERATE_CONTENT }, async () => 'thought');
  const agent = observe({ name: 'weather_agent', op: Op.INVOKE_AGENT }, async (question: string) => {
    markAgentRoot();
    const weather = lookup('Paris');
    await think();
    return `${question}: ${weather.temp}`;
  });
  traced(await agent('weather?'), 3);
  traced(observe({ name: 'builder', op: Op.CREATE_AGENT }, () => 'built')());

  // Errors: sync throw and async rejection.
  await swallow(() => observe(function failsSync() { throw new TypeError('sync failure'); })());
  await swallow(() => observe(async function failsAsync() { throw new Error('async failure'); })());
  await swallow(() => observe({ name: 'flaky_tool', op: Op.EXECUTE_TOOL }, () => { throw new Error('tool failed'); })());
  count += 3;

  // Generators: drained, returned early, thrown into, failing.
  traced([...observe(function* counter() { yield 1; yield 2; })()]);
  const early = observe(function* earlyReturn() { yield 'a'; yield 'b'; })();
  early.next();
  early.return(undefined);
  traced(early);
  const thrownIntoGen = observe(function* thrownInto() { yield 1; yield 2; })();
  thrownIntoGen.next();
  await swallow(() => thrownIntoGen.throw(new Error('thrown into generator')));
  traced(thrownIntoGen);
  const failing = observe(function* failingGen() { yield 1; throw new Error('generator failure'); })();
  await swallow(() => [...failing]);
  traced(failing);

  // Async generators: the same four.
  const stream = observe({ op: Op.CHAT }, async function* streamTokens(prompt: string) { yield `${prompt}-1`; yield `${prompt}-2`; });
  for await (const _ of stream('tok')) { /* drain */ }
  traced(stream);
  const asyncEarlyGen = observe(async function* asyncEarly() { yield 'x'; yield 'y'; })();
  await asyncEarlyGen.next();
  await asyncEarlyGen.return(undefined);
  traced(asyncEarlyGen);
  const asyncThrownGen = observe(async function* asyncThrown() { yield 1; yield 2; })();
  await asyncThrownGen.next();
  await swallow(() => asyncThrownGen.throw(new Error('thrown into async generator')));
  traced(asyncThrownGen);
  const asyncFailingGen = observe(async function* asyncFailing() { yield 1; throw new Error('async generator failure'); })();
  await swallow(async () => { for await (const _ of asyncFailingGen) { /* drain */ } });
  traced(asyncFailingGen);

  // nameFrom: a named parameter, an object first argument, and a fallback to the base name.
  const routed = observe({ name: 'router', op: Op.INVOKE_AGENT, nameFrom: 'agentName' }, (agentName: unknown, _q: string) => agentName);
  routed('billing_agent', 'q');
  routed(42, 'q');
  const fromObject = observe({ name: 'obj_router', nameFrom: 'route' }, (request: { route: string }) => request.route);
  fromObject({ route: 'support' });
  observe({ name: 'no_such_param', nameFrom: 'missing' }, (text: string) => text)('plain');
  fromObject({ other: 'x' } as never);
  fromObject({ route: 5 } as never);
  observe({ name: 'bound_router', nameFrom: 'a' }, ((a: unknown) => a).bind(null))({ a: 'bound_route' });
  const genRouted = observe({ name: 'gen_router', nameFrom: 'topic' }, function* (topic: string) { yield topic; });
  Array.from(genRouted('gen_topic'));
  const asyncGenRouted = observe({ name: 'agen_router', nameFrom: 'topic' }, async function* (topic: string) { yield topic; });
  for await (const _ of asyncGenRouted('agen_topic')) { /* drain */ }
  Array.from(genRouted(5 as never));
  for await (const _ of asyncGenRouted(null as never)) { /* drain */ }
  count += 11;

  // Recorded values: truncation, a value JSON cannot serialize, positional keys.
  traced(observe(function echoLong(text: string) { return text; })('x'.repeat(20_000)));
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  traced(observe(function circularOut() { return circular; })());
  function add(a: number, b: number) { return a + b; }
  traced(observe({ name: 'bound_add' }, add.bind(null))(1, 2));
  traced(observe(function collect(first: string, ...rest: string[]) { return [first, ...rest]; })('a', 'b', 'c'));
  traced(observe(function destructured({ id }: { id: number }, [x]: number[]) { return id + x; })({ id: 1 }, [2]));
  // Sources the parameter reader handles, and one it gives up on (positional keys).
  traced(observe({ name: 'escaped_default' }, new Function('a = "x\\")"', 'b // a comment\n', 'return b;') as (...a: unknown[]) => unknown)(1, 2));
  traced(observe({ name: 'block_comment' }, new Function('a /* first, (not a param) */', 'b', 'return b;') as (...a: unknown[]) => unknown)(1, 2));
  traced(observe({ name: 'regex_default' }, new Function('a = /[/*]/', 'return a;') as (...a: unknown[]) => unknown)('r'));
  traced(observe({ name: 'bracket_default' }, new Function('a = /\\]/', 'return a;') as (...a: unknown[]) => unknown)('b'));
  traced(observe({ name: 'unclosed_default' }, new Function('a = /[(]/', 'return a;') as (...a: unknown[]) => unknown)('c'));
  traced(observe({ name: 'bare_arrow' }, new Function('return x => x * 2')() as (x: number) => number)(21));
  traced(observe(function taken(arg1: number, [y]: number[]) { return arg1 + y; })(1, [2]));
  traced(observe(function restDestructured(...[p, q]: number[]) { return p + q; })(1, 2));
  traced(observe(function returnsNull(_x: number) { return null; })(1));
  await swallow(() => (observe(class NotCallable {} as unknown as () => void) as () => void)());
  count += 1;
  const unnamed = (): string => 'ok';
  Object.defineProperty(unnamed, 'name', { value: undefined });
  traced(observe(unnamed)());

  // withObserve: sync, with an op and kind, async, and both failure paths.
  traced(withObserve('manual_sync', (span) => { span.setAttribute('manual', 'yes'); return 1; }));
  traced(withObserve('manual_tool', { op: Op.EXECUTE_TOOL, kind: SpanKind.SERVER }, () => 2));
  traced(await withObserve('manual_async', async () => 3));
  await swallow(() => withObserve('manual_async_fail', async () => { throw new Error('manual async failure'); }));
  await swallow(() => withObserve('manual_sync_fail', () => { throw new Error('manual sync failure'); }));
  count += 2;

  // Outside any span, enrich() and markAgentRoot() do nothing.
  enrich({ model: 'nowhere' });
  markAgentRoot();
  return count;
}

beforeAll(async () => {
  provider = (await register({
    endpoint: OTLP_HTTP_URL,
    serviceName: SERVICE,
    serviceVersion: '9.9.9',
    autoInstrument: false,
  })) as unknown as BasicTracerProvider;
  const expected = await runFlows();
  await provider.forceFlush();
  spans = await waitFor(() => spansOf(SERVICE), (s) => s.length >= expected, { what: `${expected} spans` });
}, 120_000);

afterAll(async () => {
  await provider?.shutdown();
});

describe('observe() spans in OpenSearch', () => {
  it('IT-TRC-003 a plain function: its name, its input by parameter name, its output, no GenAI attributes', () => {
    const doc = one('greet');
    expect(doc['kind']).toBe('SPAN_KIND_INTERNAL');
    expect((doc['resource'] as Doc)['attributes']).toMatchObject({ 'service.name': SERVICE, 'service.version': '9.9.9' });
    expect(attrs(doc)['gen_ai.input.messages']).toBe('{"name":"ada"}');
    expect(attrs(doc)['gen_ai.output.messages']).toBe('"hello ada!"');
    expect(attrs(doc)['gen_ai.operation.name']).toBeUndefined();
  });

  it('IT-TRC-002 enrich() sets every known field and skips empty values; the service version and a failed tool are stored', () => {
    const doc = one('chat llm_call');
    expect(doc['kind']).toBe('SPAN_KIND_CLIENT');
    expect(attrs(doc)).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.request.model': 'mock-model',
      'gen_ai.provider.name': 'mock-provider',
      'gen_ai.usage.input_tokens': 11,
      'gen_ai.usage.output_tokens': 7,
      'gen_ai.usage.total_tokens': 18,
      'gen_ai.response.id': 'resp-1',
      'gen_ai.response.finish_reasons': ['stop'],
      'gen_ai.request.temperature': 0.2,
      'gen_ai.request.max_tokens': 256,
      'gen_ai.conversation.id': 'session-1',
      'gen_ai.agent.id': 'agent-1',
      'gen_ai.agent.description': 'answers questions',
      'gen_ai.tool.definitions': '[{"name":"lookup"}]',
      'gen_ai.system_instructions': 'be brief',
      'gen_ai.input.messages': '[{"role":"user","content":"what is OTel?"}]',
      'gen_ai.output.messages': '[{"role":"assistant","content":"set inside"}]',
      'custom.flag': true,
    });
    expect(attrs(doc)).not.toHaveProperty('skipped');
    expect(attrs(doc)).not.toHaveProperty('alsoSkipped');
    expect((doc['resource'] as Doc)['attributes']).toMatchObject({ 'service.version': '9.9.9' });
    // A failed tool call: error status on the tool span.
    const tool = one('execute_tool flaky_tool');
    expect(status(tool)).toMatchObject({ code: 2, message: 'Error: tool failed' });
    expect(attrs(tool)['gen_ai.tool.name']).toBe('flaky_tool');
  });

  it('IT-TRC-001 an agent with nested tool and LLM spans: one trace, parent links, tool attributes, the marked root', () => {
    const root = one('invoke_agent weather_agent');
    const tool = one('execute_tool lookup');
    const llm = one('generate_content think');
    expect(attrs(root)).toMatchObject({ 'gen_ai.agent.name': 'weather_agent', 'derived.gen_ai.is_root': true });
    for (const child of [tool, llm]) {
      expect(child['traceId']).toBe(root['traceId']);
      expect(child['parentSpanId']).toBe(root['spanId']);
    }
    expect(attrs(tool)).toMatchObject({
      'gen_ai.tool.name': 'lookup',
      'gen_ai.tool.type': 'function',
      'gen_ai.tool.call.arguments': '{"city":"Paris"}',
      'gen_ai.tool.call.result': '{"city":"Paris","temp":21}',
    });
    expect(attrs(llm)).not.toHaveProperty('gen_ai.agent.name');
    expect(attrs(one('create_agent builder'))['gen_ai.agent.name']).toBe('builder');
  });

  it.each([
    ['failsSync', 'TypeError: sync failure', 'TypeError'],
    ['failsAsync', 'Error: async failure', 'Error'],
    ['failingGen', 'Error: generator failure', 'Error'],
    ['asyncFailing', 'Error: async generator failure', 'Error'],
    ['thrownInto', 'Error: thrown into generator', 'Error'],
    ['asyncThrown', 'Error: thrown into async generator', 'Error'],
    ['manual_async_fail', 'Error: manual async failure', 'Error'],
    ['manual_sync_fail', 'Error: manual sync failure', 'Error'],
  ])('IT-EDGE-001 %s: error status and an exception event', (name, message, type) => {
    const doc = one(name);
    expect(status(doc)).toMatchObject({ code: 2, message });
    const exception = events(doc).find((e) => e.name === 'exception');
    expect(exception?.attributes['exception.type']).toBe(type);
  });

  it('IT-TRC-004 generators record what they yielded, also when returned early', () => {
    expect(attrs(one('counter'))['gen_ai.output.messages']).toBe('[1,2]');
    expect(attrs(one('earlyReturn'))['gen_ai.output.messages']).toBe('["a"]');
    expect(status(one('earlyReturn')).code).toBe(0);
    const stream = one('chat streamTokens');
    expect(attrs(stream)).toMatchObject({
      'gen_ai.input.messages': '{"prompt":"tok"}',
      'gen_ai.output.messages': '["tok-1","tok-2"]',
    });
    expect(attrs(one('asyncEarly'))['gen_ai.output.messages']).toBe('["x"]');
  });

  it('IT-EDGE-001 nameFrom names the span from an argument, an object first argument, or falls back', () => {
    expect(attrs(one('invoke_agent billing_agent'))['gen_ai.agent.name']).toBe('billing_agent');
    expect(one('invoke_agent router')).toBeDefined();
    expect(one('support')).toBeDefined();
    expect(one('no_such_param')).toBeDefined();
    expect(named('obj_router')).toHaveLength(2);
    expect(one('bound_route')).toBeDefined();
    expect(one('gen_router')).toBeDefined();
    expect(one('agen_router')).toBeDefined();
    expect(one('gen_topic')).toBeDefined();
    expect(one('agen_topic')).toBeDefined();
  });

  it('IT-EDGE-001 truncates long values, skips unserializable values, and keys unnamed arguments by position', () => {
    const long = attrs(one('echoLong'));
    for (const key of ['gen_ai.input.messages', 'gen_ai.output.messages']) {
      expect(String(long[key])).toHaveLength(10_000);
      expect(String(long[key]).endsWith('...(truncated)')).toBe(true);
    }
    // A circular value has no JSON: it is skipped, never stored as [object Object].
    expect(attrs(one('circularOut'))['gen_ai.output.messages']).toBeUndefined();
    expect(attrs(one('bound_add'))['gen_ai.input.messages']).toBe('{"arg0":1,"arg1":2}');
    expect(attrs(one('collect'))['gen_ai.input.messages']).toBe('{"first":"a","rest":["b","c"]}');
    expect(attrs(one('destructured'))['gen_ai.input.messages']).toBe('{"arg0":{"id":1},"arg1":[2]}');
    expect(attrs(one('escaped_default'))['gen_ai.input.messages']).toBe('{"a":1,"b":2}');
    expect(attrs(one('block_comment'))['gen_ai.input.messages']).toBe('{"a":1,"b":2}');
    for (const [name, value] of [['regex_default', 'r'], ['bracket_default', 'b'], ['unclosed_default', 'c']]) {
      expect(attrs(one(name))['gen_ai.input.messages']).toBe(`{"arg0":"${value}"}`);
    }
    expect(one('anonymous')).toBeDefined();
    expect(attrs(one('bare_arrow'))).toMatchObject({ 'gen_ai.input.messages': '{"x":21}', 'gen_ai.output.messages': '42' });
    expect(attrs(one('taken'))['gen_ai.input.messages']).toBe('{"arg1":1,"_arg1":[2]}');
    expect(attrs(one('restDestructured'))['gen_ai.input.messages']).toBe('{"arg0":[1,2]}');
    expect(attrs(one('returnsNull'))).not.toHaveProperty('gen_ai.output.messages');
    expect(status(one('NotCallable')).code).toBe(2);
  });

  it('IT-TRC-005 withObserve() spans: name, op, kind and the span handed to the callback', () => {
    expect(attrs(one('manual_sync'))['manual']).toBe('yes');
    const tool = one('execute_tool manual_tool');
    expect(tool['kind']).toBe('SPAN_KIND_SERVER');
    expect(attrs(tool)).toMatchObject({ 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'manual_tool' });
    expect(status(one('manual_async')).code).toBe(0);
  });

  it('IT-EDGE-001 enrich() and markAgentRoot() outside a span record nothing', () => {
    expect(spans.some((s) => attrs(s)['gen_ai.request.model'] === 'nowhere')).toBe(false);
  });
});

describe('parameter reading outside a traced call', () => {
  // Not reachable through observe(), which only wraps functions and always passes parsed params.
  it('IT-TRC-007 a function without a name is traced as "anonymous"', () => {
    const doc = one('execute_tool anonymous');
    expect(attrs(doc)['gen_ai.tool.name']).toBe('anonymous');
  });

  it('IT-TRC-006 parseParams() gives up on a value whose source cannot be read; namedArguments() parses when not given params', () => {
    expect(parseParams({} as unknown as () => void)).toBeUndefined();
    expect(namedArguments(function pair(left: number, right: number) { return left + right; }, [1, 2])).toEqual({ left: 1, right: 2 });
  });
});
