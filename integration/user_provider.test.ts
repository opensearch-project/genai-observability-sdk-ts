// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * evaluate() with a tracer provider the application set up itself (no register()): evaluate()
 * adds the TestCaseSpanProcessor, or finds the one the app passed, and stamps the agent root
 * spans that reach OpenSearch. Also overlapping evaluate() runs, and a provider that cannot take
 * processors.
 */

import { context, ROOT_CONTEXT, trace, TraceFlags } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { BasicTracerProvider } from '../src/provider.js';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Benchmark,
  evaluate,
  observe,
  Op,
  score,
  sendScoresAsDouble,
  TestCaseSpanProcessor,
  TraceOnlyContextProcessor,
} from '../src/index.js';
import { attrs, EVALUATION_INDEX, OTLP_HTTP_URL, search, spansOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-user-provider');
let tracerProvider: BasicTracerProvider;
let loggerProvider: LoggerProvider;

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  tracerProvider = new BasicTracerProvider({ resource: resourceFromAttributes({ 'service.name': SERVICE }) });
  tracerProvider.addSpanProcessor(new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${OTLP_HTTP_URL}/v1/traces` }) }));
  tracerProvider.register();
  // The logs SDK (0.2xx) takes a 2.x resource; the default one is enough here, results are
  // found by suite name.
  const logExporter = new OTLPLogExporter({ url: `${OTLP_HTTP_URL}/v1/logs` });
  // Whole-number scores as doubles, as register() does for its own exporters.
  expect(sendScoresAsDouble(logExporter)).toBe(true);
  loggerProvider = new LoggerProvider({
    processors: [new TraceOnlyContextProcessor(), new BatchLogRecordProcessor({ exporter: logExporter })],
  });
  logs.setGlobalLoggerProvider(loggerProvider);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterAll(async () => {
  vi.restoreAllMocks();
  await Promise.all([tracerProvider?.shutdown(), loggerProvider?.shutdown()]);
});

const agent = (name: string) =>
  observe({ name, op: Op.INVOKE_AGENT }, async (q: string) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The agent names itself on its span: that name wins over the declared one.
    trace.getActiveSpan()!.setAttribute('gen_ai.agent.name', `${name}_self`);
    return `answer:${q}`;
  });

describe('a provider the application set up', () => {
  it('IT-RUN-004 IT-RUN-005 evaluate() adds the TestCaseSpanProcessor and stamps overlapping runs apart', async () => {
    const [a, b] = await Promise.all([
      evaluate({ name: 'suite-a', task: (q) => agent('agent_a')(String(q)), data: [{ input: 'qa', caseId: 'a1' }], scores: [() => 1], agentName: 'declared' }),
      evaluate({ name: 'suite-b', task: (q) => agent('agent_b')(String(q)), data: [{ input: 'qb', caseId: 'b1' }], scores: [() => 1] }),
    ]);
    // Calling it again finds the processor it added.
    await evaluate({ name: 'suite-c', task: (q) => agent('agent_c')(String(q)), data: [{ input: 'qc', caseId: 'c1' }], scores: [] });
    await Promise.all([tracerProvider.forceFlush(), loggerProvider.forceFlush()]);

    const spans = await waitFor(() => spansOf(SERVICE), (s) => s.length >= 3, { what: 'the user provider spans' });
    const rootOf = (caseId: string) => spans.find((s) => attrs(s)['test.case.id'] === caseId)!;
    expect(attrs(rootOf('a1'))).toMatchObject({ 'test.suite.name': 'suite-a', 'gen_ai.agent.name': 'agent_a_self' });
    expect(attrs(rootOf('b1'))['test.suite.name']).toBe('suite-b');
    expect(attrs(rootOf('c1'))['test.suite.name']).toBe('suite-c');
    expect(a.cases[0].spanId).toBe(rootOf('a1')['spanId']);
    expect(b.cases[0].spanId).toBe(rootOf('b1')['spanId']);

    const results = await waitFor(
      () => search(EVALUATION_INDEX, { terms: { 'attributes.test.suite.run.id': [a.summary.runId, b.summary.runId] } }),
      (r) => r.length >= 2,
      { what: 'the user provider results' },
    );
    const forA = results.find((r) => attrs(r)['test.case.id'] === 'a1')!;
    expect(forA['spanId']).toBe(a.cases[0].spanId);
    // The declared agent goes on the results, the span keeps its own name.
    expect(attrs(forA)['gen_ai.agent.name']).toBe('declared');
  });

  it('IT-RUN-006 a provider the app built with a TestCaseSpanProcessor is used as is', async () => {
    // An OTel JS 2.x provider takes its processors at construction.
    const own = new TracerProvider({
      resource: resourceFromAttributes({ 'service.name': SERVICE }),
      spanProcessors: [
        new TestCaseSpanProcessor(),
        new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${OTLP_HTTP_URL}/v1/traces` }) }),
      ],
    });
    trace.disable();
    trace.setGlobalTracerProvider(own);
    try {
      const result = await evaluate({ name: 'suite-own', task: (q) => agent('agent_own')(String(q)), data: [{ input: 'q', caseId: 'own1' }], scores: [] });
      const processors = (own as unknown as { _activeSpanProcessor: { _spanProcessors: unknown[] } })._activeSpanProcessor
        ._spanProcessors;
      expect(processors.filter((p) => p instanceof TestCaseSpanProcessor)).toHaveLength(1);
      await own.forceFlush();
      const spans = await waitFor(
        async () => (await spansOf(SERVICE)).filter((s) => attrs(s)['test.case.id'] === 'own1'),
        undefined,
        { what: 'the own provider span' },
      );
      expect(spans[0]['spanId']).toBe(result.cases[0].spanId);
    } finally {
      await own.shutdown();
      trace.disable();
      tracerProvider.register();
    }
  });

  it('IT-EVL-024 evaluate() and Benchmark.case() on a global provider without addSpanProcessor warn once, with the shared text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    trace.disable();
    // No SDK provider at all: nothing to stamp, and nothing to warn about.
    await evaluate({ name: 'no-provider', task: (q) => String(q), data: [{ input: 'q' }], scores: [] });
    expect(warn).not.toHaveBeenCalled();
    // Like an OTel JS 2.x provider: no addSpanProcessor().
    trace.setGlobalTracerProvider({ getTracer: (...args) => tracerProvider.getTracer(...args) });
    try {
      for (let i = 0; i < 2; i++) {
        await evaluate({ name: 'no-processor', task: (q) => String(q), data: [{ input: 'q' }], scores: [] });
      }
      const bench = new Benchmark('no-processor-bench');
      bench.case({ caseId: 'c1' }, () => 'out');
      vi.spyOn(console, 'log').mockImplementation(() => {});
      bench.close();
      const warnings = warn.mock.calls.filter((c) => String(c[0]).includes('has no addSpanProcessor'));
      expect(warnings).toEqual([
        ['evaluate(): the global TracerProvider has no addSpanProcessor; agent spans will not be stamped with test.* attributes'],
      ]);
    } finally {
      warn.mockRestore();
      trace.disable();
      tracerProvider.register();
    }
  });
});

describe('no tracer provider', () => {
  it('IT-EDGE-005 an offline run without a tracer provider still returns local results', async () => {
    trace.disable();
    try {
      const result = await evaluate({ name: 'no-provider-local', task: (q) => `echo:${String(q)}`, data: [{ input: 'q', caseId: 'local-1' }], scores: [() => 1] });
      expect(result.cases[0]).toMatchObject({ caseId: 'local-1', output: 'echo:q', resultStatus: 'scored', scores: { score: 1 } });
      expect(result.cases[0].traceId).toBeUndefined();
      expect(result.summary).toMatchObject({ totalCases: 1, scoredCount: 1 });
    } finally {
      trace.disable();
      tracerProvider.register();
    }
  });
});

describe('a LoggerProvider without TraceOnlyContextProcessor', () => {
  it('IT-EVL-023 warns once that a trace-level result lost its trace id', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bare = new LoggerProvider({ processors: [] });
    logs.disable();
    logs.setGlobalLoggerProvider(bare);
    try {
      score({ name: 'lost', value: 1, traceId: '0123456789abcdef0123456789abcdef' });
      score({ name: 'lost', value: 1, traceId: '0123456789abcdef0123456789abcdef' });
      const lost = warn.mock.calls.filter((c) => String(c[0]).includes('add TraceOnlyContextProcessor'));
      expect(lost).toHaveLength(1);
    } finally {
      warn.mockRestore();
      logs.disable();
      logs.setGlobalLoggerProvider(loggerProvider);
      await bare.shutdown();
    }
  });
});

describe('the case root', () => {
  it('IT-RUN-007 a root started in the task context replaces one attached as the only running case', async () => {
    const remote = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: '1'.repeat(32),
      spanId: '2'.repeat(16),
      traceFlags: TraceFlags.SAMPLED,
      isRemote: true,
    });
    let agentSpanId = '';
    const result = await evaluate({
      name: 'replace-root',
      task: async () => {
        // A handler span from a remote parent, outside the case context: attached first.
        const handler = trace.getTracer('it').startSpan('handler', {}, remote);
        handler.end();
        // Then the agent, in the task's own context: it becomes the case root.
        return trace.getTracer('it').startActiveSpan('agent', (span) => {
          agentSpanId = span.spanContext().spanId;
          span.end();
          return 'ok';
        });
      },
      data: [{ input: 'q' }],
      scores: [],
    });
    expect(result.cases[0].spanId).toBe(agentSpanId);
  });
});

describe('agent identity on the case root', () => {
  it("IT-RUN-008 the agent's own name on its span wins over the declared one", async () => {
    let name: unknown;
    await evaluate({
      name: 'own-name',
      agentName: 'declared',
      agentVersion: '9',
      task: () =>
        trace.getTracer('it').startActiveSpan('invoke_agent own', { attributes: { 'gen_ai.agent.name': 'own' } }, (span) => {
          span.end();
          name = (span as unknown as { attributes: Record<string, unknown> }).attributes;
          return 'ok';
        }),
      data: [{ input: 'q' }],
      scores: [],
    });
    expect(name).toMatchObject({ 'gen_ai.agent.name': 'own', 'gen_ai.agent.version': '9', 'test.suite.name': 'own-name' });
  });
});
