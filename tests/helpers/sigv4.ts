// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Check the AWS SigV4 signature of a request as it arrived on the wire, with aws4 as the
 * reference signer: the request is rebuilt from what was received (method, raw path and query,
 * the signed headers, the body) and signed again with the expected secret and the received
 * `X-Amz-Date`. A signature that does not cover what was sent does not match.
 */

import { createHash } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import aws4 from 'aws4';

export interface ReceivedRequest {
  method: string;
  /** Raw path and query, as received. */
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

export interface ExpectedSigner {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  service: string;
}

/** Why the request is not signed by `expected`, or undefined when it is. */
export function sigV4Problem(req: ReceivedRequest, expected: ExpectedSigner, now = new Date()): string | undefined {
  const authorization = String(req.headers['authorization'] ?? '');
  const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
    authorization,
  );
  if (!m) return `malformed Authorization header: ${JSON.stringify(authorization.slice(0, 40))}`;
  const [, accessKeyId, , region, service, signedHeaders, signature] = m;
  if (accessKeyId !== expected.accessKeyId) return `access key ${accessKeyId}`;
  if (region !== expected.region) return `region ${region}`;
  if (service !== expected.service) return `service ${service}`;
  const amzDate = String(req.headers['x-amz-date'] ?? '');
  const signedAt = Date.parse(amzDate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'));
  if (!Number.isFinite(signedAt) || Math.abs(now.getTime() - signedAt) > 5 * 60 * 1000) return `stale X-Amz-Date ${amzDate}`;
  if (expected.sessionToken !== undefined && req.headers['x-amz-security-token'] !== expected.sessionToken) {
    return 'missing or wrong X-Amz-Security-Token';
  }
  const contentSha = req.headers['x-amz-content-sha256'];
  if (contentSha !== undefined && contentSha !== createHash('sha256').update(req.body).digest('hex')) {
    return 'X-Amz-Content-Sha256 does not match the body';
  }

  const headers: Record<string, string> = {};
  for (const name of signedHeaders.split(';')) {
    // Passed to aws4 as X-Amz-Date below, so it signs with the received time.
    if (name === 'x-amz-date') continue;
    const value = req.headers[name];
    if (value === undefined) return `signed header ${name} was not sent`;
    headers[name] = Array.isArray(value) ? value.join(',') : value;
  }
  const resigned = aws4.sign(
    {
      method: req.method,
      host: headers['host'],
      path: req.url,
      service,
      region,
      headers: { ...headers, 'X-Amz-Date': amzDate },
      body: req.body.length > 0 ? req.body : undefined,
    },
    {
      accessKeyId: expected.accessKeyId,
      secretAccessKey: expected.secretAccessKey,
      sessionToken: expected.sessionToken,
    },
  );
  const expectedSignature = /Signature=([0-9a-f]{64})/.exec(String(resigned.headers?.['Authorization']))?.[1];
  return expectedSignature === signature ? undefined : 'signature does not match the request';
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export interface SigV4Stub {
  url: string;
  received: Array<ReceivedRequest & { problem?: string }>;
  close(): Promise<void>;
}

/**
 * An HTTP server on 127.0.0.1 that answers 403 to a request not signed by `expected`. A signed
 * request is forwarded to `upstream` (a real OpenSearch) when given, else answered with `reply`.
 */
export async function startSigV4Stub(
  expected: ExpectedSigner,
  options: {
    upstream?: string;
    reply?: (req: ReceivedRequest) => unknown;
    /**
     * Answer a correctly signed request with this status (and headers) instead of forwarding or
     * replying, when it returns one. `index` counts the requests received so far, from 0.
     */
    fail?: (req: ReceivedRequest, index: number) => { status: number; headers?: Record<string, string> } | undefined;
  } = {},
): Promise<SigV4Stub> {
  const received: SigV4Stub['received'] = [];
  const server: Server = createServer(async (req, res) => {
    const body = await readBody(req);
    const got: ReceivedRequest = { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body };
    const problem = sigV4Problem(got, expected);
    received.push({ ...got, problem });
    if (problem) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: `The request signature we calculated does not match: ${problem}` }));
      return;
    }
    const failure = options.fail?.(got, received.length - 1);
    if (failure) {
      res.writeHead(failure.status, { 'content-type': 'application/json', ...failure.headers });
      res.end(JSON.stringify({ message: `stub failure ${failure.status}` }));
      return;
    }
    if (!options.upstream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(options.reply ? options.reply(got) : {}));
      return;
    }
    const target = new URL(got.url, options.upstream);
    const forward = httpRequest(
      target,
      {
        method: got.method,
        headers: {
          'content-type': String(req.headers['content-type'] ?? 'application/json'),
          ...(req.headers['content-encoding'] ? { 'content-encoding': String(req.headers['content-encoding']) } : {}),
          'content-length': body.length,
        },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, { 'content-type': String(upstreamRes.headers['content-type'] ?? 'application/json') });
        upstreamRes.pipe(res);
      },
    );
    forward.on('error', (e) => {
      res.writeHead(502);
      res.end(String(e));
    });
    forward.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    received,
    // Node 18's close() waits for the client's keep-alive sockets; later versions close idle ones.
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
