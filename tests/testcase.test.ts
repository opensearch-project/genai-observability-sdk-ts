// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { describe, it, expect, afterEach, vi } from 'vitest';
import { ROOT_CONTEXT, trace, TraceFlags, type SpanContext } from '@opentelemetry/api';
import { BasicTracerProvider } from '../src/provider.js';
import { type Span } from '@opentelemetry/sdk-trace';
import {
  TEST_CASE_KEY,
  TestCaseSpanProcessor,
  enterEvaluateRun,
  enterTestCase,
  ensureGlobalTestCaseProcessor,
  installTestCaseProcessor,
  NO_SPAN_PROCESSOR_MESSAGE,
  type ActiveTestCase,
} from '../src/testcase.js';

interface FakeSpanInit {
  spanId: string;
  parentSpanId?: string;
  parentSpanContext?: SpanContext;
  attributes?: Record<string, unknown>;
}

/** A span double exposing only what TestCaseSpanProcessor reads and writes. */
function fakeSpan(init: FakeSpanInit): Span & { set: Record<string, unknown> } {
  const set: Record<string, unknown> = {};
  const span = {
    set,
    parentSpanId: init.parentSpanId,
    parentSpanContext: init.parentSpanContext,
    attributes: init.attributes,
    spanContext: () => ({ traceId: 'a'.repeat(32), spanId: init.spanId, traceFlags: TraceFlags.SAMPLED }),
    setAttribute: (key: string, value: unknown) => {
      set[key] = value;
      return span;
    },
  };
  return span as unknown as Span & { set: Record<string, unknown> };
}

function newCase(attributes: Record<string, string> = { 'test.case.id': 'c1' }): ActiveTestCase {
  return { attributes, seen: new Set() };
}

describe('enterEvaluateRun', () => {
  it('UT-EVL-013 ends a run only once, so a second end call does not unblock another run', () => {
    const processor = new TestCaseSpanProcessor();
    const testCase = newCase();
    const leaveCase = enterTestCase(testCase);
    const leaveA = enterEvaluateRun();
    const leaveB = enterEvaluateRun();
    leaveA();
    leaveA();
    // B plus this run make two active runs, so no span is attached by the only-running-case rule.
    // Had the repeated leaveA() been counted, only one run would be active here.
    const blocked = enterEvaluateRun();
    processor.onStart(fakeSpan({ spanId: '1'.repeat(16) }), ROOT_CONTEXT);
    expect(testCase.root).toBeUndefined();
    blocked();
    processor.onStart(fakeSpan({ spanId: '2'.repeat(16) }), ROOT_CONTEXT);
    expect(testCase.root?.spanId).toBe('2'.repeat(16));
    leaveB();
    leaveCase();
  });
});

describe('TestCaseSpanProcessor', () => {
  it('UT-EVL-013 reads the parent from parentSpanContext (OTel JS 2.x spans)', () => {
    const processor = new TestCaseSpanProcessor();
    const testCase = newCase();
    const ctx = ROOT_CONTEXT.setValue(TEST_CASE_KEY, testCase);
    const root = fakeSpan({ spanId: '1'.repeat(16) });
    processor.onStart(root, ctx);
    const child = fakeSpan({
      spanId: '2'.repeat(16),
      parentSpanContext: { traceId: 'a'.repeat(32), spanId: '1'.repeat(16), traceFlags: TraceFlags.SAMPLED },
    });
    processor.onStart(child, ctx);
    expect(root.set['test.case.id']).toBe('c1');
    expect(child.set).toEqual({});
    expect(testCase.root?.spanId).toBe('1'.repeat(16));
  });

  it('UT-EVL-013 treats a span with a parent and no parent context as having a local parent', () => {
    const processor = new TestCaseSpanProcessor();
    const testCase = newCase();
    const leave = enterTestCase(testCase);
    const span = fakeSpan({ spanId: '3'.repeat(16), parentSpanId: '4'.repeat(16) });
    processor.onStart(span, undefined as unknown as typeof ROOT_CONTEXT);
    leave();
    expect(span.set).toEqual({});
    expect(testCase.root).toBeUndefined();
  });

  it('UT-EVL-013 stamps a root span that does not expose its attributes', () => {
    const processor = new TestCaseSpanProcessor();
    const testCase = newCase({ 'test.case.id': 'c2', 'gen_ai.agent.name': 'declared' });
    const span = fakeSpan({ spanId: '5'.repeat(16), attributes: undefined });
    processor.onStart(span, ROOT_CONTEXT.setValue(TEST_CASE_KEY, testCase));
    expect(span.set).toEqual({ 'test.case.id': 'c2', 'gen_ai.agent.name': 'declared' });
  });

  it("UT-EVL-013 keeps the agent identity already on the span and attaches a remote-parent span to the only case", () => {
    const processor = new TestCaseSpanProcessor();
    const testCase = newCase({ 'test.case.id': 'c3', 'gen_ai.agent.name': 'declared' });
    const leave = enterTestCase(testCase);
    const remote = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: 'b'.repeat(32),
      spanId: '6'.repeat(16),
      traceFlags: TraceFlags.SAMPLED,
      isRemote: true,
    });
    const span = fakeSpan({ spanId: '7'.repeat(16), parentSpanId: '6'.repeat(16), attributes: { 'gen_ai.agent.name': 'real' } });
    processor.onStart(span, remote);
    leave();
    expect(span.set).toEqual({ 'test.case.id': 'c3' });
    expect(testCase.root?.spanId).toBe('7'.repeat(16));
    expect(testCase.rootAttached).toBe(true);
    // A root started in the task's context then wins the case trace.
    processor.onStart(fakeSpan({ spanId: '9'.repeat(16) }), ROOT_CONTEXT.setValue(TEST_CASE_KEY, testCase));
    expect(testCase.root?.spanId).toBe('9'.repeat(16));
    expect(testCase.rootAttached).toBe(false);
  });

  it('UT-EVL-013 flushes and shuts down as no-ops', async () => {
    const processor = new TestCaseSpanProcessor();
    expect(processor.onEnd(fakeSpan({ spanId: '8'.repeat(16) }) as never)).toBeUndefined();
    await expect(processor.forceFlush()).resolves.toBeUndefined();
    await expect(processor.shutdown()).resolves.toBeUndefined();
  });
});

describe('installTestCaseProcessor', () => {
  it('UT-EVL-013 refuses a missing or non-object provider', () => {
    expect(installTestCaseProcessor(undefined)).toBe(false);
    expect(installTestCaseProcessor(null)).toBe(false);
    expect(installTestCaseProcessor('provider')).toBe(false);
  });

  it('UT-EVL-013 refuses a provider that cannot take span processors', () => {
    expect(installTestCaseProcessor({ getTracer: () => undefined })).toBe(false);
  });

  it('UT-EVL-013 accepts a provider that already has the processor without adding another', () => {
    const addSpanProcessor = vi.fn();
    const provider = { addSpanProcessor, _registeredSpanProcessors: [new TestCaseSpanProcessor()] };
    expect(installTestCaseProcessor(provider)).toBe(true);
    expect(addSpanProcessor).not.toHaveBeenCalled();
  });

  it('UT-EVL-013 adds the processor once', () => {
    const addSpanProcessor = vi.fn();
    const provider = { addSpanProcessor };
    expect(installTestCaseProcessor(provider)).toBe(true);
    expect(installTestCaseProcessor(provider)).toBe(true);
    expect(addSpanProcessor).toHaveBeenCalledTimes(1);
    expect(addSpanProcessor.mock.calls[0][0]).toBeInstanceOf(TestCaseSpanProcessor);
  });
});

describe('ensureGlobalTestCaseProcessor', () => {
  afterEach(() => {
    trace.disable();
    vi.restoreAllMocks();
  });

  it('UT-EVL-013 does nothing and does not warn when no SDK provider is registered', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    ensureGlobalTestCaseProcessor();
    expect(warn).not.toHaveBeenCalled();
  });

  it('UT-EVL-013 adds the processor to a registered provider once', () => {
    const provider = new BasicTracerProvider();
    const add = vi.spyOn(provider, 'addSpanProcessor');
    trace.setGlobalTracerProvider(provider);
    ensureGlobalTestCaseProcessor();
    ensureGlobalTestCaseProcessor();
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('UT-EVL-013 uses the global provider itself when it is not a proxy', () => {
    const addSpanProcessor = vi.fn();
    const provider = { addSpanProcessor, getTracer: () => trace.getTracer('x') };
    vi.spyOn(trace, 'getTracerProvider').mockReturnValue(provider as unknown as ReturnType<typeof trace.getTracerProvider>);
    ensureGlobalTestCaseProcessor();
    expect(addSpanProcessor).toHaveBeenCalledTimes(1);
  });

  it('UT-EVL-043 evaluate() on a tracer provider without addSpanProcessor warns once, with the shared text', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    trace.setGlobalTracerProvider({ getTracer: () => trace.getTracer('x') });
    ensureGlobalTestCaseProcessor();
    ensureGlobalTestCaseProcessor();
    expect(warn.mock.calls).toEqual([[NO_SPAN_PROCESSOR_MESSAGE]]);
    expect(NO_SPAN_PROCESSOR_MESSAGE).toBe(
      'evaluate(): the global TracerProvider has no addSpanProcessor; agent spans will not be stamped with test.* attributes',
    );
  });
});
