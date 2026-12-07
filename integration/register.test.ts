// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * register() configurations end to end: env vars, per-signal endpoints and protocols, gzip,
 * custom exporters, logs off, side pipelines and re-registering, each checked by what lands in
 * otel-v1-apm-span-* and otel-v1-genai-evaluation*. Also the documented configuration errors.
 */

import { trace } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import type { BasicTracerProvider } from '../src/provider.js';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Op, register, score, withObserve, type RegisterOptions } from '../src/index.js';
import { getSdkLoggerProvider, setSdkLoggerProvider } from '../src/logs.js';
import { resetRegisterWarnings, resolveSignalEndpoint } from '../src/register.js';
import { attrs, OTLP_GRPC_URL, OTLP_HTTP_URL, resultsOf, spansOf, unique, waitFor } from './helpers.js';

const saved = { ...process.env };
const providers: BasicTracerProvider[] = [];

beforeEach(() => {
  process.env = { ...saved };
  for (const key of Object.keys(process.env)) if (key.startsWith('OTEL_')) delete process.env[key];
  resetRegisterWarnings();
});

afterEach(async () => {
  await Promise.all(providers.splice(0).map((p) => p.shutdown().catch(() => {})));
  // Reset the globals: each test's register() is then a first one (OpenTelemetry's first wins).
  trace.disable();
  logs.disable();
  setSdkLoggerProvider(undefined);
  process.env = { ...saved };
  vi.restoreAllMocks();
});

async function start(options: RegisterOptions): Promise<BasicTracerProvider> {
  const provider = (await register({ autoInstrument: false, ...options })) as unknown as BasicTracerProvider;
  providers.push(provider);
  return provider;
}

/** One agent span with an inline score, through the global pipeline. Returns its trace id. */
function emitAgentRun(scoreName: string): string {
  return withObserve('rt_agent', { op: Op.INVOKE_AGENT }, (span) => {
    score({ name: scoreName, value: 1 });
    return span.spanContext().traceId;
  });
}

const spanNamed = async (service: string, name: string) =>
  (await waitFor(() => spansOf(service), (s) => s.some((d) => d['name'] === name), { what: `span ${name} of ${service}` })).find(
    (d) => d['name'] === name,
  )!;
const resultNamed = async (service: string, name: string) =>
  (
    await waitFor(() => resultsOf(service), (r) => r.some((d) => attrs(d)['gen_ai.evaluation.name'] === name), {
      what: `result ${name} of ${service}`,
    })
  ).find((d) => attrs(d)['gen_ai.evaluation.name'] === name)!;

describe('register() from env vars', () => {
  it('IT-TRN-001 OTEL_EXPORTER_OTLP_ENDPOINT, _PROTOCOL, _HEADERS, _TIMEOUT and _COMPRESSION', async () => {
    const service = unique('it-reg-env');
    Object.assign(process.env, {
      OTEL_EXPORTER_OTLP_ENDPOINT: OTLP_HTTP_URL,
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_HEADERS: 'x-it=env',
      OTEL_EXPORTER_OTLP_TIMEOUT: '15000',
      OTEL_EXPORTER_OTLP_COMPRESSION: 'gzip',
    });
    const provider = await start({ serviceName: service, serviceVersion: '1.2.3', agentName: 'env_agent' });
    emitAgentRun('env_score');
    await provider.forceFlush();
    const span = await spanNamed(service, 'invoke_agent rt_agent');
    expect((span['resource'] as Record<string, Record<string, unknown>>)['attributes']['service.version']).toBe('1.2.3');
    const result = await resultNamed(service, 'env_score');
    expect(result['spanId']).toBe(span['spanId']);
    // The evaluated span names its agent; the register() default is for results without one.
    expect(attrs(result)['gen_ai.agent.name']).toBe('rt_agent');
  });

  it('IT-TRN-006 per-signal endpoints and protocols: traces over gRPC, logs over HTTP; bad env values warn and are ignored', async () => {
    const service = unique('it-reg-signal-env');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    Object.assign(process.env, {
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: OTLP_GRPC_URL,
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'grpc',
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${OTLP_HTTP_URL}/v1/logs`,
      OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'carrier-pigeon',
      OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: 'soon',
      OTEL_EXPORTER_OTLP_LOGS_COMPRESSION: 'brotli',
    });
    const provider = await start({ projectName: service });
    emitAgentRun('signal_env_score');
    await provider.forceFlush();
    await spanNamed(service, 'invoke_agent rt_agent');
    await resultNamed(service, 'signal_env_score');
    const messages = warn.mock.calls.map((c) => String(c[0]));
    expect(messages.some((m) => m.includes('OTEL_EXPORTER_OTLP_LOGS_PROTOCOL="carrier-pigeon"'))).toBe(true);
    expect(messages.some((m) => m.includes('OTEL_EXPORTER_OTLP_TRACES_TIMEOUT="soon"'))).toBe(true);
    expect(messages.some((m) => m.includes('OTEL_EXPORTER_OTLP_LOGS_COMPRESSION="brotli"'))).toBe(true);
  });

  it('IT-OTLP-001 OTEL_EXPORTER_OTLP_ENDPOINT with a grpc:// scheme selects gRPC for both signals', async () => {
    const service = unique('it-reg-grpc-env');
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = OTLP_GRPC_URL.replace(/^http:/, 'grpc:');
    const provider = await start({ serviceName: service, headers: { 'X-Upper': 'metadata' } });
    emitAgentRun('grpc_env_score');
    await provider.forceFlush();
    await spanNamed(service, 'invoke_agent rt_agent');
    await resultNamed(service, 'grpc_env_score');
  });
});

describe('register() from code', () => {
  it('IT-TRN-001 tracesEndpoint and logsEndpoint, gzip, unbatched', async () => {
    const service = unique('it-reg-signal-code');
    const provider = await start({
      serviceName: service,
      tracesEndpoint: `${OTLP_HTTP_URL}/v1/traces`,
      logsEndpoint: `${OTLP_HTTP_URL}/v1/logs`,
      compression: 'gzip',
      timeoutMillis: 20_000,
      batch: false,
      protocol: 'http',
    });
    emitAgentRun('code_score');
    await provider.forceFlush();
    await spanNamed(service, 'invoke_agent rt_agent');
    await resultNamed(service, 'code_score');
  });

  it('IT-TRN-007 a grpc:// endpoint in code wins over an http env protocol', async () => {
    const service = unique('it-reg-grpc-code');
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/protobuf';
    const provider = await start({ serviceName: service, endpoint: OTLP_GRPC_URL.replace(/^http:/, 'grpc:') });
    emitAgentRun('grpc_code_score');
    await provider.forceFlush();
    await spanNamed(service, 'invoke_agent rt_agent');
    await resultNamed(service, 'grpc_code_score');
  });

  it('IT-TRN-001 a custom span exporter and a custom OTLP logExporter', async () => {
    const service = unique('it-reg-custom');
    const spans = new InMemorySpanExporter();
    const provider = await start({
      serviceName: service,
      exporter: spans,
      logExporter: new OTLPLogExporter({ url: `${OTLP_HTTP_URL}/v1/logs` }),
      batch: false,
    });
    emitAgentRun('custom_score');
    await provider.forceFlush();
    expect(spans.getFinishedSpans().map((s) => s.name)).toEqual(['invoke_agent rt_agent']);
    const result = await resultNamed(service, 'custom_score');
    // A whole-number score goes out as a double through the wrapped OTLP log exporter.
    expect(attrs(result)['gen_ai.evaluation.score.value']).toBe(1);
  });

  it('IT-CFG-004 a custom span exporter without a logs destination warns, once per process', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await start({ exporter: new InMemorySpanExporter() });
    expect(getSdkLoggerProvider()).toBeUndefined();
    await start({ exporter: new InMemorySpanExporter() });
    expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('no logs destination'))).toHaveLength(1);
  });

  it('a custom exporter with no logs destination drops the previous logs pipeline, after the globals are reset', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await start({ serviceName: unique('it-reg-before-custom'), endpoint: OTLP_HTTP_URL });
    const previous = getSdkLoggerProvider();
    expect(logs.getLoggerProvider()).toBe(previous);
    trace.disable();
    await start({ exporter: new InMemorySpanExporter() });
    expect(getSdkLoggerProvider()).toBeUndefined();
    expect(logs.getLoggerProvider()).not.toBe(previous);
  });

  it('IT-TRN-008 the logs resource carries the service attributes and merges another resource over them', async () => {
    const memory = new InMemoryLogRecordExporter();
    const service = unique('it-reg-resource');
    await start({ serviceName: service, serviceVersion: '2.0.0', exporter: new InMemorySpanExporter(), logExporter: memory, batch: false });
    score({ name: 'resource_score', value: 1 });
    const resource = memory.getFinishedLogRecords()[0].resource;
    expect(resource.getRawAttributes()).toEqual([['service.name', service], ['service.version', '2.0.0']]);
    expect(resource.merge(null)).toBe(resource);
    expect(resource.merge(resourceFromAttributes({ 'deployment.environment': 'it' })).attributes).toEqual({
      'service.name': service,
      'service.version': '2.0.0',
      'deployment.environment': 'it',
    });
  });

  it('IT-TRN-009 with nothing configured, exports to the OTel default endpoints', () => {
    expect(resolveSignalEndpoint('traces', {})).toEqual({ url: 'http://localhost:4318/v1/traces', protocol: 'http' });
    expect(resolveSignalEndpoint('logs', { protocol: 'grpc' })).toEqual({ url: 'http://localhost:4317', protocol: 'grpc' });
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = 'grpcs://collector.example:4317';
    expect(resolveSignalEndpoint('traces', {})).toEqual({ url: 'https://collector.example:4317', protocol: 'grpc' });
  });

  it('IT-TRN-002 the service name comes from OTEL_SERVICE_NAME', async () => {
    const service = unique('it-reg-env-service');
    process.env.OTEL_SERVICE_NAME = service;
    try {
      const provider = await start({ endpoint: OTLP_HTTP_URL, batch: false });
      emitAgentRun('env_service_score');
      await provider.forceFlush();
      const span = await spanNamed(service, 'invoke_agent rt_agent');
      expect((span['resource'] as Record<string, Record<string, unknown>>)['attributes']['service.name']).toBe(service);
      await resultNamed(service, 'env_service_score');
    } finally {
      delete process.env.OTEL_SERVICE_NAME;
    }
  });

  it('IT-TRN-003 projectName is an alias of serviceName', async () => {
    const service = unique('it-reg-project');
    const provider = await start({ projectName: service, endpoint: OTLP_HTTP_URL, batch: false });
    emitAgentRun('project_score');
    await provider.forceFlush();
    const span = await spanNamed(service, 'invoke_agent rt_agent');
    expect((span['resource'] as Record<string, Record<string, unknown>>)['attributes']['service.name']).toBe(service);
    await resultNamed(service, 'project_score');
  });

  it('IT-AUTO-004 auto-instrumentation with nothing to instrument still traces', async () => {
    const service = unique('it-reg-auto-none');
    const provider = await start({ serviceName: service, endpoint: OTLP_HTTP_URL, batch: false, autoInstrument: { openai: false, awsSdk: false } });
    emitAgentRun('auto_none_score');
    await provider.forceFlush();
    await spanNamed(service, 'invoke_agent rt_agent');
    await resultNamed(service, 'auto_none_score');
  });

  it('IT-TRN-005 logs: false exports spans only', async () => {
    const service = unique('it-reg-nologs');
    const provider = await start({ serviceName: service, endpoint: OTLP_HTTP_URL, logs: false });
    expect(getSdkLoggerProvider()).toBeUndefined();
    emitAgentRun('dropped_score');
    await provider.forceFlush();
    await spanNamed(service, 'invoke_agent rt_agent');
    expect(await resultsOf(service)).toEqual([]);
  });

  it('IT-CFG-005 keeps a LoggerProvider the app registered globally, and score() uses it', async () => {
    const appLogs = new InMemoryLogRecordExporter();
    const appProvider = new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: appLogs })] });
    logs.setGlobalLoggerProvider(appProvider);
    await start({ serviceName: unique('it-reg-applogs'), endpoint: OTLP_HTTP_URL });
    expect(getSdkLoggerProvider()).toBeUndefined();
    score({ name: 'to_app_logs', value: 1 });
    expect(appLogs.getFinishedLogRecords().map((r) => r.attributes['gen_ai.evaluation.name'])).toEqual(['to_app_logs']);
    await appProvider.shutdown();
  });
});

describe('several register() calls', () => {
  it('IT-CFG-016 a setGlobal: false pipeline next to the main one sends its results to the main logs pipeline, and warns that its own logExporter is not used', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mainService = unique('it-reg-main-logs');
    const main = await start({ serviceName: mainService, endpoint: OTLP_HTTP_URL, batch: false });
    const sideLogs = new InMemoryLogRecordExporter();
    const side = await start({ serviceName: unique('it-reg-side-logs'), exporter: new InMemorySpanExporter(), logExporter: sideLogs, batch: false, setGlobal: false });
    side.getTracer('side').startActiveSpan('side work', (span) => {
      score({ name: 'side_result', value: 1 });
      span.end();
    });
    await main.forceFlush();
    await resultNamed(mainService, 'side_result');
    expect(sideLogs.getFinishedLogRecords()).toEqual([]);
    expect(warn.mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringContaining('logExporter / logsEndpoint are not used'));
    // A second side pipeline with its own logs destination: warned once per process.
    const before = warn.mock.calls.length;
    await start({ serviceName: unique('it-reg-side-logs-2'), exporter: new InMemorySpanExporter(), logExporter: new InMemoryLogRecordExporter(), setGlobal: false });
    expect(warn.mock.calls.length).toBe(before);
  });

  it('IT-TRN-004 a setGlobal: false side pipeline exports its own spans and keeps the main logs pipeline', async () => {
    const mainService = unique('it-reg-main');
    const sideService = unique('it-reg-side');
    const main = await start({ serviceName: mainService, endpoint: OTLP_HTTP_URL, agentName: 'main_agent' });
    const mainLogs = getSdkLoggerProvider();
    const side = await start({
      serviceName: sideService,
      setGlobal: false,
      exporter: new OTLPTraceExporter({ url: `${OTLP_HTTP_URL}/v1/traces` }),
      logExporter: new InMemoryLogRecordExporter(),
      agentName: 'ignored_side_agent',
    });
    expect(getSdkLoggerProvider()).toBe(mainLogs);
    // Without a logs destination of its own, a side pipeline sets up no logs at all.
    await start({ serviceName: unique('it-reg-side-nologs'), setGlobal: false, exporter: new InMemorySpanExporter() });
    expect(getSdkLoggerProvider()).toBe(mainLogs);
    side.getTracer('side').startSpan('side_work').end();
    const traceId = emitAgentRun('main_score');
    // A trace-level result reads no span, so it carries the register() default agent.
    score({ name: 'main_trace_score', value: 1, traceId });
    await Promise.all([main.forceFlush(), side.forceFlush()]);
    await spanNamed(sideService, 'side_work');
    await spanNamed(mainService, 'invoke_agent rt_agent');
    await resultNamed(mainService, 'main_score');
    const traceLevel = await resultNamed(mainService, 'main_trace_score');
    expect(traceLevel['traceId']).toBe(traceId);
    expect(attrs(traceLevel)['gen_ai.agent.name']).toBe('main_agent');
  });

  it('IT-CFG-015 a second global register() keeps the logs pipeline of the first: results go to the first service', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = unique('it-reg-first');
    const second = unique('it-reg-second');
    const provider = await start({ serviceName: first, endpoint: OTLP_HTTP_URL, batch: false });
    const firstLogs = getSdkLoggerProvider();
    expect(await start({ serviceName: second, endpoint: OTLP_HTTP_URL, batch: false })).toBe(provider);
    expect(warn.mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringContaining('register() was already called'));
    expect(getSdkLoggerProvider()).toBe(firstLogs);
    expect(logs.getLoggerProvider()).toBe(firstLogs);
    score({ name: 'after_reregister', value: 1 });
    await provider.forceFlush();
    await resultNamed(first, 'after_reregister');
    expect(await resultsOf(second)).toEqual([]);
  });
});

/** [what is wrong, register() options, env vars, the error]. */
const REJECTED: Array<[string, RegisterOptions, Record<string, string>, RegExp]> = [
  ['protocol http/json', { protocol: 'http/json' as never }, {}, /"http\/json" is not supported/],
  ['an unknown protocol', { protocol: 'smoke-signals' as never }, {}, /protocol must be/],
  ['OTEL_EXPORTER_OTLP_PROTOCOL=http/json', {}, { OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json' }, /OTEL_EXPORTER_OTLP_PROTOCOL="http\/json"/],
  ['sigv4 over gRPC', { endpoint: OTLP_GRPC_URL, protocol: 'grpc', sigv4: { region: 'us-east-1' } }, {}, /sigv4 signs OTLP\/HTTP/],
  ['sigv4 with logs over gRPC', { exporter: new InMemorySpanExporter(), logsEndpoint: 'grpc://127.0.0.1:1', sigv4: { region: 'us-east-1' } }, {}, /logs resolved to gRPC/],
  ['endpoint ending in /v1/traces', { endpoint: `${OTLP_HTTP_URL}/v1/traces` }, {}, /ends in \/v1\/traces/],
  ['tracesEndpoint alone', { tracesEndpoint: `${OTLP_HTTP_URL}/v1/traces` }, {}, /tracesEndpoint was passed without logsEndpoint/],
  ['logsEndpoint alone', { logsEndpoint: `${OTLP_HTTP_URL}/v1/logs` }, {}, /logsEndpoint was passed without tracesEndpoint/],
  ['an invalid compression', { endpoint: OTLP_HTTP_URL, compression: 'brotli' as never }, {}, /compression must be/],
  ['an invalid timeout', { endpoint: OTLP_HTTP_URL, timeoutMillis: -1 }, {}, /timeoutMillis must be a positive number/],
  ['a protocol that contradicts the URL scheme', { endpoint: 'grpc://127.0.0.1:39317', protocol: 'http' }, {}, /Conflicting protocol: endpoint 'grpc:\/\/127.0.0.1:39317'/],
  ['sigv4 that is not an object', { endpoint: OTLP_HTTP_URL, sigv4: 'osis' as never }, {}, /sigv4 must be true or an object/],
  ['unknown sigv4 keys', { endpoint: OTLP_HTTP_URL, sigv4: { region: 'us-east-1', secret: 'x' } as never }, {}, /Unknown sigv4 keys \["secret"\]/],
];

describe('register() configuration errors', () => {
  it.each(REJECTED)('IT-CFG-001 rejects %s', async (_name, options, env, message) => {
    Object.assign(process.env, env);
    await expect(register({ autoInstrument: false, setGlobal: false, ...options })).rejects.toThrow(message);
  });

  it('IT-CFG-002 rejects OTEL_EXPORTER_OTLP_ENDPOINT ending in a signal path', async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `${OTLP_HTTP_URL}/v1/logs/`;
    await expect(register({ autoInstrument: false, setGlobal: false })).rejects.toThrow(/OTEL_EXPORTER_OTLP_ENDPOINT .* ends in \/v1\/logs/);
  });
});
