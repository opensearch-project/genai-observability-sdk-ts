// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// Retriever authentication options: headers (bearer tokens, API keys), custom CA and mTLS files.

import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OpenSearchTraceRetriever, RESERVED_CLIENT_OPTIONS } from '../src/retrieval.js';
import { startSigV4Stub } from './helpers/sigv4.js';

const dir = mkdtempSync(join(tmpdir(), 'sdkts-auth-'));
const pem = (name: string, body: string) => {
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
};
const CA = pem('ca.pem', '-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----\n');
const CERT = pem('client.pem', '-----BEGIN CERTIFICATE-----\nclient\n-----END CERTIFICATE-----\n');
const KEY = pem('client-key.pem', '-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\n');

type Connection = { headers: Record<string, string>; ssl: Record<string, unknown> | null };
const connectionOf = async (r: OpenSearchTraceRetriever) => {
  const client = (await (r as unknown as { _clientPromise: Promise<Record<string, unknown>> })._clientPromise) as {
    transport: { connectionPool: { connections: Connection[] } };
  };
  return client.transport.connectionPool.connections[0];
};

/** A server that records the headers of every request and answers an empty search. */
let received: IncomingHttpHeaders[] = [];
let url = '';
const server = createServer((req, res) => {
  received.push(req.headers);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ hits: { hits: [] }, schema: [], datarows: [] }));
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
// Node 18's close() waits for the client's keep-alive sockets; later versions close idle ones.
afterAll(
  () =>
    new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
);

describe('headers', () => {
  it('UT-RET-064 static headers are sent on every request, in both query languages', async () => {
    for (const queryLanguage of ['dsl', 'ppl'] as const) {
      received = [];
      const retriever = new OpenSearchTraceRetriever({
        host: url,
        queryLanguage,
        headers: { Authorization: 'Bearer static-token', 'X-Api-Key': 'k1' },
      });
      vi.spyOn(console, 'info').mockImplementationOnce(() => {});
      await retriever.listRootSpans();
      expect(received.length).toBeGreaterThan(0);
      for (const h of received) {
        expect(h['authorization']).toBe('Bearer static-token');
        expect(h['x-api-key']).toBe('k1');
      }
    }
  });

  it('UT-RET-065 a headers function is called for every request, so a token can refresh', async () => {
    received = [];
    let n = 0;
    const headers = vi.fn(async () => ({ Authorization: `Bearer token-${++n}` }));
    const retriever = new OpenSearchTraceRetriever({ host: url, queryLanguage: 'dsl', headers });
    await retriever.findEvaluatedTraceIds(['t1']);
    await retriever.findEvaluatedTraceIds(['t2']);
    expect(headers).toHaveBeenCalledTimes(2);
    expect(received.map((h) => h['authorization'])).toEqual(['Bearer token-1', 'Bearer token-2']);
    // A synchronous function works too, also with retryOnTimeout: false.
    received = [];
    const sync = new OpenSearchTraceRetriever({ host: url, queryLanguage: 'dsl', retryOnTimeout: false, headers: () => ({ 'X-Proxy-Auth': 'p' }) });
    await sync.findEvaluatedTraceIds(['t1']);
    expect(received[0]['x-proxy-auth']).toBe('p');
  });

  it('UT-RET-066 an Authorization header cannot be combined with basic auth or SigV4', async () => {
    const message = /headers cannot set Authorization together with auth/;
    expect(() => new OpenSearchTraceRetriever({ auth: { username: 'u', password: 'p' }, headers: { authorization: 'x' } })).toThrow(message);
    expect(() => new OpenSearchTraceRetriever({ auth: { type: 'awsSigV4', region: 'r' }, headers: { Authorization: 'x' } })).toThrow(message);
    // Other headers are fine with auth.
    expect(() => new OpenSearchTraceRetriever({ auth: { username: 'u', password: 'p' }, headers: { 'X-Tenant': 't' } })).not.toThrow();
    // A function is checked on each request.
    const fn = new OpenSearchTraceRetriever({
      host: url,
      queryLanguage: 'dsl',
      auth: { username: 'u', password: 'p' },
      headers: () => ({ Authorization: 'Bearer x' }),
    });
    await expect(fn.findEvaluatedTraceIds(['t1'])).rejects.toThrow(message);
  });

  it('UT-RET-067 SigV4 signs the final headers, the custom ones included', async () => {
    const creds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' };
    const stub = await startSigV4Stub({ ...creds, region: 'us-east-1', service: 'es' }, { reply: () => ({}) });
    try {
      const retriever = new OpenSearchTraceRetriever({
        host: stub.url,
        queryLanguage: 'dsl',
        auth: { type: 'awsSigV4', region: 'us-east-1', credentials: creds },
        headers: async () => ({ 'X-Tenant': 'team-a' }),
      });
      await retriever.findEvaluatedTraceIds(['t1']);
      const [req] = stub.received;
      expect(req.problem).toBeUndefined();
      expect(req.headers['x-tenant']).toBe('team-a');
      expect(String(req.headers['authorization'])).toMatch(/SignedHeaders=[^,]*x-tenant/);
    } finally {
      await stub.close();
    }
  });

  it('UT-RET-068 headers must be an object of strings, or a function returning one', async () => {
    for (const headers of ['Bearer x', [], null, { a: 1 }]) {
      expect(() => new OpenSearchTraceRetriever({ headers: headers as never })).toThrow(/headers/);
    }
    const bad = new OpenSearchTraceRetriever({ host: url, queryLanguage: 'dsl', headers: () => 'nope' as never });
    await expect(bad.findEvaluatedTraceIds(['t1'])).rejects.toThrow(/headers must be an object of string values/);
    expect(RESERVED_CLIENT_OPTIONS).toContain('headers');
    expect(() => new OpenSearchTraceRetriever({ clientOptions: { headers: {} } })).toThrow(/clientOptions cannot set headers/);
  });
});

describe('TLS: custom CA and client certificates', () => {
  it('UT-RET-069 caCerts, clientCert and clientKey are read at construction and reach the client', async () => {
    const both = await connectionOf(new OpenSearchTraceRetriever({ host: 'https://127.0.0.1:1', caCerts: CA, clientCert: CERT, clientKey: KEY }));
    expect(both.ssl).toMatchObject({ ca: expect.stringContaining('ca'), cert: expect.stringContaining('client'), key: expect.stringContaining('key') });
    const caOnly = await connectionOf(new OpenSearchTraceRetriever({ host: 'https://127.0.0.1:1', caCerts: CA }));
    expect(caOnly.ssl).toEqual({ ca: expect.any(String) });
    const insecure = await connectionOf(new OpenSearchTraceRetriever({ host: 'https://127.0.0.1:1', verifyCerts: false, clientCert: CERT, clientKey: KEY }));
    expect(insecure.ssl).toMatchObject({ rejectUnauthorized: false, cert: expect.any(String) });
    const none = await connectionOf(new OpenSearchTraceRetriever({ host: 'https://127.0.0.1:1' }));
    expect(none.ssl).toBeNull();
  });

  it('UT-RET-070 an unreadable certificate file fails at construction, naming the option and path', () => {
    const missing = join(dir, 'missing.pem');
    expect(() => new OpenSearchTraceRetriever({ caCerts: missing })).toThrow(`Cannot read caCerts "${missing}"`);
    expect(() => new OpenSearchTraceRetriever({ clientCert: missing, clientKey: KEY })).toThrow(/Cannot read clientCert/);
    expect(() => new OpenSearchTraceRetriever({ clientCert: CERT, clientKey: missing })).toThrow(/Cannot read clientKey/);
  });

  it('UT-RET-071 TLS options are checked: paths, cert and key together, no custom CA with verifyCerts false', () => {
    expect(() => new OpenSearchTraceRetriever({ caCerts: '' })).toThrow('caCerts must be the path of a PEM file');
    expect(() => new OpenSearchTraceRetriever({ clientKey: 5 as never, clientCert: CERT })).toThrow('clientKey must be the path of a PEM file');
    expect(() => new OpenSearchTraceRetriever({ clientCert: CERT })).toThrow('clientCert and clientKey must be given together');
    expect(() => new OpenSearchTraceRetriever({ clientKey: KEY })).toThrow('clientCert and clientKey must be given together');
    expect(() => new OpenSearchTraceRetriever({ caCerts: CA, verifyCerts: false })).toThrow(/caCerts cannot be combined with verifyCerts: false/);
  });

  it('UT-RET-072 headers and certificate options cannot be combined with a given client', () => {
    const client = {};
    for (const option of [{ headers: { a: 'b' } }, { caCerts: CA }, { clientCert: CERT, clientKey: KEY }]) {
      expect(() => new OpenSearchTraceRetriever({ client, ...option })).toThrow(/uses the client as is/);
    }
  });
});
