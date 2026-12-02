// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Retriever authentication against a security-enabled OpenSearch (service opensearch-secure of
 * integration/docker-compose.yml) over real TLS: basic auth, JWT bearer tokens in headers
 * (static and refreshed per request), client certificates (mTLS), a private CA, a wrong CA,
 * and missing or expired tokens. All credentials and certificates are TEST ONLY.
 */

import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenSearchTraceRetriever } from '../src/index.js';
import { unique } from './helpers.js';

const SECURE_URL = process.env.SDKTS_IT_SECURE_URL ?? 'https://localhost:39201';
const CERTS = fileURLToPath(new URL('./stack/secure/certs/', import.meta.url));
const CA = `${CERTS}root-ca.pem`;
const OTHER_CA = `${CERTS}other-ca.pem`;
const CLIENT_CERT = `${CERTS}client.pem`;
const CLIENT_KEY = `${CERTS}client-key.pem`;
// TEST ONLY credentials, from integration/stack/secure/security/.
const ADMIN = { username: 'admin', password: 'SdkTsItAdmin_TestOnly_2026' };
const READER = { username: 'it-reader', password: 'SdkTsItReader_TestOnly_2026' };
const JWT_KEY = 'sdkts-it-TEST-ONLY-hs256-signing-key-not-a-secret-0001';

const INDEX = unique('otel-v1-apm-span-auth');
const TRACE_ID = randomBytes(16).toString('hex');
const SPAN_ID = randomBytes(8).toString('hex');

/** An HS256 JWT for `sub`, expiring `ttlSeconds` from now (negative: already expired). */
function jwt(sub: string, ttlSeconds: number): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub,
    roles: ['sdkts-it-reader'],
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  })}`;
  return `${body}.${createHmac('sha256', JWT_KEY).update(body).digest('base64url')}`;
}

/** An admin request to the secure cluster, to seed data. */
function adminRequest(method: string, path: string, body?: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request(
      new URL(path, SECURE_URL),
      {
        method,
        ca: readFileSync(CA),
        auth: `${ADMIN.username}:${ADMIN.password}`,
        headers: { 'content-type': 'application/json' },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => ((res.statusCode ?? 500) < 300 ? resolve(text) : reject(new Error(`${res.statusCode} ${text}`))));
      },
    );
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

beforeAll(async () => {
  await adminRequest('PUT', `/${INDEX}`, {
    mappings: {
      properties: {
        traceId: { type: 'keyword' },
        spanId: { type: 'keyword' },
        parentSpanId: { type: 'keyword' },
        serviceName: { type: 'keyword' },
        startTime: { type: 'date_nanos' },
      },
    },
  });
  await adminRequest('PUT', `/${INDEX}/_doc/1?refresh=true`, {
    traceId: TRACE_ID,
    spanId: SPAN_ID,
    parentSpanId: '',
    name: 'invoke_agent secured',
    serviceName: 'it-auth',
    startTime: new Date().toISOString(),
    attributes: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'secured' },
  });
}, 120_000);

const reads = async (retriever: OpenSearchTraceRetriever) => {
  const [root] = await retriever.listRootSpans({ services: ['it-auth'] });
  expect(root.spanId).toBe(SPAN_ID);
  const session = await retriever.getTraces(TRACE_ID);
  expect(session.traces[0].spans.map((s) => s.spanId)).toEqual([SPAN_ID]);
};

const retriever = (options: ConstructorParameters<typeof OpenSearchTraceRetriever>[0]) =>
  new OpenSearchTraceRetriever({ host: SECURE_URL, index: INDEX, maxRetries: 0, ...options });

describe.each(['dsl', 'ppl'] as const)('authentication over TLS (%s)', (queryLanguage) => {
  it('IT-AUTH-001 basic auth with a private CA reads', async () => {
    await reads(retriever({ queryLanguage, caCerts: CA, auth: READER }));
  });

  it('IT-AUTH-002 a JWT in static headers reads', async () => {
    await reads(retriever({ queryLanguage, caCerts: CA, headers: { Authorization: `Bearer ${jwt('it-jwt', 300)}` } }));
  });

  it('IT-AUTH-003 a headers function refreshes the JWT for every request', async () => {
    const tokens: string[] = [];
    const headers = async () => {
      const token = jwt('it-jwt', 300);
      tokens.push(token);
      return { Authorization: `Bearer ${token}` };
    };
    await reads(retriever({ queryLanguage, caCerts: CA, headers }));
    expect(tokens.length).toBeGreaterThan(1);
  });

  it('IT-AUTH-004 a client certificate (mTLS) reads with no other credentials', async () => {
    await reads(retriever({ queryLanguage, caCerts: CA, clientCert: CLIENT_CERT, clientKey: CLIENT_KEY }));
  });

  it('IT-AUTH-005 a missing or expired JWT is rejected with 401', async () => {
    for (const headers of [{}, { Authorization: `Bearer ${jwt('it-jwt', -60)}` }]) {
      const error = await retriever({ queryLanguage, caCerts: CA, headers })
        .getTraces(TRACE_ID)
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ meta: { statusCode: 401 } });
    }
  });

  it('IT-AUTH-006 a server certificate from another CA fails TLS verification', async () => {
    for (const caCerts of [OTHER_CA, undefined]) {
      const error = (await retriever({ queryLanguage, caCerts, auth: READER })
        .getTraces(TRACE_ID)
        .catch((e: unknown) => e)) as Error;
      expect(error.name).toBe('ConnectionError');
      expect(error.message).toMatch(/certificate/i);
    }
  });
});
