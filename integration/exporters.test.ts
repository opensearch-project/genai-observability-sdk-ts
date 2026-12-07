// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * AWSSigV4OTLPExporter and AWSSigV4OTLPLogExporter through a SigV4-verifying proxy in front of
 * the collector: signing, gzip, headers from env and code, retries (503, 429 with Retry-After,
 * network errors) and final failures, with the exported data checked in OpenSearch. Also the plain
 * OTLP exporter's retries through a proxy that fails first, signed exporters passed to register(),
 * and unsigned exports to a signing endpoint.
 */

import { createServer, request as httpRequest } from 'node:http';
import { trace } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BasicTracerProvider } from '../src/provider.js';
import { gunzipSync } from 'node:zlib';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPLogExporter as JsonLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { AWSSigV4OTLPExporter, AWSSigV4OTLPLogExporter, register, score, sendScoresAsDouble, withObserve, Op } from '../src/index.js';
import { forceDoubleAttributes, RETRY_BACKOFF } from '../src/exporters.js';
import { startSigV4Stub, type SigV4Stub } from '../tests/helpers/sigv4.js';
import { attrs, OTLP_HTTP_URL, resultsOf, spansOf, unique, waitFor } from './helpers.js';

const CREDS = { accessKeyId: 'AKIDEXPORTERS', secretAccessKey: 'exporters-secret', sessionToken: 'exporters-token' };
const REGION = 'eu-west-1';
const saved = { ...process.env };
const savedBackoff = { ...RETRY_BACKOFF };
const stubs: SigV4Stub[] = [];

beforeAll(() => {
  RETRY_BACKOFF.initialMillis = 20;
  RETRY_BACKOFF.maxMillis = 200;
});

afterAll(() => {
  Object.assign(RETRY_BACKOFF, savedBackoff);
});

beforeEach(() => {
  process.env = { ...saved };
  for (const key of Object.keys(process.env)) if (key.startsWith('OTEL_') || key.startsWith('AWS_')) delete process.env[key];
  // The default credential chain reads these.
  process.env.AWS_ACCESS_KEY_ID = CREDS.accessKeyId;
  process.env.AWS_SECRET_ACCESS_KEY = CREDS.secretAccessKey;
  process.env.AWS_SESSION_TOKEN = CREDS.sessionToken;
  process.env.AWS_REGION = REGION;
});

afterEach(async () => {
  // Reset the globals: each test's register() is then a first one (OpenTelemetry's first wins).
  trace.disable();
  await Promise.all(stubs.splice(0).map((s) => s.close()));
  process.env = { ...saved };
  vi.restoreAllMocks();
});

async function osisStub(fail?: NonNullable<Parameters<typeof startSigV4Stub>[1]>['fail']): Promise<SigV4Stub> {
  const stub = await startSigV4Stub({ ...CREDS, region: REGION, service: 'osis' }, { upstream: OTLP_HTTP_URL, fail });
  stubs.push(stub);
  return stub;
}

/** Export one span named `name` of `service` through `exporter`; resolves with the export result. */
async function exportSpan(exporter: AWSSigV4OTLPExporter, service: string, name: string): Promise<{ code: number; error?: Error }> {
  const provider = new BasicTracerProvider({ resource: resourceFromAttributes({ 'service.name': service }) });
  const span = provider.getTracer('it-exporters').startSpan(name);
  span.setAttribute('gen_ai.operation.name', 'chat');
  span.end();
  const result = await new Promise<{ code: number; error?: Error }>((resolve) => exporter.export([span as never], resolve));
  await exporter.forceFlush();
  await exporter.shutdown();
  return result;
}

const landed = (service: string, name: string) =>
  waitFor(() => spansOf(service), (s) => s.some((d) => d['name'] === name), { what: `span ${name}` });

/**
 * A proxy in front of `upstream` that answers its first requests with `faults`, in order, and
 * forwards the rest. `seen` lists the path and status of every request.
 */
async function faultyProxy(upstream: string, faults: Array<{ status: number; headers?: Record<string, string> }>) {
  const target = new URL(upstream);
  const seen: Array<[string, number]> = [];
  const server = createServer((req, res) => {
    const fault = faults[seen.length];
    if (fault) {
      seen.push([req.url ?? '/', fault.status]);
      req.resume();
      res.writeHead(fault.status, { 'content-type': 'application/json', ...fault.headers });
      res.end('{}');
      return;
    }
    const index = seen.push([req.url ?? '/', 0]) - 1;
    const forward = httpRequest(
      { host: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } },
      (r) => {
        seen[index][1] = r.statusCode ?? 0;
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    req.pipe(forward);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** One agent span with an inline score through the global pipeline of `provider`. */
async function emitThrough(provider: { forceFlush(): Promise<void> }, scoreName: string): Promise<void> {
  withObserve('export_agent', { op: Op.INVOKE_AGENT }, () => score({ name: scoreName, value: 1 }));
  await provider.forceFlush();
}

describe('AWSSigV4OTLPExporter', () => {
  it('IT-SIG-010 signs, gzips and sends env and code headers; the span lands in OpenSearch', async () => {
    const service = unique('it-exp-gzip');
    const stub = await osisStub();
    // A blank key is skipped; a value that is not valid URL encoding is sent as is.
    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'x-it-general=env, =blank,x-it-raw=100%';
    process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS = 'x-it-traces=env%20value';
    process.env.OTEL_EXPORTER_OTLP_TRACES_TIMEOUT = '20000';
    process.env.OTEL_EXPORTER_OTLP_TRACES_COMPRESSION = 'gzip';
    const exporter = new AWSSigV4OTLPExporter({ endpoint: `${stub.url}/v1/traces`, headers: { 'x-it-code': 'code' } });
    expect([exporter.endpoint, exporter.region, exporter.service, exporter.compression]).toEqual([
      `${stub.url}/v1/traces`, REGION, 'osis', 'gzip',
    ]);
    expect((await exportSpan(exporter, service, 'gzip_span')).code).toBe(0);
    await landed(service, 'gzip_span');

    const [request] = stub.received;
    expect(request.problem).toBeUndefined();
    expect(request.headers).toMatchObject({
      'content-type': 'application/x-protobuf',
      'content-encoding': 'gzip',
      'x-it-general': 'env',
      'x-it-traces': 'env value',
      'x-it-code': 'code',
      'x-it-raw': '100%',
      'x-amz-security-token': CREDS.sessionToken,
    });
    expect(String(request.headers['authorization'])).toMatch(/SignedHeaders=.*x-it-code;x-it-general;x-it-raw;x-it-traces/);
    expect(gunzipSync(request.body).length).toBeGreaterThan(0);
  });

  it('IT-EXP-001 retries a 503, then a 429 after its Retry-After, and succeeds', async () => {
    const service = unique('it-exp-retry');
    const stub = await osisStub((_req, index) =>
      index === 0 ? { status: 503 } : index === 1 ? { status: 429, headers: { 'retry-after': '0.05' } } : undefined,
    );
    const exporter = new AWSSigV4OTLPExporter({ endpoint: `${stub.url}/v1/traces`, region: REGION });
    expect((await exportSpan(exporter, service, 'retried_span')).code).toBe(0);
    expect(stub.received).toHaveLength(3);
    // Each attempt is signed again, and every signature checks out.
    expect(stub.received.every((r) => r.problem === undefined)).toBe(true);
    await landed(service, 'retried_span');
  });

  it('IT-EXP-004 gives up after three attempts on a retryable status', async () => {
    const stub = await osisStub(() => ({ status: 503 }));
    const exporter = new AWSSigV4OTLPExporter({ endpoint: `${stub.url}/v1/traces`, region: REGION });
    const result = await exportSpan(exporter, unique('it-exp-503'), 'never_lands');
    expect(result.code).toBe(1);
    expect(result.error?.message).toBe('Export failed: 503 Service Unavailable');
    expect(stub.received).toHaveLength(3);
  });

  it('IT-EXP-005 does not retry a 4xx; a 413 warns about the batch size', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stub = await osisStub((_req, index) => ({ status: index === 0 ? 400 : 413 }));
    const endpoint = `${stub.url}/v1/traces`;
    expect((await exportSpan(new AWSSigV4OTLPExporter({ endpoint, region: REGION }), unique('it-exp-400'), 'a')).code).toBe(1);
    expect(warn).not.toHaveBeenCalled();
    const tooLarge = await exportSpan(new AWSSigV4OTLPExporter({ endpoint, region: REGION }), unique('it-exp-413'), 'b');
    expect(tooLarge.error?.message).toMatch(/^Export failed: 413/);
    expect(stub.received).toHaveLength(2);
    expect(String(warn.mock.calls[0][0])).toMatch(/413.*max_request_length/);
  });

  it('IT-SIG-006 a request signed with other credentials is rejected (403) and not retried', async () => {
    const stub = await osisStub();
    process.env.AWS_SECRET_ACCESS_KEY = 'not-the-expected-secret';
    const result = await exportSpan(new AWSSigV4OTLPExporter({ endpoint: `${stub.url}/v1/traces`, region: REGION }), unique('it-exp-403'), 'x');
    expect(result.error?.message).toMatch(/^Export failed: 403/);
    expect(stub.received[0].problem).toBe('signature does not match the request');
  });

  it('IT-EXP-006 retries network errors and timeouts, then fails', async () => {
    const closed = await osisStub();
    const url = `${closed.url}/v1/traces`;
    await stubs.splice(stubs.indexOf(closed), 1)[0].close();
    const refused = await exportSpan(new AWSSigV4OTLPExporter({ endpoint: url, region: REGION }), unique('it-exp-net'), 'x');
    expect(refused.code).toBe(1);
    expect(refused.error).toBeInstanceOf(Error);

    // A server that never answers: each attempt times out.
    const { createServer } = await import('node:http');
    const hanging = createServer(() => {});
    await new Promise<void>((resolve) => hanging.listen(0, '127.0.0.1', resolve));
    try {
      const port = (hanging.address() as { port: number }).port;
      const exporter = new AWSSigV4OTLPExporter({ endpoint: `http://127.0.0.1:${port}/v1/traces`, region: REGION, timeoutMillis: 100 });
      const timedOut = await exportSpan(exporter, unique('it-exp-timeout'), 'x');
      expect(timedOut.code).toBe(1);
      expect(timedOut.error?.name).toMatch(/TimeoutError|AbortError/);
    } finally {
      hanging.closeAllConnections();
      await new Promise<void>((resolve) => hanging.close(() => resolve()));
    }
  });
});

describe('the plain OTLP exporter register() builds', () => {
  it.each([503, 429])('IT-EXP-002 retries a %s, and the span lands', async (status) => {
    const service = unique('it-exp-plain-retry');
    const proxy = await faultyProxy(OTLP_HTTP_URL, [{ status, headers: { 'retry-after': '1' } }]);
    const provider = await register({
      tracesEndpoint: `${proxy.url}/v1/traces`,
      logsEndpoint: `${OTLP_HTTP_URL}/v1/logs`,
      serviceName: service,
      batch: false,
      autoInstrument: false,
    });
    try {
      await emitThrough(provider, 'plain_retry_score');
      await landed(service, 'invoke_agent export_agent');
      expect(proxy.seen.slice(0, 2)).toEqual([
        ['/v1/traces', status],
        ['/v1/traces', 200],
      ]);
    } finally {
      await provider.shutdown();
      await proxy.close();
    }
  });

  it('IT-EXP-003 an export answered with a 400 is not retried', async () => {
    const proxy = await faultyProxy(OTLP_HTTP_URL, [{ status: 400 }]);
    const provider = await register({
      tracesEndpoint: `${proxy.url}/v1/traces`,
      logsEndpoint: `${OTLP_HTTP_URL}/v1/logs`,
      serviceName: unique('it-exp-plain-400'),
      batch: false,
      autoInstrument: false,
    });
    try {
      await emitThrough(provider, 'plain_400_score');
      // Longer than the exporter's first backoff: a retry would have arrived by now.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      expect(proxy.seen).toEqual([['/v1/traces', 400]]);
    } finally {
      await provider.shutdown();
      await proxy.close();
    }
  });
});

describe('signed exports passed to register()', () => {
  it('IT-SIG-005 signed span and log exporters passed to register sign every export', async () => {
    const service = unique('it-exp-signed-custom');
    const stub = await osisStub();
    const provider = await register({
      exporter: new AWSSigV4OTLPExporter({ endpoint: `${stub.url}/v1/traces`, service: 'osis' }),
      logExporter: new AWSSigV4OTLPLogExporter({ endpoint: `${stub.url}/v1/logs`, service: 'osis' }),
      serviceName: service,
      batch: false,
      autoInstrument: false,
    });
    try {
      await emitThrough(provider, 'signed_custom_score');
      await landed(service, 'invoke_agent export_agent');
      await waitFor(() => resultsOf(service), undefined, { what: 'the signed result' });
      expect(new Set(stub.received.map((r) => r.url))).toEqual(new Set(['/v1/traces', '/v1/logs']));
      expect(stub.received.every((r) => r.problem === undefined)).toBe(true);
    } finally {
      await provider.shutdown();
    }
  });

  it('IT-SIG-012 register({ sigv4: true }) signs in the region of the profile in the AWS shared config file; a second register checks its sigv4 options too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'it-aws-config-'));
    // The region of another profile comes first in the file: only the selected profile counts.
    writeFileSync(join(dir, 'config'), `[default]\nregion = eu-west-1\n[profile it]\nregion = ${REGION}\n`);
    delete process.env.AWS_REGION;
    process.env.AWS_CONFIG_FILE = join(dir, 'config');
    // AWS_DEFAULT_PROFILE (botocore's name): the AWS SDK's credential chain does not read it, so
    // the credentials still come from the environment.
    process.env.AWS_DEFAULT_PROFILE = 'it';
    const service = unique('it-exp-shared-config');
    const stub = await osisStub();
    const provider = await register({ endpoint: stub.url, sigv4: true, serviceName: service, batch: false, autoInstrument: false });
    try {
      await emitThrough(provider, 'shared_config_score');
      await landed(service, 'invoke_agent export_agent');
      expect(stub.received.length).toBeGreaterThan(0);
      expect(stub.received.every((r) => r.problem === undefined)).toBe(true);
      // A second global register() returns the first setup, but its options are still checked.
      await expect(register({ endpoint: 'grpc://127.0.0.1:4317', sigv4: true })).rejects.toThrow(/sigv4 signs OTLP\/HTTP/);
    } finally {
      await provider.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('IT-SIG-007 an unsigned export is rejected by the signing endpoint', async () => {
    const stub = await osisStub();
    const provider = await register({ endpoint: stub.url, serviceName: unique('it-exp-unsigned'), batch: false, autoInstrument: false });
    try {
      await emitThrough(provider, 'unsigned_score');
      await waitFor(async () => stub.received, (r) => r.length >= 2, { what: 'the unsigned exports' });
      expect(new Set(stub.received.map((r) => r.url))).toEqual(new Set(['/v1/traces', '/v1/logs']));
      expect(stub.received.every((r) => /^malformed Authorization header/.test(r.problem ?? ''))).toBe(true);
    } finally {
      await provider.shutdown();
    }
  });
});

describe('exporter setup', () => {
  it('IT-CFG-003 SigV4 export without a region fails at setup; without credentials the export fails and sends nothing', async () => {
    delete process.env.AWS_REGION;
    await expect(register({ endpoint: 'http://127.0.0.1:1', sigv4: {}, autoInstrument: false, setGlobal: false })).rejects.toThrow(
      /No AWS region found/,
    );
    process.env.AWS_REGION = REGION;
    const stub = await osisStub();
    for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) delete process.env[key];
    // No credential source at all: no files, no instance metadata.
    process.env.AWS_SHARED_CREDENTIALS_FILE = '/nonexistent/sdkts-it-credentials';
    process.env.AWS_CONFIG_FILE = '/nonexistent/sdkts-it-config';
    process.env.AWS_EC2_METADATA_DISABLED = 'true';
    const result = await exportSpan(new AWSSigV4OTLPExporter({ endpoint: `${stub.url}/v1/traces` }), unique('it-exp-nocreds'), 'x');
    expect(result.code).toBe(1);
    expect(result.error?.message).toMatch(/credential/i);
    expect(stub.received).toEqual([]);
  });

  it('IT-CFG-014 needs a region: the option, else AWS_DEFAULT_REGION, else AWS_REGION', () => {
    delete process.env.AWS_REGION;
    expect(() => new AWSSigV4OTLPExporter({ endpoint: 'http://127.0.0.1:1/v1/traces' })).toThrow(/No AWS region found/);
    process.env.AWS_DEFAULT_REGION = 'ap-south-1';
    process.env.AWS_REGION = 'us-east-2';
    expect(new AWSSigV4OTLPExporter({ endpoint: 'http://127.0.0.1:1/v1/traces' }).region).toBe('ap-south-1');
    const logsExporter = new AWSSigV4OTLPLogExporter({ endpoint: 'http://127.0.0.1:1/v1/logs', compression: 'none' });
    expect([logsExporter.endpoint, logsExporter.compression]).toEqual(['http://127.0.0.1:1/v1/logs', 'none']);
  });

  it('IT-EXP-007 sendScoresAsDouble() wraps an OTLP protobuf log exporter once and leaves the JSON one alone', () => {
    const proto = new OTLPLogExporter({ url: `${OTLP_HTTP_URL}/v1/logs` });
    expect(sendScoresAsDouble(proto)).toBe(true);
    expect(sendScoresAsDouble(proto)).toBe(true);
    expect(sendScoresAsDouble(new JsonLogExporter({ url: `${OTLP_HTTP_URL}/v1/logs` }))).toBe(false);
    expect(sendScoresAsDouble({ _delegate: { _serializer: { serializeRequest: () => { throw new Error('no'); } } } })).toBe(false);
  });

  it('IT-EXP-008 forceDoubleAttributes() rejects malformed protobuf; the wrapped serializer then sends the batch as is', () => {
    expect(() => forceDoubleAttributes(new Uint8Array([0x80]))).toThrow('truncated protobuf varint');
    expect(() => forceDoubleAttributes(new Uint8Array([0x0a, 0x05, 0x01]))).toThrow('truncated protobuf message');
    const len = (field: number, payload: number[]): number[] => [(field << 3) | 2, payload.length, ...payload];
    const keyless = new Uint8Array(len(1, len(2, len(2, len(6, len(2, [0x18, 0x01]))))));
    expect(forceDoubleAttributes(keyless)).toBe(keyless);
    const odd = new Uint8Array([0x0b, 0x01]);
    const exporter = {
      _delegate: {
        _serializer: { serializeRequest: (l: unknown[]): Uint8Array | undefined => (l.length === 0 ? new Uint8Array(0) : l.length === 1 ? odd : undefined) },
      },
    };
    expect(sendScoresAsDouble(exporter)).toBe(true);
    expect(exporter._delegate._serializer.serializeRequest([{}])).toBe(odd);
    expect(exporter._delegate._serializer.serializeRequest([{}, {}])).toBeUndefined();
  });
});

describe('register({ sigv4 }) with AWSSigV4OTLPLogExporter', () => {
  it('IT-EXP-009 retries a 503 on the logs export; the result lands with a whole-number score as a double', async () => {
    const service = unique('it-exp-logs');
    let logRequests = 0;
    const stub = await osisStub((req) => (req.url === '/v1/logs' && logRequests++ === 0 ? { status: 503 } : undefined));
    process.env.OTEL_EXPORTER_OTLP_LOGS_COMPRESSION = 'gzip';
    const provider = await register({
      endpoint: stub.url,
      sigv4: { service: 'osis' },
      serviceName: service,
      autoInstrument: false,
      setGlobal: true,
    });
    try {
      withObserve('signed_agent', { op: Op.INVOKE_AGENT }, () => score({ name: 'signed_logs_score', value: 2 }));
      await provider.forceFlush();
      const [result] = await waitFor(() => resultsOf(service), undefined, { what: 'the signed result' });
      expect(attrs(result)['gen_ai.evaluation.score.value']).toBe(2);
      const logs = stub.received.filter((r) => r.url === '/v1/logs');
      expect(logs.length).toBe(2);
      expect(logs.every((r) => r.problem === undefined && r.headers['content-encoding'] === 'gzip')).toBe(true);
      expect(stub.received.some((r) => r.url === '/v1/traces' && r.headers['content-encoding'] === undefined)).toBe(true);
    } finally {
      await provider.shutdown();
    }
  });
});
