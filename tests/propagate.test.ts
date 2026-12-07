// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { context, propagation, trace } from '@opentelemetry/api';
import { BasicTracerProvider } from '../src/provider.js';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { propagateAttributes, resetPropagation, PROPAGATED_KEYS, SESSION_ID_KEY, USER_ID_KEY } from '../src/propagate.js';
import { register } from '../src/register.js';
import './setup.js';

let exporter: InMemorySpanExporter;
let provider: BasicTracerProvider;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  resetPropagation();
  exporter = new InMemorySpanExporter();
  provider = await register({
    exporter,
    batch: false,
    setGlobal: false,
    autoInstrument: false,
    logs: false,
    baggageKeyPredicate: (key) => key.startsWith('app.'),
  });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  warn.mockRestore();
  await provider.shutdown();
});

const tracer = (name = 'agent') => provider.getTracer(name);
const attrsOf = (name: string) => exporter.getFinishedSpans().find((s) => s.name === name)!.attributes;
const startEnd = (name: string, tracerName?: string) => tracer(tracerName).startSpan(name).end();

describe('propagateAttributes', () => {
  it('UT-PRP-001 every span started inside gets the session, user, version and metadata, also of other tracers', () => {
    const out = propagateAttributes(
      { sessionId: 'conv-1', userId: 'u-1', version: 'v3', metadata: { 'app.tier': 'gold', retries: 2, cached: true } },
      () => {
        tracer().startActiveSpan('agent', (root) => {
          startEnd('llm', 'third-party-instrumentation');
          root.end();
        });
        return 42;
      },
    );
    expect(out).toBe(42);
    for (const name of ['agent', 'llm']) {
      expect(attrsOf(name)).toMatchObject({
        'gen_ai.conversation.id': 'conv-1',
        'user.id': 'u-1',
        'gen_ai.agent.version': 'v3',
        'app.tier': 'gold',
        // Baggage values are strings.
        retries: '2',
        cached: 'true',
      });
    }
  });

  it('UT-PRP-002 nested scopes: the inner call overrides the keys it sets; spans outside get nothing', () => {
    startEnd('before');
    propagateAttributes({ sessionId: 'outer', userId: 'u-1' }, () => {
      propagateAttributes({ sessionId: 'inner' }, () => startEnd('inner'));
      startEnd('outer');
    });
    startEnd('after');
    expect(attrsOf('inner')).toMatchObject({ 'gen_ai.conversation.id': 'inner', 'user.id': 'u-1' });
    expect(attrsOf('outer')['gen_ai.conversation.id']).toBe('outer');
    expect(attrsOf('before')['gen_ai.conversation.id']).toBeUndefined();
    expect(attrsOf('after')['gen_ai.conversation.id']).toBeUndefined();
  });

  it('UT-PRP-003 follows the scope across await, and returns what the function returns', async () => {
    const result = await propagateAttributes({ sessionId: 'async-1' }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      startEnd('after-await');
      return 'done';
    });
    expect(result).toBe('done');
    expect(attrsOf('after-await')['gen_ai.conversation.id']).toBe('async-1');
  });

  it('UT-PRP-004 invalid values and SDK keys in metadata are dropped with a warning once per key and reason; the call never throws for them', () => {
    propagateAttributes(
      {
        sessionId: 'x'.repeat(201),
        userId: 'émile',
        version: '',
        metadata: { 'gen_ai.conversation.id': 'sneaky', ok: 'yes', bad: { nested: true } as never, ' ': 'blank', 'clé': 'v' },
      },
      () => startEnd('checked'),
    );
    propagateAttributes({ sessionId: 'y'.repeat(201), metadata: null as never }, () => startEnd('again'));
    propagateAttributes({ userId: 5 as never, metadata: [] as never }, () => startEnd('more'));
    const a = attrsOf('checked');
    expect(a['gen_ai.conversation.id']).toBeUndefined();
    expect(a['user.id']).toBeUndefined();
    expect(a['gen_ai.agent.version']).toBeUndefined();
    expect(a['ok']).toBe('yes');
    const messages = warn.mock.calls.map((c) => String(c[0]));
    // Once per key and reason: too long (twice, warned once), and an SDK key in metadata.
    expect(messages.filter((m) => m.includes('"gen_ai.conversation.id"'))).toHaveLength(2);
    expect(messages.some((m) => m.includes('the SDK sets this key'))).toBe(true);
    expect(messages.some((m) => m.includes('"bad"'))).toBe(true);
    expect(messages.some((m) => m.includes('a metadata key must be a non-empty US-ASCII string'))).toBe(true);
    expect(messages.some((m) => m.includes('metadata must be an object'))).toBe(true);
    expect(() => propagateAttributes({}, 'nope' as never)).toThrow('fn must be a function');
  });

  it('UT-PRP-005 baggage set directly (Strands baggage_attributes style) is stamped only for the keys baggageKeyPredicate accepts', () => {
    const bag = propagation.createBaggage({
      'gen_ai.conversation.id': { value: 'direct' },
      'app.flag': { value: 'on' },
      'other.key': { value: 'no' },
    });
    context.with(propagation.setBaggage(context.active(), bag), () => startEnd('direct'));
    const a = attrsOf('direct');
    // This provider's predicate accepts app.* only.
    expect(a['app.flag']).toBe('on');
    expect(a['gen_ai.conversation.id']).toBeUndefined();
    expect(a['other.key']).toBeUndefined();
    expect(PROPAGATED_KEYS).toEqual(['gen_ai.conversation.id', 'user.id', 'gen_ai.agent.version']);
  });

  it('UT-PRP-006 with asBaggage: true the attributes cross services in the W3C baggage header, to a service that accepts the keys', async () => {
    const headers: Record<string, string> = {};
    propagateAttributes({ sessionId: 'conv-x', userId: 'u-x', asBaggage: true }, () => {
      tracer().startActiveSpan('client', (span) => {
        propagation.inject(context.active(), headers);
        span.end();
      });
    });
    expect(headers['baggage']).toContain('gen_ai.conversation.id=conv-x');
    const receiving = new InMemorySpanExporter();
    const downstream = await register({
      exporter: receiving,
      batch: false,
      setGlobal: false,
      autoInstrument: false,
      logs: false,
      baggageKeyPredicate: (key) => [SESSION_ID_KEY, USER_ID_KEY].includes(key),
    });
    // The receiving service extracts the context from the request headers.
    const incoming = propagation.extract(context.active(), headers);
    context.with(incoming, () => downstream.getTracer('server').startSpan('server').end());
    expect(receiving.getFinishedSpans()[0].attributes).toMatchObject({ 'gen_ai.conversation.id': 'conv-x', 'user.id': 'u-x' });
    expect(trace.getSpanContext(incoming)?.isRemote).toBe(true);
    await downstream.shutdown();
  });

  it('UT-PRP-007 by default the attributes stay in-process, and incoming baggage cannot set them (any caller can send baggage)', async () => {
    const headers: Record<string, string> = {};
    propagateAttributes({ sessionId: 'conv-local', userId: 'u-local' }, () => {
      tracer().startActiveSpan('local', (span) => {
        propagation.inject(context.active(), headers);
        span.end();
      });
    });
    expect(attrsOf('local')).toMatchObject({ 'gen_ai.conversation.id': 'conv-local', 'user.id': 'u-local' });
    expect(headers['baggage']).toBeUndefined();
    // A forged header reaches a service set up with the defaults: nothing is stamped.
    const receiving = new InMemorySpanExporter();
    const downstream = await register({ exporter: receiving, batch: false, setGlobal: false, autoInstrument: false, logs: false });
    const forged = propagation.extract(context.active(), { baggage: 'user.id=admin,gen_ai.conversation.id=stolen' });
    context.with(forged, () => downstream.getTracer('server').startSpan('server').end());
    const a = receiving.getFinishedSpans()[0].attributes;
    expect(a['user.id']).toBeUndefined();
    expect(a['gen_ai.conversation.id']).toBeUndefined();
    await downstream.shutdown();
  });

  it('UT-PRP-008 a key the span already has when it starts keeps its value, against propagated attributes and accepted baggage', () => {
    propagateAttributes({ userId: 'propagated', metadata: { 'app.tier': 'gold' } }, () => {
      tracer().startSpan('own', { attributes: { 'user.id': 'own-user', 'app.tier': 'own-tier' } }).end();
      tracer().startSpan('plain').end();
    });
    const bag = propagation.createBaggage({ 'app.flag': { value: 'from-baggage' } });
    context.with(propagation.setBaggage(context.active(), bag), () =>
      tracer().startSpan('own-flag', { attributes: { 'app.flag': 'own-flag' } }).end(),
    );
    expect(attrsOf('own')).toMatchObject({ 'user.id': 'own-user', 'app.tier': 'own-tier' });
    expect(attrsOf('plain')).toMatchObject({ 'user.id': 'propagated', 'app.tier': 'gold' });
    expect(attrsOf('own-flag')['app.flag']).toBe('own-flag');
  });

  it('UT-PRP-009 propagate attributes on a generator function stamps the spans its body starts at every step; the consumer between items is outside the scope', async () => {
    function* steps() {
      startEnd('step-1');
      yield 1;
      startEnd('step-2');
      yield 2;
    }
    const seen: number[] = [];
    for (const n of propagateAttributes({ sessionId: 'gen-1' }, steps)) {
      seen.push(n);
      startEnd(`consumer-${n}`);
    }
    async function* asyncSteps() {
      await new Promise((resolve) => setTimeout(resolve, 1));
      startEnd('async-1');
      yield 'a';
      startEnd('async-2');
    }
    for await (const item of propagateAttributes({ sessionId: 'gen-2' }, asyncSteps)) {
      startEnd(`async-consumer-${item}`);
    }
    // return() and throw() run in the scope as well.
    const early = propagateAttributes({ sessionId: 'gen-3' }, function* () {
      try {
        yield 1;
      } finally {
        startEnd('finally');
      }
    });
    early.next();
    early.return(undefined);
    const thrown = propagateAttributes({ sessionId: 'gen-4' }, function* () {
      try {
        yield 1;
      } catch {
        startEnd('caught');
      }
    });
    thrown.next();
    thrown.throw(new Error('stop'));
    expect(seen).toEqual([1, 2]);
    const session = (name: string) => attrsOf(name)['gen_ai.conversation.id'];
    expect([session('step-1'), session('step-2'), session('async-1'), session('async-2')]).toEqual(['gen-1', 'gen-1', 'gen-2', 'gen-2']);
    expect([session('consumer-1'), session('consumer-2'), session('async-consumer-a')]).toEqual([undefined, undefined, undefined]);
    expect([session('finally'), session('caught')]).toEqual(['gen-3', 'gen-4']);
  });

  it('UT-PRP-010 the scoped generator is a real generator (sync and async), and each step keeps the consumer\'s active span as the parent', async () => {
    const gen = propagateAttributes({ sessionId: 'real' }, function* () {
      startEnd('inside');
      yield 1;
    });
    const asyncGen = propagateAttributes({ sessionId: 'real-async' }, async function* () {
      yield 1;
    });
    const genProto = Object.getPrototypeOf(Object.getPrototypeOf((function* () {})()));
    const asyncProto = Object.getPrototypeOf(Object.getPrototypeOf((async function* () {})()));
    expect(Object.prototype.toString.call(gen)).toBe('[object Generator]');
    expect(Object.prototype.toString.call(asyncGen)).toBe('[object AsyncGenerator]');
    expect(Object.getPrototypeOf(Object.getPrototypeOf(gen))).toBe(genProto);
    expect(Object.getPrototypeOf(Object.getPrototypeOf(asyncGen))).toBe(asyncProto);
    // The consumer's active span is the parent of the span the step starts.
    tracer().startActiveSpan('consumer', (consumer) => {
      expect(gen.next()).toEqual({ value: 1, done: false });
      consumer.end();
    });
    const inside = exporter.getFinishedSpans().find((s) => s.name === 'inside')!;
    const consumer = exporter.getFinishedSpans().find((s) => s.name === 'consumer')!;
    expect(inside.parentSpanContext?.spanId).toBe(consumer.spanContext().spanId);
    expect(inside.attributes['gen_ai.conversation.id']).toBe('real');
    expect(Array.from(gen)).toEqual([]);
    expect(await asyncGen.next()).toEqual({ value: 1, done: false });
    expect(await asyncGen.return(undefined)).toEqual({ value: undefined, done: true });
    // throw() reaches the async body, which can catch it, in the scope.
    const catching = propagateAttributes({ sessionId: 'async-throw' }, async function* () {
      try {
        yield 1;
      } catch {
        startEnd('async-caught');
        yield 2;
      }
    });
    await catching.next();
    expect(await catching.throw(new Error('stop'))).toEqual({ value: 2, done: false });
    expect(attrsOf('async-caught')['gen_ai.conversation.id']).toBe('async-throw');
  });

  it('UT-PRP-011 the body keeps its context across yields: the starting consumer span stays the parent at later steps, and asBaggage holds at every step', () => {
    const headers: Array<Record<string, string>> = [];
    const gen = propagateAttributes({ sessionId: 'carried', asBaggage: true }, function* () {
      startEnd('first-step');
      const h1: Record<string, string> = {};
      propagation.inject(context.active(), h1);
      headers.push(h1);
      yield 1;
      startEnd('second-step');
      const h2: Record<string, string> = {};
      propagation.inject(context.active(), h2);
      headers.push(h2);
      yield 2;
    });
    tracer().startActiveSpan('starting-consumer', (span) => {
      gen.next();
      span.end();
    });
    tracer().startActiveSpan('later-consumer', (span) => {
      gen.next();
      span.end();
    });
    const byName = (name: string) => exporter.getFinishedSpans().find((x) => x.name === name)!;
    const starting = byName('starting-consumer').spanContext().spanId;
    expect(byName('first-step').parentSpanContext?.spanId).toBe(starting);
    expect(byName('second-step').parentSpanContext?.spanId).toBe(starting);
    expect(byName('second-step').attributes['gen_ai.conversation.id']).toBe('carried');
    expect(headers.map((h) => h['baggage'])).toEqual(['gen_ai.conversation.id=carried', 'gen_ai.conversation.id=carried']);
  });
});
