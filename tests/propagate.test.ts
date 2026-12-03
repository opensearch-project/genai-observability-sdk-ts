// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { context, propagation, trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { propagateAttributes, resetPropagation, baggageKeyPredicate, PROPAGATED_KEYS } from '../src/propagate.js';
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

  it('UT-PRP-005 baggage set directly (Strands baggage_attributes style) is stamped the same; other keys only by the predicate', () => {
    const bag = propagation.createBaggage({
      'gen_ai.conversation.id': { value: 'direct' },
      'app.flag': { value: 'on' },
      'other.key': { value: 'no' },
    });
    context.with(propagation.setBaggage(context.active(), bag), () => startEnd('direct'));
    const a = attrsOf('direct');
    expect(a['gen_ai.conversation.id']).toBe('direct');
    expect(a['app.flag']).toBe('on');
    expect(a['other.key']).toBeUndefined();
    expect(PROPAGATED_KEYS).toEqual(['gen_ai.conversation.id', 'user.id', 'gen_ai.agent.version']);
    expect(baggageKeyPredicate()('other.key')).toBe(false);
  });

  it('UT-PRP-006 the attributes cross services in the W3C baggage header', () => {
    const headers: Record<string, string> = {};
    propagateAttributes({ sessionId: 'conv-x', userId: 'u-x' }, () => {
      tracer().startActiveSpan('client', (span) => {
        propagation.inject(context.active(), headers);
        span.end();
      });
    });
    expect(headers['baggage']).toContain('gen_ai.conversation.id=conv-x');
    // The receiving service extracts the context from the request headers.
    const incoming = propagation.extract(context.active(), headers);
    context.with(incoming, () => startEnd('server'));
    expect(attrsOf('server')).toMatchObject({ 'gen_ai.conversation.id': 'conv-x', 'user.id': 'u-x' });
    expect(trace.getSpanContext(incoming)?.isRemote).toBe(true);
  });
});
