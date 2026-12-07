// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { trace, ROOT_CONTEXT, TraceFlags } from '@opentelemetry/api';
import { SeverityNumber } from '@opentelemetry/api-logs';
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
  type LogRecordExporter,
} from '@opentelemetry/sdk-logs';
import { createRequire } from 'module';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPLogExporter as GrpcLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import { OTLPLogExporter as JsonLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { BasicTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import aws4 from 'aws4';
import { createHash } from 'crypto';
import { gunzipSync } from 'zlib';
import {
  AWSSigV4OTLPExporter,
  AWSSigV4OTLPLogExporter,
  forceDoubleAttributes,
  sendScoresAsDouble,
  OTLP_PROTOBUF_CONTENT_TYPE,
  RETRY_BACKOFF,
  NO_REGION_MESSAGE,
} from '../src/exporters.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Independent decoder for the tests: the protobufjs root generated in the
// otlp-transformer that @opentelemetry/exporter-trace-otlp-proto uses.
const transformerRequire = createRequire(
  createRequire(import.meta.url).resolve('@opentelemetry/exporter-trace-otlp-proto'),
);
const otlpRoot = transformerRequire('@opentelemetry/otlp-transformer/build/src/generated/root') as {
  opentelemetry: { proto: { collector: Record<'trace' | 'logs', { v1: Record<string, ProtoType> }> } };
};
interface ProtoType {
  decode(buf: Uint8Array): unknown;
  toObject(msg: unknown, opts: Record<string, unknown>): Record<string, unknown>;
}
type AnyRecord = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
function decode(kind: 'trace' | 'logs', body: Uint8Array): AnyRecord {
  const type = otlpRoot.opentelemetry.proto.collector[kind].v1[
    kind === 'trace' ? 'ExportTraceServiceRequest' : 'ExportLogsServiceRequest'
  ];
  return type.toObject(type.decode(body), { longs: Number, bytes: String, defaults: false });
}
/** protobufjs toObject renders bytes as base64; ids are compared as hex. */
const hex = (b64: string) => Buffer.from(b64, 'base64').toString('hex');
function attrsOf(record: AnyRecord): Record<string, Record<string, unknown>> {
  return Object.fromEntries((record.attributes as AnyRecord[]).map(kv => [kv.key, kv.value]));
}
const TRACE_ID = 'b109337ec7745e8429515abede895c61';
const SPAN_ID = '1234567890abcdef';
const credentialsMock = () =>
  vi.doMock('@aws-sdk/credential-providers', () => ({
    fromNodeProviderChain: () => async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' }),
  }));

describe('AWSSigV4OTLPExporter', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.AWS_DEFAULT_REGION;
    delete process.env.AWS_REGION;
    delete process.env.AWS_PROFILE;
    delete process.env.AWS_DEFAULT_PROFILE;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('UT-EXP-003 creates exporter with explicit region', () => {
    const exporter = new AWSSigV4OTLPExporter({
      endpoint: 'https://pipeline.us-east-1.osis.amazonaws.com/v1/traces',
      region: 'us-east-1',
    });
    expect(exporter).toBeDefined();
  });

  it('UT-EXP-003 creates exporter with AWS_REGION env var', () => {
    process.env.AWS_REGION = 'eu-west-1';
    const exporter = new AWSSigV4OTLPExporter({
      endpoint: 'https://pipeline.eu-west-1.osis.amazonaws.com/v1/traces',
    });
    expect(exporter).toBeDefined();
  });

  it('UT-EXP-003 creates exporter with AWS_DEFAULT_REGION env var', () => {
    process.env.AWS_DEFAULT_REGION = 'ap-southeast-1';
    const exporter = new AWSSigV4OTLPExporter({
      endpoint: 'https://pipeline.ap-southeast-1.osis.amazonaws.com/v1/traces',
    });
    expect(exporter).toBeDefined();
  });

  it('UT-EXP-017 falls back to the region of the profile in the AWS shared config file, after the env vars', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sdk-aws-config-'));
    const file = join(dir, 'config');
    writeFileSync(file, '[default]\nregion = us-west-2\n\n[profile other] ; comment\nregion=eu-central-1\n[profile none]\noutput = json\n');
    process.env.AWS_CONFIG_FILE = file;
    const make = () => new AWSSigV4OTLPExporter({ endpoint: 'https://pipeline.osis.amazonaws.com/v1/traces' });
    expect(make().region).toBe('us-west-2');
    process.env.AWS_PROFILE = 'other';
    expect(make().region).toBe('eu-central-1');
    process.env.AWS_REGION = 'ap-south-1';
    expect(make().region).toBe('ap-south-1');
    delete process.env.AWS_REGION;
    process.env.AWS_PROFILE = 'none';
    expect(make).toThrow(NO_REGION_MESSAGE);
    process.env.AWS_PROFILE = 'default';
    writeFileSync(file, '[profile default]\nregion = sa-east-1\n');
    expect(make().region).toBe('sa-east-1');
    // Without AWS_CONFIG_FILE: ~/.aws/config of the home directory.
    mkdirSync(join(dir, 'home', '.aws'), { recursive: true });
    writeFileSync(join(dir, 'home', '.aws', 'config'), '[default]\nregion = me-south-1\n');
    delete process.env.AWS_CONFIG_FILE;
    process.env.HOME = join(dir, 'home');
    expect(make().region).toBe('me-south-1');
    delete process.env.HOME;
    process.env.USERPROFILE = join(dir, 'home');
    expect(make().region).toBe('me-south-1');
    rmSync(dir, { recursive: true, force: true });
  });

  it('UT-EXP-017 shared config: AWS_DEFAULT_PROFILE before AWS_PROFILE, a leading ~/ in AWS_CONFIG_FILE, comments only at line start or after whitespace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sdk-aws-config-'));
    mkdirSync(join(dir, '.aws'), { recursive: true });
    writeFileSync(
      join(dir, 'cfg'),
      '# a comment line\n[profile first]\nregion = us-east-2 # trailing comment\n[profile second]\nregion=ca-central-1;x\n[profile third]\n; region = ignored\nregion = il-central-1\t;comment\n',
    );
    process.env.HOME = dir;
    process.env.AWS_CONFIG_FILE = '~/cfg';
    const make = () => new AWSSigV4OTLPExporter({ endpoint: 'https://pipeline.osis.amazonaws.com/v1/traces' });
    process.env.AWS_PROFILE = 'second';
    process.env.AWS_DEFAULT_PROFILE = 'first';
    expect(make().region).toBe('us-east-2');
    delete process.env.AWS_DEFAULT_PROFILE;
    // ; not after whitespace is part of the value.
    expect(make().region).toBe('ca-central-1;x');
    process.env.AWS_PROFILE = 'third';
    expect(make().region).toBe('il-central-1');
    // A value that starts with # or ; is a comment: no region from that line.
    writeFileSync(join(dir, 'cfg'), '[profile fourth]\nregion=#us-east-1\n[profile fifth]\nregion =;eu-west-3\nregion = eu-south-2\n');
    process.env.AWS_PROFILE = 'fourth';
    expect(make).toThrow(NO_REGION_MESSAGE);
    process.env.AWS_PROFILE = 'fifth';
    expect(make().region).toBe('eu-south-2');
    rmSync(dir, { recursive: true, force: true });
  });

  it('UT-EXP-003 throws when no region is available', () => {
    expect(
      () =>
        new AWSSigV4OTLPExporter({
          endpoint: 'https://pipeline.osis.amazonaws.com/v1/traces',
        }),
    ).toThrow(/region/i);
  });

  it('UT-EXP-004 uses default service "osis"', () => {
    const exporter = new AWSSigV4OTLPExporter({
      endpoint: 'https://pipeline.osis.amazonaws.com/v1/traces',
      region: 'us-east-1',
    });
    expect(exporter).toBeDefined();
  });

  it('UT-EXP-004 accepts custom service', () => {
    const exporter = new AWSSigV4OTLPExporter({
      endpoint: 'https://custom.example.com/v1/traces',
      region: 'us-east-1',
      service: 'custom-service',
    });
    expect(exporter).toBeDefined();
  });

  it('UT-EXP-005 has shutdown and forceFlush methods', async () => {
    const exporter = new AWSSigV4OTLPExporter({
      endpoint: 'https://pipeline.osis.amazonaws.com/v1/traces',
      region: 'us-east-1',
    });
    await exporter.shutdown();
    await exporter.forceFlush();
  });
});

describe('AWSSigV4OTLPLogExporter', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('UT-EXP-003 requires a region', () => {
    const saved = { d: process.env.AWS_DEFAULT_REGION, r: process.env.AWS_REGION };
    delete process.env.AWS_DEFAULT_REGION;
    delete process.env.AWS_REGION;
    expect(() => new AWSSigV4OTLPLogExporter({ endpoint: 'https://x/v1/logs' })).toThrow(/region/i);
    if (saved.d !== undefined) process.env.AWS_DEFAULT_REGION = saved.d;
    if (saved.r !== undefined) process.env.AWS_REGION = saved.r;
  });

  it('UT-EXP-006 signs and posts protobuf logs with the eventName and the hex ids intact', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    credentialsMock();

    const exporter = new AWSSigV4OTLPLogExporter({
      endpoint: 'https://pipe.us-east-1.osis.amazonaws.com/v1/logs',
      region: 'us-east-1',
    });
    const provider = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    const ctx = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      traceFlags: TraceFlags.SAMPLED,
      isRemote: true,
    });
    provider.getLogger('judge', '1.0.0').emit({
      eventName: 'gen_ai.evaluation.result',
      severityNumber: SeverityNumber.INFO,
      attributes: { 'gen_ai.evaluation.name': 'relevance' },
      context: ctx,
    });
    // SimpleLogRecordProcessor does not await exports; the exporter drains them.
    await exporter.forceFlush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://pipe.us-east-1.osis.amazonaws.com/v1/logs');
    const headers = init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/x-protobuf');
    expect(headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 .*\/us-east-1\/osis\/aws4_request/);
    const raw = init.body as Uint8Array;
    const body = decode('logs', raw);
    const record = body.resourceLogs[0].scopeLogs[0].logRecords[0];
    expect(body.resourceLogs[0].scopeLogs[0].scope.name).toBe('judge');
    expect(hex(record.traceId)).toBe(TRACE_ID);
    expect(hex(record.spanId)).toBe(SPAN_ID);
    // LogRecord.event_name is field 12 (tag 0x62); the decoder's schema predates it.
    const name = Buffer.from('gen_ai.evaluation.result');
    expect(Buffer.from(raw).includes(Buffer.concat([Buffer.from([0x62, name.length]), name]))).toBe(true);
    await provider.shutdown();
  });
});

describe('AWSSigV4OTLPExporter over protobuf', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('UT-EXP-002 posts protobuf with the hex ids intact and signs exactly the bytes sent', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    credentialsMock();
    const exporter = new AWSSigV4OTLPExporter({
      endpoint: 'https://pipe.us-east-1.osis.amazonaws.com/my-pipe/v1/traces',
      region: 'us-east-1',
    });
    const provider = new BasicTracerProvider();
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
    const parent = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: TRACE_ID,
      spanId: 'aaaaaaaaaaaaaaaa',
      traceFlags: TraceFlags.SAMPLED,
    });
    provider.getTracer('t').startSpan('invoke_agent a', {}, parent).end();
    await exporter.forceFlush();

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe(OTLP_PROTOBUF_CONTENT_TYPE);
    const raw = init.body as Uint8Array;
    const span = decode('trace', raw).resourceSpans[0].scopeSpans[0].spans[0];
    expect(hex(span.traceId)).toBe(TRACE_ID);
    expect(hex(span.parentSpanId)).toBe('aaaaaaaaaaaaaaaa');
    expect(hex(span.spanId)).toMatch(/^[0-9a-f]{16}$/);

    // Re-sign the sent body with the sent date: same signature. A changed body is not.
    const u = new URL(url);
    const resign = (body: Uint8Array) =>
      aws4.sign(
        {
          service: 'osis',
          region: 'us-east-1',
          method: 'POST',
          host: u.host,
          path: u.pathname,
          headers: { 'Content-Type': headers['Content-Type'], Host: u.host, 'X-Amz-Date': headers['X-Amz-Date'] },
          body: Buffer.from(body),
        },
        { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
      ).headers!.Authorization;
    expect(resign(raw)).toBe(headers.Authorization);
    expect(resign(new Uint8Array([...raw, 0]))).not.toBe(headers.Authorization);
    await provider.shutdown();
  });
});

describe('double-typed attributes over OTLP protobuf', () => {
  function emitTo(exporter: LogRecordExporter, value: number) {
    const provider = new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] });
    provider.getLogger('judge').emit({
      eventName: 'gen_ai.evaluation.result',
      attributes: {
        'gen_ai.evaluation.name': 'acc',
        'gen_ai.evaluation.score.value': value,
        'opensearch.gen_ai.evaluation.score.threshold': 4,
        'other.count': 3,
      },
      context: trace.setSpanContext(ROOT_CONTEXT, { traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: TraceFlags.SAMPLED }),
    });
    return provider;
  }

  function serializedOf(exporter: object) {
    return (exporter as unknown as {
      _delegate: { _serializer: { serializeRequest(l: unknown[]): Uint8Array } };
    })._delegate._serializer;
  }

  function firstRecord(body: Uint8Array) {
    return decode('logs', body).resourceLogs[0].scopeLogs[0].logRecords[0];
  }

  it('UT-EXP-007 the plain protobuf serializer sends whole numbers as intValue', async () => {
    const memory = new InMemoryLogRecordExporter();
    const provider = emitTo(memory, 1);
    const plain = serializedOf(new OTLPLogExporter({ url: 'http://localhost:1/v1/logs' }));
    const attrs = attrsOf(firstRecord(plain.serializeRequest(memory.getFinishedLogRecords())));
    expect(attrs['gen_ai.evaluation.score.value']).toEqual({ intValue: 1 });
    await provider.shutdown();
  });

  it('UT-EXP-007 forceDoubleAttributes re-encodes whole-number score fields only and keeps the rest', async () => {
    const memory = new InMemoryLogRecordExporter();
    const provider = emitTo(memory, -2);
    const plain = serializedOf(new OTLPLogExporter({ url: 'http://localhost:1/v1/logs' }));
    const before = plain.serializeRequest(memory.getFinishedLogRecords());
    const after = forceDoubleAttributes(before);
    const [b, a] = [firstRecord(before), firstRecord(after)];
    expect(attrsOf(a)['gen_ai.evaluation.score.value']).toEqual({ doubleValue: -2 });
    expect(attrsOf(a)['opensearch.gen_ai.evaluation.score.threshold']).toEqual({ doubleValue: 4 });
    expect(attrsOf(a)['other.count']).toEqual({ intValue: 3 });
    expect(attrsOf(a)['gen_ai.evaluation.name']).toEqual({ stringValue: 'acc' });
    expect(hex(a.traceId)).toBe(TRACE_ID);
    expect({ ...a, attributes: undefined }).toEqual({ ...b, attributes: undefined });
    // Nothing to change: the same buffer comes back.
    expect(forceDoubleAttributes(after)).toBe(after);
    await provider.shutdown();
  });

  it('UT-EXP-007 a non-integer score stays a double', async () => {
    const memory = new InMemoryLogRecordExporter();
    const provider = emitTo(memory, 0.5);
    const plain = serializedOf(new OTLPLogExporter({ url: 'http://localhost:1/v1/logs' }));
    const attrs = attrsOf(firstRecord(forceDoubleAttributes(plain.serializeRequest(memory.getFinishedLogRecords()))));
    expect(attrs['gen_ai.evaluation.score.value']).toEqual({ doubleValue: 0.5 });
    await provider.shutdown();
  });

  it('UT-EXP-007 OTLPLogExporter (protobuf) sends a score of 1 as doubleValue after sendScoresAsDouble', async () => {
    const exporter = new OTLPLogExporter({ url: 'http://localhost:1/v1/logs' });
    expect(sendScoresAsDouble(exporter)).toBe(true);
    const memory = new InMemoryLogRecordExporter();
    const provider = emitTo(memory, 1);
    const record = firstRecord(serializedOf(exporter).serializeRequest(memory.getFinishedLogRecords()));
    expect(attrsOf(record)['gen_ai.evaluation.score.value']).toEqual({ doubleValue: 1 });
    expect(attrsOf(record)['other.count']).toEqual({ intValue: 3 });
    expect(hex(record.traceId)).toBe(TRACE_ID);
    expect(hex(record.spanId)).toBe(SPAN_ID);
    await provider.shutdown();
    await exporter.shutdown();
  });

  it('UT-EXP-007 the gRPC OTLPLogExporter sends a score of 1 as doubleValue after sendScoresAsDouble', async () => {
    const exporter = new GrpcLogExporter({ url: 'http://localhost:1' });
    const memory = new InMemoryLogRecordExporter();
    const provider = emitTo(memory, 1);
    const records = memory.getFinishedLogRecords();
    // Without it, the gRPC exporter sends whole numbers as intValue, like OTLP/HTTP.
    expect(attrsOf(firstRecord(serializedOf(exporter).serializeRequest(records)))['gen_ai.evaluation.score.value'])
      .toEqual({ intValue: 1 });
    expect(sendScoresAsDouble(exporter)).toBe(true);
    const record = firstRecord(serializedOf(exporter).serializeRequest(records));
    expect(attrsOf(record)['gen_ai.evaluation.score.value']).toEqual({ doubleValue: 1 });
    expect(attrsOf(record)['opensearch.gen_ai.evaluation.score.threshold']).toEqual({ doubleValue: 4 });
    expect(attrsOf(record)['other.count']).toEqual({ intValue: 3 });
    await provider.shutdown();
    await exporter.shutdown();
  });

  it('UT-EXP-007 sendScoresAsDouble wraps once, and leaves exporters without a protobuf serializer alone', async () => {
    const exporter = new OTLPLogExporter({ url: 'http://localhost:1/v1/logs' });
    expect(sendScoresAsDouble(exporter)).toBe(true);
    const wrapped = serializedOf(exporter);
    expect(sendScoresAsDouble(exporter)).toBe(true);
    expect(serializedOf(exporter)).toBe(wrapped);
    const memory = new InMemoryLogRecordExporter();
    expect(sendScoresAsDouble(memory)).toBe(false);
    expect(sendScoresAsDouble(undefined)).toBe(false);
    await exporter.shutdown();
  });

  it('UT-EXP-007 leaves the OTLP/HTTP JSON exporter untouched, and its output stays JSON', async () => {
    const exporter = new JsonLogExporter({ url: 'http://localhost:1/v1/logs' });
    const before = serializedOf(exporter);
    expect(sendScoresAsDouble(exporter)).toBe(false);
    expect(serializedOf(exporter)).toBe(before);
    const memory = new InMemoryLogRecordExporter();
    const provider = emitTo(memory, 1);
    const body = serializedOf(exporter).serializeRequest(memory.getFinishedLogRecords());
    const json = JSON.parse(Buffer.from(body).toString('utf8')) as AnyRecord;
    const attrs = json.resourceLogs[0].scopeLogs[0].logRecords[0].attributes as AnyRecord[];
    expect(attrs.find((kv) => kv.key === 'gen_ai.evaluation.score.value')?.value).toEqual({ intValue: 1 });
    await provider.shutdown();
    await exporter.shutdown();
  });

  it('UT-EXP-008 fails open: a batch the rewrite cannot parse is sent as serialized', async () => {
    // Wire type 3 (a group) is not handled by the rewrite; it must not drop the batch.
    const odd = new Uint8Array([0x0b, 0x01]);
    const exporter = { _delegate: { _serializer: { serializeRequest: (logs: unknown[]) => (logs.length ? odd : new Uint8Array(0)) } } };
    expect(sendScoresAsDouble(exporter)).toBe(true);
    expect(() => forceDoubleAttributes(odd)).toThrow();
    expect(exporter._delegate._serializer.serializeRequest([{}])).toEqual(odd);
  });

  it('UT-EXP-007 AWSSigV4OTLPLogExporter sends a score of 1 as doubleValue', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    credentialsMock();
    const exporter = new AWSSigV4OTLPLogExporter({
      endpoint: 'https://pipe.us-east-1.osis.amazonaws.com/v1/logs',
      region: 'us-east-1',
    });
    const provider = emitTo(exporter, 1);
    await exporter.forceFlush();
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(attrsOf(firstRecord(init.body as Uint8Array))['gen_ai.evaluation.score.value']).toEqual({ doubleValue: 1 });
    await provider.shutdown();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
});

describe('AWSSigV4 exporters: compression, headers, timeout and retries', () => {
  const originalEnv = process.env;
  const savedBackoff = { ...RETRY_BACKOFF };

  beforeEach(() => {
    process.env = { ...originalEnv };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('OTEL_EXPORTER_OTLP_')) delete process.env[key];
    }
    RETRY_BACKOFF.initialMillis = 1;
    RETRY_BACKOFF.maxMillis = 5;
    credentialsMock();
  });

  afterEach(() => {
    process.env = originalEnv;
    Object.assign(RETRY_BACKOFF, savedBackoff);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Export one span through `exporter`; resolves with the export result code. */
  async function exportSpan(exporter: AWSSigV4OTLPExporter): Promise<{ code: number; error?: Error }> {
    const provider = new BasicTracerProvider();
    const tracer = provider.getTracer('t');
    const parent = trace.setSpanContext(ROOT_CONTEXT, { traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: TraceFlags.SAMPLED });
    const span = tracer.startSpan('s', {}, parent);
    span.end();
    return new Promise(resolve => exporter.export([span as never], resolve));
  }

  const ENDPOINT = 'https://pipe.us-east-1.osis.amazonaws.com/p/v1/traces';

  it('UT-EXP-009 gzip: compresses the protobuf body, sets Content-Encoding and signs the gzip bytes', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const exporter = new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1', compression: 'gzip' });
    expect(exporter.compression).toBe('gzip');
    expect((await exportSpan(exporter)).code).toBe(0);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    const sent = Buffer.from(init.body as Uint8Array);
    expect(headers['Content-Encoding']).toBe('gzip');
    expect(headers['Content-Type']).toBe('application/x-protobuf');
    expect(headers.Authorization).toMatch(/SignedHeaders=[^,]*content-encoding/);
    // The body is gzip(protobuf), with the ids intact.
    const span = decode('trace', gunzipSync(sent)).resourceSpans[0].scopeSpans[0].spans[0];
    expect(hex(span.traceId)).toBe(TRACE_ID);
    // The signed payload hash is SHA-256 of the gzip bytes, as OSIS checks it.
    const u = new URL(url);
    const signer = new (aws4 as unknown as {
      RequestSigner: new (r: object, c: object) => { canonicalString(): string };
    }).RequestSigner(
      {
        service: 'osis', region: 'us-east-1', method: 'POST', host: u.host, path: u.pathname, body: sent,
        headers: {
          'Content-Type': headers['Content-Type'], 'Content-Encoding': 'gzip', Host: u.host, 'X-Amz-Date': headers['X-Amz-Date'],
        },
      },
      { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
    );
    expect(signer.canonicalString().split('\n').pop()).toBe(createHash('sha256').update(sent).digest('hex'));
  });

  it('UT-REG-007 compression comes from OTEL_EXPORTER_OTLP_<SIGNAL>_COMPRESSION when not passed; code wins', () => {
    process.env.OTEL_EXPORTER_OTLP_LOGS_COMPRESSION = 'gzip';
    expect(new AWSSigV4OTLPLogExporter({ endpoint: 'https://x/v1/logs', region: 'us-east-1' }).compression).toBe('gzip');
    expect(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }).compression).toBe('none');
    expect(
      new AWSSigV4OTLPLogExporter({ endpoint: 'https://x/v1/logs', region: 'us-east-1', compression: 'none' }).compression,
    ).toBe('none');
  });

  it('UT-EXP-010 sends and signs options.headers merged over OTEL_EXPORTER_OTLP_HEADERS; reserved ones are ignored', async () => {
    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'x-tenant=env,x-env-only=1';
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const exporter = new AWSSigV4OTLPExporter({
      endpoint: ENDPOINT,
      region: 'us-east-1',
      headers: { 'x-tenant': 'code', 'Content-Type': 'application/json', Authorization: 'nope' },
    });
    await exportSpan(exporter);
    const headers = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(headers['x-tenant']).toBe('code');
    expect(headers['x-env-only']).toBe('1');
    expect(headers['Content-Type']).toBe('application/x-protobuf');
    expect(headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 .*SignedHeaders=[^,]*x-env-only;x-tenant/);
  });

  it('UT-EXP-016 headers that differ only in case are one header: the later source wins, sent and signed once', async () => {
    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'X-Tenant=env,x-scope=all';
    process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS = 'X-SCOPE=traces';
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const exporter = new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1', headers: { 'x-tenant': 'code' } });
    await exportSpan(exporter);
    const headers = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    const named = (name: string) => Object.entries(headers).filter(([k]) => k.toLowerCase() === name);
    expect(named('x-tenant')).toEqual([['x-tenant', 'code']]);
    expect(named('x-scope')).toEqual([['X-SCOPE', 'traces']]);
    // Each name once in the signed header list.
    const signed = /SignedHeaders=([^,]+)/.exec(headers.Authorization)![1].split(';');
    expect(signed.filter((h) => h === 'x-tenant')).toHaveLength(1);
    expect(signed.filter((h) => h === 'x-scope')).toHaveLength(1);
  });

  it('UT-EXP-011 aborts an attempt after timeoutMillis and retries, then fails after 3 attempts', async () => {
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const exporter = new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1', timeoutMillis: 20 });
    const result = await exportSpan(exporter);
    expect(result.code).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('UT-EXP-011 timeout defaults to OTEL_EXPORTER_OTLP_TIMEOUT', async () => {
    process.env.OTEL_EXPORTER_OTLP_TIMEOUT = '15';
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const started = Date.now();
    expect((await exportSpan(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }))).code).toBe(1);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it.each([408, 429, 500, 502, 503, 507])('UT-EXP-012 retries %i with backoff and succeeds', async (status) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status }))
      .mockResolvedValueOnce(new Response('', { status }))
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await exportSpan(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }))).code).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Each attempt is signed again.
    const auth = fetchMock.mock.calls.map(c => (c[1] as RequestInit).headers as Record<string, string>);
    expect(auth.every(h => h.Authorization.startsWith('AWS4-HMAC-SHA256'))).toBe(true);
  });

  it('UT-EXP-012 gives up after 3 attempts on a retryable status', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 503, statusText: 'Service Unavailable' }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await exportSpan(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }));
    expect(result.code).toBe(1);
    expect(result.error?.message).toBe('Export failed: 503 Service Unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([400, 401, 403, 413, 415])('UT-EXP-012 does not retry %i', async (status) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => new Response('', { status }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await exportSpan(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }));
    expect(result.code).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    if (status === 413) {
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/413.*max_request_length.*OTEL_BSP_MAX_EXPORT_BATCH_SIZE/));
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it('UT-EXP-012 retries a network error', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await exportSpan(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }))).code).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('AWSSigV4 exporters: edge cases', () => {
  const ENDPOINT = 'https://pipe.us-east-1.osis.amazonaws.com/p/v1/traces';
  const savedBackoff = { ...RETRY_BACKOFF };

  beforeEach(() => {
    RETRY_BACKOFF.initialMillis = 1;
    RETRY_BACKOFF.maxMillis = 50;
    credentialsMock();
  });

  afterEach(() => {
    Object.assign(RETRY_BACKOFF, savedBackoff);
    vi.doUnmock('aws4');
    vi.doUnmock('@aws-sdk/credential-providers');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function exportSpan(exporter: AWSSigV4OTLPExporter): Promise<{ code: number; error?: Error }> {
    const tracer = new BasicTracerProvider().getTracer('t');
    const parent = trace.setSpanContext(ROOT_CONTEXT, { traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: TraceFlags.SAMPLED });
    const span = tracer.startSpan('s', {}, parent);
    span.end();
    return new Promise(resolve => exporter.export([span as never], resolve));
  }

  it('UT-EXP-004 exposes the resolved endpoint, service and region', () => {
    const exporter = new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'eu-central-1', service: 'es' });
    expect([exporter.endpoint, exporter.service, exporter.region]).toEqual([ENDPOINT, 'es', 'eu-central-1']);
    expect(new AWSSigV4OTLPLogExporter({ endpoint: 'https://x/v1/logs', region: 'us-east-1' }).endpoint).toBe('https://x/v1/logs');
  });

  it('UT-EXP-013 waits Retry-After seconds when the server sends a valid one, capped at the max backoff', async () => {
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return realSetTimeout(fn, 0);
    }) as typeof setTimeout);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '0.01' } }))
      .mockResolvedValueOnce(new Response('', { status: 503, headers: { 'retry-after': '3600' } }))
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await exportSpan(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }))).code).toBe(0);
    expect(delays).toEqual([10, 50]);
  });

  it('UT-EXP-013 ignores a Retry-After that is not a number of seconds', async () => {
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return realSetTimeout(fn, 0);
    }) as typeof setTimeout);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 503, headers: { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' } }))
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await exportSpan(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }))).code).toBe(0);
    // Jittered exponential backoff: initialMillis (1) +/-20%.
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThanOrEqual(0.8);
    expect(delays[0]).toBeLessThanOrEqual(1.2);
  });

  it('UT-EXP-014 reports a non-Error network failure as an Error after the last attempt', async () => {
    const fetchMock = vi.fn(async () => {
      throw 'socket hang up';
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await exportSpan(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }));
    expect(result.code).toBe(1);
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error?.message).toBe('socket hang up');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('UT-EXP-014 reports a non-Error credentials failure as a failed export', async () => {
    vi.doMock('@aws-sdk/credential-providers', () => ({
      fromNodeProviderChain: () => () => Promise.reject('no credentials'),
    }));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = await exportSpan(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }));
    expect(result.code).toBe(1);
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error?.message).toBe('no credentials');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('UT-EXP-001 signs with the session token of temporary credentials, and sends none without one', async () => {
    const sent = async () => {
      const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      expect((await exportSpan(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }))).code).toBe(0);
      return (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    };
    vi.doMock('@aws-sdk/credential-providers', () => ({
      fromNodeProviderChain: () => async () => ({ accessKeyId: 'ASIATEMP', secretAccessKey: 'secret', sessionToken: 'FakeSessionToken' }),
    }));
    const temporary = await sent();
    expect(temporary['X-Amz-Security-Token']).toBe('FakeSessionToken');
    expect(temporary.Authorization).toMatch(/SignedHeaders=[^,]*x-amz-security-token/);

    vi.doMock('@aws-sdk/credential-providers', () => ({
      fromNodeProviderChain: () => async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' }),
    }));
    expect(await sent()).not.toHaveProperty('X-Amz-Security-Token');
  });

  it('UT-EXP-015 signs with an aws4 module that has no default export', async () => {
    const sign = vi.fn(aws4.sign);
    vi.doMock('aws4', () => ({ default: undefined, sign }));
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await exportSpan(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }))).code).toBe(0);
    expect(sign).toHaveBeenCalledTimes(1);
    const headers = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 /);
  });

  it('UT-EXP-014 fails the export, without sending, when the trace serializer returns nothing', async () => {
    const serializer = transformerRequire('@opentelemetry/otlp-transformer').ProtobufTraceSerializer as {
      serializeRequest(): Uint8Array | undefined;
    };
    vi.spyOn(serializer, 'serializeRequest').mockReturnValue(undefined);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = await exportSpan(new AWSSigV4OTLPExporter({ endpoint: ENDPOINT, region: 'us-east-1' }));
    expect(result.code).toBe(1);
    expect(result.error?.message).toBe('Failed to serialize spans');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('UT-EXP-014 fails the export, without sending, when the logs serializer returns nothing', async () => {
    const logsRequire = createRequire(createRequire(import.meta.url).resolve('@opentelemetry/exporter-logs-otlp-proto'));
    const serializer = logsRequire('@opentelemetry/otlp-transformer').ProtobufLogsSerializer as {
      serializeRequest(): Uint8Array | undefined;
    };
    vi.spyOn(serializer, 'serializeRequest').mockReturnValue(undefined);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const exporter = new AWSSigV4OTLPLogExporter({ endpoint: 'https://x/v1/logs', region: 'us-east-1' });
    const result = await new Promise<{ code: number; error?: Error }>(resolve => exporter.export([], resolve));
    expect(result.code).toBe(1);
    expect(result.error?.message).toBe('Failed to serialize log records');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('forceDoubleAttributes and sendScoresAsDouble: malformed input', () => {
  /** A length-delimited protobuf field (payloads under 128 bytes). */
  const len = (field: number, payload: number[]): number[] => [(field << 3) | 2, payload.length, ...payload];

  it('UT-EXP-008 throws on a truncated varint or a field running past the end', () => {
    expect(() => forceDoubleAttributes(new Uint8Array([0x80]))).toThrow('truncated protobuf varint');
    expect(() => forceDoubleAttributes(new Uint8Array([0x0a, 0x05, 0x01]))).toThrow('truncated protobuf message');
  });

  it('UT-EXP-008 leaves an attribute without a key as is', () => {
    // resource_logs { scope_logs { log_records { attributes { value { int_value: 1 } } } } }
    const kv = len(2, [0x18, 0x01]);
    const body = new Uint8Array(len(1, len(2, len(2, len(6, kv)))));
    expect(forceDoubleAttributes(body)).toBe(body);
  });

  it('UT-EXP-008 passes through a batch the wrapped serializer could not serialize', () => {
    const exporter = {
      _delegate: {
        _serializer: {
          serializeRequest: (logs: unknown[]): Uint8Array | undefined => (logs.length ? undefined : new Uint8Array(0)),
        },
      },
    };
    expect(sendScoresAsDouble(exporter)).toBe(true);
    expect(exporter._delegate._serializer.serializeRequest([{}])).toBeUndefined();
  });

  it('UT-EXP-008 leaves alone a serializer that throws on an empty batch', () => {
    const serializeRequest = (): Uint8Array => {
      throw new Error('cannot serialize');
    };
    const exporter = { _delegate: { _serializer: { serializeRequest } } };
    expect(sendScoresAsDouble(exporter)).toBe(false);
    expect(exporter._delegate._serializer.serializeRequest).toBe(serializeRequest);
  });
});
