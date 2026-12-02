// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OpenSearchTraceRetriever,
  RESERVED_CLIENT_OPTIONS,
  sigV4ServiceForHost,
  type AwsCredentials,
} from '../src/retrieval.js';
import { sigV4Problem, startSigV4Stub, type SigV4Stub } from './helpers/sigv4.js';

const CREDS: AwsCredentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'test-secret-key' };
const created = (r: OpenSearchTraceRetriever) =>
  (r as unknown as { _clientPromise: Promise<Record<string, unknown>> })._clientPromise;
const transportOf = async (r: OpenSearchTraceRetriever) =>
  (await created(r))['transport'] as Record<string, unknown>;

const savedEnv = { ...process.env };
beforeEach(() => {
  delete process.env.AWS_DEFAULT_REGION;
  delete process.env.AWS_REGION;
});
afterEach(() => {
  process.env = { ...savedEnv };
});

describe('sigV4ServiceForHost', () => {
  it('is aoss for OpenSearch Serverless, else es', () => {
    expect(sigV4ServiceForHost('https://abc123.us-east-1.aoss.amazonaws.com')).toBe('aoss');
    expect(sigV4ServiceForHost('https://ABC.us-east-1.AOSS.amazonaws.com:443/')).toBe('aoss');
    expect(sigV4ServiceForHost('https://search-d.us-east-1.es.amazonaws.com')).toBe('es');
    expect(sigV4ServiceForHost('https://localhost:9200')).toBe('es');
    // Not a URL: matched as a host name.
    expect(sigV4ServiceForHost('abc.eu-west-1.aoss.amazonaws.com')).toBe('aoss');
    expect(sigV4ServiceForHost('aoss.amazonaws.com.example.com')).toBe('es');
  });
});

describe('SigV4 auth', () => {
  let stub: SigV4Stub;
  afterEach(async () => {
    await stub?.close();
  });

  it('signs every request, with the region and service of the options', async () => {
    stub = await startSigV4Stub({ ...CREDS, region: 'us-west-2', service: 'aoss' }, { reply: () => ({}) });
    const retriever = new OpenSearchTraceRetriever({
      host: stub.url,
      auth: { type: 'awsSigV4', region: 'us-west-2', service: 'aoss', credentials: CREDS },
      queryLanguage: 'dsl',
    });
    expect((await retriever.findEvaluatedTraceIds(['t1'])).size).toBe(0);
    expect(stub.received).toHaveLength(1);
    expect(stub.received[0].problem).toBeUndefined();
    expect(String(stub.received[0].headers['authorization'])).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-west-2\/aoss\/aws4_request/,
    );
  });

  it('a request signed with other credentials is rejected (the check is real)', async () => {
    stub = await startSigV4Stub({ ...CREDS, secretAccessKey: 'another-secret', region: 'us-west-2', service: 'es' });
    const retriever = new OpenSearchTraceRetriever({
      host: stub.url,
      auth: { type: 'awsSigV4', region: 'us-west-2', credentials: CREDS },
      maxRetries: 0,
    });
    await expect(retriever.findEvaluatedTraceIds(['t1'])).rejects.toThrow();
    expect(stub.received[0].problem).toBe('signature does not match the request');
  });

  it('calls a credentials function, and again when the credentials expire', async () => {
    stub = await startSigV4Stub({ ...CREDS, region: 'us-east-1', service: 'es' }, { reply: () => ({}) });
    const provider = vi.fn(async () => ({ ...CREDS, expiration: new Date(Date.now() - 1000) }));
    const retriever = new OpenSearchTraceRetriever({
      host: stub.url,
      auth: { type: 'awsSigV4', region: 'us-east-1', credentials: provider },
      queryLanguage: 'dsl',
    });
    await retriever.findEvaluatedTraceIds(['t1']);
    await retriever.findEvaluatedTraceIds(['t2']);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(stub.received.every((r) => r.problem === undefined)).toBe(true);
  });

  it('signs PPL requests too', async () => {
    stub = await startSigV4Stub(
      { ...CREDS, region: 'us-east-1', service: 'es' },
      { reply: () => ({ schema: [{ name: 'traceId', type: 'string' }], datarows: [] }) },
    );
    const retriever = new OpenSearchTraceRetriever({
      host: stub.url,
      queryLanguage: 'ppl',
      auth: { type: 'awsSigV4', region: 'us-east-1', credentials: CREDS },
    });
    await retriever.findEvaluatedTraceIds(['t1']);
    expect(stub.received.length).toBeGreaterThan(0);
    expect(stub.received.every((r) => r.url === '/_plugins/_ppl' && r.problem === undefined)).toBe(true);
  });

  it('throws at construction when no region is set', () => {
    expect(() => new OpenSearchTraceRetriever({ auth: 'awsSigV4' })).toThrow(/No AWS region found/);
  });

  it('rejects an unknown auth type or service', () => {
    expect(() => new OpenSearchTraceRetriever({ auth: { type: 'basic' } as never })).toThrow(/auth.type must be "awsSigV4"/);
    expect(
      () => new OpenSearchTraceRetriever({ auth: { type: 'awsSigV4', region: 'r', service: 's3' as never } }),
    ).toThrow(/auth.service must be "es" or "aoss"/);
    expect(() => new OpenSearchTraceRetriever({ auth: 'sigv4' as never })).toThrow(/auth must be/);
  });
});

describe('sigV4Problem (the test reference check)', () => {
  const base = { method: 'GET', url: '/', body: Buffer.alloc(0) };
  const expected = { ...CREDS, region: 'us-east-1', service: 'es' };
  it('names what is wrong', () => {
    expect(sigV4Problem({ ...base, headers: {} }, expected)).toMatch(/malformed/);
    const auth = (key: string, region = 'us-east-1', service = 'es') =>
      `AWS4-HMAC-SHA256 Credential=${key}/20260101/${region}/${service}/aws4_request, SignedHeaders=host;x-amz-date, Signature=${'0'.repeat(64)}`;
    expect(sigV4Problem({ ...base, headers: { authorization: auth('OTHER') } }, expected)).toMatch(/access key/);
    expect(sigV4Problem({ ...base, headers: { authorization: auth('AKIDEXAMPLE', 'eu-west-1') } }, expected)).toMatch(/region/);
    expect(sigV4Problem({ ...base, headers: { authorization: auth('AKIDEXAMPLE', 'us-east-1', 'aoss') } }, expected)).toMatch(/service/);
    expect(
      sigV4Problem({ ...base, headers: { authorization: auth('AKIDEXAMPLE'), 'x-amz-date': '20200101T000000Z' } }, expected),
    ).toMatch(/stale/);
  });
});

describe('client options', () => {
  it('passes requestTimeout, maxRetries and clientOptions to the client', async () => {
    const retriever = new OpenSearchTraceRetriever({
      host: 'http://127.0.0.1:1',
      requestTimeout: 1234,
      maxRetries: 0,
      clientOptions: { name: 'evals-job', compression: 'gzip' },
    });
    const client = await created(retriever);
    const transport = await transportOf(retriever);
    expect(transport['requestTimeout']).toBe(1234);
    expect(transport['maxRetries']).toBe(0);
    expect(client['name']).toBe('evals-job');
    expect(transport['compression']).toBe('gzip');
  });

  it('sets basic auth and skips certificate checks when asked', async () => {
    const retriever = new OpenSearchTraceRetriever({
      host: 'https://127.0.0.1:1',
      auth: { username: 'admin', password: 'pw' },
      verifyCerts: false,
    });
    const transport = await transportOf(retriever);
    const pool = transport['connectionPool'] as { connections: Array<{ ssl: unknown; headers: Record<string, string> }> };
    expect(pool.connections[0].ssl).toEqual({ rejectUnauthorized: false });
    expect(pool.connections[0].headers['authorization']).toBe(`Basic ${Buffer.from('admin:pw').toString('base64')}`);
  });

  it('keeps the client defaults when nothing is set', async () => {
    const transport = await transportOf(new OpenSearchTraceRetriever());
    expect(transport['requestTimeout']).toBe(30000);
    expect(transport['maxRetries']).toBe(3);
  });

  it('validates requestTimeout and maxRetries', () => {
    for (const requestTimeout of [0, -1, NaN, Infinity, '5' as never]) {
      expect(() => new OpenSearchTraceRetriever({ requestTimeout })).toThrow(/requestTimeout must be/);
    }
    for (const maxRetries of [-1, 1.5, NaN, '2' as never]) {
      expect(() => new OpenSearchTraceRetriever({ maxRetries })).toThrow(/maxRetries must be/);
    }
    expect(() => new OpenSearchTraceRetriever({ requestTimeout: 0.5, maxRetries: 0 })).not.toThrow();
  });

  it('rejects clientOptions keys the retriever sets itself', () => {
    expect(RESERVED_CLIENT_OPTIONS).toEqual([
      'node', 'nodes', 'ssl', 'auth', 'requestTimeout', 'maxRetries', 'Connection', 'Transport',
    ]);
    for (const key of RESERVED_CLIENT_OPTIONS) {
      expect(() => new OpenSearchTraceRetriever({ clientOptions: { [key]: 1 } })).toThrow(
        new RegExp(`clientOptions cannot set ${key}`),
      );
    }
    expect(() => new OpenSearchTraceRetriever({ clientOptions: { ssl: {}, auth: {} } })).toThrow(/cannot set ssl, auth/);
    expect(() => new OpenSearchTraceRetriever({ clientOptions: [] as never })).toThrow(/clientOptions must be an object/);
    expect(() => new OpenSearchTraceRetriever({ clientOptions: null as never })).toThrow(/clientOptions must be an object/);
  });

  it('uses a given client as is', async () => {
    const search = vi.fn(async () => ({ body: {} }));
    const client = { search };
    const retriever = new OpenSearchTraceRetriever({ client, index: 'spans-*', evaluationIndex: 'evals-*', queryLanguage: 'dsl' });
    expect(await created(retriever)).toBe(client);
    await retriever.findEvaluatedTraceIds(['t1']);
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ index: 'evals-*' }));
  });

  it('a given client cannot be combined with connection options', () => {
    const client = { search: vi.fn() };
    expect(() => new OpenSearchTraceRetriever({ client, host: 'https://x:9200' })).toThrow(
      /uses the client as is; set host on the client instead/,
    );
    expect(
      () =>
        new OpenSearchTraceRetriever({
          client,
          auth: 'awsSigV4',
          verifyCerts: false,
          requestTimeout: 1,
          maxRetries: 1,
          clientOptions: {},
        }),
    ).toThrow(/set auth, verifyCerts, requestTimeout, maxRetries, clientOptions on the client/);
    expect(() => new OpenSearchTraceRetriever({ client: 'nope' })).toThrow(/client must be/);
    expect(() => new OpenSearchTraceRetriever({ client: null })).toThrow(/client must be/);
  });

  it('validates queryLanguage', () => {
    // PPL is the default (ts#114); DSL stays available.
    expect(new OpenSearchTraceRetriever().queryLanguage).toBe('ppl');
    expect(new OpenSearchTraceRetriever({ queryLanguage: 'dsl' }).queryLanguage).toBe('dsl');
    expect(() => new OpenSearchTraceRetriever({ queryLanguage: 'sql' as never })).toThrow(/queryLanguage must be one of dsl, ppl/);
  });
});
