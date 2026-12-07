// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * The tracer provider register() returns keeps the OTel JS 1.x BasicTracerProvider members on
 * the OTel JS 2.x TracerProvider: addSpanProcessor(), getActiveSpanProcessor(), register()
 * and resource.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { context, propagation, trace, ROOT_CONTEXT } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { InMemorySpanExporter, SimpleSpanProcessor, type SpanProcessor } from '@opentelemetry/sdk-trace';
import { BasicTracerProvider } from '../src/provider.js';

afterEach(() => {
  trace.disable();
  propagation.disable();
  context.disable();
});

describe('BasicTracerProvider (OTel JS 1.x members on 2.x)', () => {
  it('a processor added after construction sees the spans started from then on, with the given ones', async () => {
    const first = new InMemorySpanExporter();
    const later = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: first })] });
    provider.getTracer('t').startSpan('before').end();
    provider.addSpanProcessor(new SimpleSpanProcessor({ exporter: later }));
    provider.getTracer('t').startSpan('after').end();
    expect(first.getFinishedSpans().map((s) => s.name)).toEqual(['before', 'after']);
    expect(later.getFinishedSpans().map((s) => s.name)).toEqual(['after']);
    await provider.shutdown();
  });

  it('the active processor runs every hook of the added processors, onEnding where they have it', async () => {
    const calls: string[] = [];
    const recorder = (name: string, ending: boolean): SpanProcessor => ({
      onStart: () => calls.push(`${name}.start`),
      ...(ending ? { onEnding: () => calls.push(`${name}.ending`) } : {}),
      onEnd: () => calls.push(`${name}.end`),
      forceFlush: async () => void calls.push(`${name}.flush`),
      shutdown: async () => void calls.push(`${name}.shutdown`),
    });
    const provider = new BasicTracerProvider();
    provider.addSpanProcessor(recorder('a', true));
    provider.addSpanProcessor(recorder('b', false));
    provider.getTracer('t').startSpan('s', {}, ROOT_CONTEXT).end();
    await provider.getActiveSpanProcessor().forceFlush();
    await provider.shutdown();
    expect(calls).toEqual([
      'a.start', 'b.start', 'a.ending', 'a.end', 'b.end', 'a.flush', 'b.flush', 'a.shutdown', 'b.shutdown',
    ]);
  });

  it('resource is the given one, else the OTel default resource', () => {
    const given = resourceFromAttributes({ 'service.name': 'svc' });
    expect(new BasicTracerProvider({ resource: given }).resource).toBe(given);
    expect(new BasicTracerProvider().resource.attributes['telemetry.sdk.language']).toBe('nodejs');
  });

  it('register() sets the global provider and the W3C propagators, and a context manager when given', () => {
    const provider = new BasicTracerProvider();
    const manager = new AsyncLocalStorageContextManager().enable();
    const setManager = vi.spyOn(context, 'setGlobalContextManager');
    provider.register({ contextManager: manager });
    expect((trace.getTracerProvider() as unknown as { getDelegate(): unknown }).getDelegate()).toBe(provider);
    expect(propagation.fields()).toEqual(expect.arrayContaining(['traceparent', 'tracestate', 'baggage']));
    expect(setManager).toHaveBeenCalledWith(manager);
    setManager.mockRestore();
  });

  it('register() with propagator null and no context manager leaves both alone', () => {
    const setPropagator = vi.spyOn(propagation, 'setGlobalPropagator');
    const setManager = vi.spyOn(context, 'setGlobalContextManager');
    new BasicTracerProvider().register({ propagator: null, contextManager: null });
    expect(setPropagator).not.toHaveBeenCalled();
    expect(setManager).not.toHaveBeenCalled();
    setPropagator.mockRestore();
    setManager.mockRestore();
  });
});
