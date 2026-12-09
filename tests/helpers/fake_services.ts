// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * The services an example talks to, faked on one HTTP server on 127.0.0.1, for the example
 * smoke tests (tests/examples_smoke.test.ts). Nothing leaves the machine:
 *
 * - OTLP/HTTP receiver: `POST /v1/traces` and `/v1/logs` (protobuf, as the SDK sends), decoded
 *   into span documents and evaluation result documents in the shape Data Prepper stores.
 * - A scripted model: Amazon Bedrock runtime (`/model/{id}/converse`, `/converse-stream` with
 *   AWS event-stream framing), OpenAI Chat Completions (`/v1/chat/completions`) and the
 *   Anthropic Messages API (`/anthropic/v1/messages`). See {@link reply} for the script.
 * - An OpenSearch stand-in: `POST /_plugins/_ppl` runs the retriever's queries over the received
 *   spans and results (tests/helpers/fake_ppl.ts); `_search`, `_count`, `_cat/indices` and index
 *   checks answer as an empty cluster.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttp2Server } from 'node:http2';
import { createServer as createNetServer, type Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { runPpl } from './fake_ppl.js';

type Doc = Record<string, unknown>;

// ------------------------------------------------------------------ protobuf

interface Field {
  no: number;
  wire: number;
  /** varint: bigint; length-delimited, fixed64, fixed32: the bytes. */
  value: bigint | Buffer;
}

/** The fields of one protobuf message, in wire order. */
function fields(buf: Buffer): Field[] {
  const out: Field[] = [];
  let pos = 0;
  const varint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (pos >= buf.length) throw new Error('truncated protobuf varint');
      const byte = buf[pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return result;
      shift += 7n;
    }
  };
  while (pos < buf.length) {
    const tag = Number(varint());
    const no = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) out.push({ no, wire, value: varint() });
    else if (wire === 1) out.push({ no, wire, value: buf.subarray(pos, (pos += 8)) });
    else if (wire === 5) out.push({ no, wire, value: buf.subarray(pos, (pos += 4)) });
    else if (wire === 2) {
      const len = Number(varint());
      out.push({ no, wire, value: buf.subarray(pos, (pos += len)) });
    } else throw new Error(`unsupported protobuf wire type ${wire}`);
  }
  return out;
}

const all = (fs: Field[], no: number) => fs.filter((f) => f.no === no).map((f) => f.value);
const one = (fs: Field[], no: number) => fs.find((f) => f.no === no)?.value;
const bytes = (v: unknown) => (Buffer.isBuffer(v) ? v : Buffer.alloc(0));
const str = (v: unknown) => bytes(v).toString('utf8');
const hex = (v: unknown) => bytes(v).toString('hex');
const u64 = (v: unknown) => (Buffer.isBuffer(v) && v.length === 8 ? v.readBigUInt64LE() : 0n);

/** An OTLP AnyValue as a JSON value. */
function anyValue(buf: Buffer): unknown {
  const [f] = fields(buf);
  if (!f) return null;
  switch (f.no) {
    case 1:
      return str(f.value);
    case 2:
      return f.value === 1n;
    case 3:
      return Number(BigInt.asIntN(64, f.value as bigint));
    case 4:
      return (f.value as Buffer).readDoubleLE();
    case 5:
      return all(fields(f.value as Buffer), 1).map((v) => anyValue(v as Buffer));
    case 6:
      return attributes(all(fields(f.value as Buffer), 1));
    default:
      return hex(f.value);
  }
}

/** OTLP KeyValue messages as an object. */
function attributes(kvs: unknown[]): Doc {
  return Object.fromEntries(
    kvs.map((kv) => {
      const fs = fields(kv as Buffer);
      return [str(one(fs, 1)), anyValue(bytes(one(fs, 2)))];
    }),
  );
}

/** Nanoseconds since the epoch as an ISO time with 9 fraction digits, as Data Prepper stores. */
function isoNanos(ns: bigint): string {
  const seconds = new Date(Number(ns / 1_000_000_000n) * 1000).toISOString().slice(0, 19);
  return `${seconds}.${String(ns % 1_000_000_000n).padStart(9, '0')}Z`;
}

/** ExportTraceServiceRequest -> span documents (otel-v1-apm-span-*). */
export function decodeSpans(body: Buffer): Doc[] {
  const docs: Doc[] = [];
  for (const rs of all(fields(body), 1)) {
    const rsf = fields(rs as Buffer);
    const resource = attributes(all(fields(bytes(one(rsf, 1))), 1));
    for (const ss of all(rsf, 2)) {
      for (const sp of all(fields(ss as Buffer), 2)) {
        const f = fields(sp as Buffer);
        const start = u64(one(f, 7));
        const end = u64(one(f, 8));
        const status = fields(bytes(one(f, 15)));
        docs.push({
          traceId: hex(one(f, 1)),
          spanId: hex(one(f, 2)),
          parentSpanId: hex(one(f, 4)),
          name: str(one(f, 5)),
          kind: Number(one(f, 6) ?? 0n),
          startTime: isoNanos(start),
          endTime: isoNanos(end),
          durationInNanos: Number(end - start),
          serviceName: String(resource['service.name'] ?? ''),
          status: { code: Number(one(status, 3) ?? 0n) },
          attributes: attributes(all(f, 9)),
          resource: { attributes: resource },
        });
      }
    }
  }
  return docs;
}

/** ExportLogsServiceRequest -> log documents (evaluation results: otel-v1-genai-evaluation). */
export function decodeLogs(body: Buffer): Doc[] {
  const docs: Doc[] = [];
  for (const rl of all(fields(body), 1)) {
    const rlf = fields(rl as Buffer);
    const resource = attributes(all(fields(bytes(one(rlf, 1))), 1));
    for (const sl of all(rlf, 2)) {
      for (const lr of all(fields(sl as Buffer), 2)) {
        const f = fields(lr as Buffer);
        const time = u64(one(f, 1)) || u64(one(f, 11));
        docs.push({
          eventName: str(one(f, 12)),
          '@timestamp': isoNanos(time),
          traceId: hex(one(f, 9)),
          spanId: hex(one(f, 10)),
          serviceName: String(resource['service.name'] ?? ''),
          attributes: attributes(all(f, 6)),
        });
      }
    }
  }
  return docs;
}

// ------------------------------------------------------------- scripted model

/** A tool the request offers: its name and JSON schema. */
interface OfferedTool {
  name: string;
  schema: Record<string, unknown>;
}

/** What the model script needs from a request, in any of the three APIs. */
interface Turn {
  /** The text of the latest user message (not a tool result). */
  userText: string;
  tools: OfferedTool[];
  /** The tool results the conversation has so far, as text. */
  toolResults: string[];
}

type Reply = { kind: 'tools'; calls: { id: string; name: string; input: Record<string, unknown> }[] } | { kind: 'text'; text: string };

/** The JSON a judge (a request without tools) gets: every judge parser in the examples reads it. */
export const JUDGE_REPLY = { score: 5, reason: 'Grounded in the tool data and answers the request.' };

/** The city a travel question names: the capitalized word after "to", "in" or "for". */
function cityOf(text: string): string {
  return /\b(?:to|in|for)\s+([A-Z][a-zA-Z]+)/.exec(text)?.[1] ?? 'Paris';
}

/** An argument value for a JSON schema: strings name the city of the question. */
function sample(schema: Record<string, unknown>, city: string, key = ''): unknown {
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case 'string':
      return key === 'city' || !key ? city : /id$/i.test(key) ? '0'.repeat(32) : city;
    case 'integer':
    case 'number':
      return typeof schema.minimum === 'number' ? Math.max(schema.minimum, 60) : 60;
    case 'boolean':
      return false;
    case 'array':
      return [];
    default: {
      const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      return Object.fromEntries(Object.entries(props).map(([k, s]) => [k, sample(s, city, k)]));
    }
  }
}

let callCounter = 0;

/**
 * The script: with tools offered and no tool result yet, call every offered tool once (the
 * travel tools with the city of the question). After the tool results, answer with a short
 * text built from them ("I have no data for X." when a result says no data). Without tools
 * (a judge), answer with {@link JUDGE_REPLY} as JSON.
 */
export function reply(turn: Turn): Reply {
  if (!turn.tools.length) return { kind: 'text', text: JSON.stringify(JUDGE_REPLY) };
  const city = cityOf(turn.userText);
  if (!turn.toolResults.length) {
    return {
      kind: 'tools',
      calls: turn.tools.map((t) => ({ id: `call_${++callCounter}`, name: t.name, input: sample(t.schema, city) as Record<string, unknown> })),
    };
  }
  if (turn.toolResults.some((r) => /no data/i.test(r))) return { kind: 'text', text: `I have no data for ${city}.` };
  return { kind: 'text', text: `Plan for ${city}: ${turn.toolResults.join(' ')}`.slice(0, 480) };
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? '' : JSON.stringify(content);
  return content
    .map((p: Record<string, unknown>) => (typeof p.text === 'string' ? p.text : p.json !== undefined ? JSON.stringify(p.json) : typeof p.content === 'string' ? p.content : ''))
    .join(' ');
};

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = Record<string, any>;

/** A Bedrock Converse request as a turn. */
function bedrockTurn(body: Json): Turn {
  const toolResults: string[] = [];
  let userText = '';
  for (const m of body.messages ?? []) {
    for (const block of m.content ?? []) {
      if (block.toolResult) toolResults.push(textOf(block.toolResult.content));
      else if (m.role === 'user' && typeof block.text === 'string') userText = block.text;
    }
  }
  const tools = (body.toolConfig?.tools ?? [])
    .filter((t: Json) => t.toolSpec)
    .map((t: Json) => ({ name: t.toolSpec.name, schema: t.toolSpec.inputSchema?.json ?? {} }));
  return { userText, tools, toolResults };
}

/** An OpenAI Chat Completions request as a turn. */
function openaiTurn(body: Json): Turn {
  const messages = body.messages ?? [];
  const toolResults = messages.filter((m: Json) => m.role === 'tool').map((m: Json) => textOf(m.content));
  const user = [...messages].reverse().find((m: Json) => m.role === 'user');
  const tools = (body.tools ?? []).map((t: Json) => ({ name: t.function?.name, schema: t.function?.parameters ?? {} }));
  return { userText: textOf(user?.content), tools, toolResults };
}

/** An Anthropic Messages request as a turn. */
function anthropicTurn(body: Json): Turn {
  const toolResults: string[] = [];
  let userText = '';
  for (const m of body.messages ?? []) {
    if (typeof m.content === 'string') {
      if (m.role === 'user') userText = m.content;
      continue;
    }
    for (const block of m.content ?? []) {
      if (block.type === 'tool_result') toolResults.push(textOf(block.content));
      else if (m.role === 'user' && block.type === 'text') userText = block.text;
    }
  }
  const tools = (body.tools ?? []).map((t: Json) => ({ name: t.name, schema: t.input_schema ?? {} }));
  return { userText, tools, toolResults };
}

const USAGE = { input: 120, output: 40 };

function bedrockMessage(r: Reply): Json {
  const content =
    r.kind === 'text' ? [{ text: r.text }] : r.calls.map((c) => ({ toolUse: { toolUseId: c.id, name: c.name, input: c.input } }));
  return { role: 'assistant', content };
}

function converse(body: Json): Json {
  const r = reply(bedrockTurn(body));
  return {
    output: { message: bedrockMessage(r) },
    stopReason: r.kind === 'tools' ? 'tool_use' : 'end_turn',
    usage: { inputTokens: USAGE.input, outputTokens: USAGE.output, totalTokens: USAGE.input + USAGE.output },
    metrics: { latencyMs: 5 },
  };
}

// AWS event-stream framing (application/vnd.amazon.eventstream), for ConverseStream.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** One event-stream message: string headers and a JSON payload. */
function eventFrame(eventType: string, payload: Json): Buffer {
  const headers = Buffer.concat(
    Object.entries({ ':event-type': eventType, ':content-type': 'application/json', ':message-type': 'event' }).map(([name, value]) => {
      const n = Buffer.from(name);
      const v = Buffer.from(value);
      const len = Buffer.alloc(2);
      len.writeUInt16BE(v.length);
      return Buffer.concat([Buffer.from([n.length]), n, Buffer.from([7]), len, v]);
    }),
  );
  const body = Buffer.from(JSON.stringify(payload));
  const total = 12 + headers.length + body.length + 4;
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(headers.length, 4);
  const preludeCrc = Buffer.alloc(4);
  preludeCrc.writeUInt32BE(crc32(prelude));
  const message = Buffer.concat([prelude, preludeCrc, headers, body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(message));
  return Buffer.concat([message, crc]);
}

function converseStream(body: Json): Buffer {
  const r = reply(bedrockTurn(body));
  const frames = [eventFrame('messageStart', { role: 'assistant' })];
  if (r.kind === 'text') {
    frames.push(eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: r.text } }));
    frames.push(eventFrame('contentBlockStop', { contentBlockIndex: 0 }));
  } else {
    r.calls.forEach((c, i) => {
      frames.push(eventFrame('contentBlockStart', { contentBlockIndex: i, start: { toolUse: { toolUseId: c.id, name: c.name } } }));
      frames.push(eventFrame('contentBlockDelta', { contentBlockIndex: i, delta: { toolUse: { input: JSON.stringify(c.input) } } }));
      frames.push(eventFrame('contentBlockStop', { contentBlockIndex: i }));
    });
  }
  frames.push(eventFrame('messageStop', { stopReason: r.kind === 'tools' ? 'tool_use' : 'end_turn' }));
  frames.push(
    eventFrame('metadata', {
      usage: { inputTokens: USAGE.input, outputTokens: USAGE.output, totalTokens: USAGE.input + USAGE.output },
      metrics: { latencyMs: 5 },
    }),
  );
  return Buffer.concat(frames);
}

function chatCompletion(body: Json): Json {
  const r = reply(openaiTurn(body));
  const message =
    r.kind === 'text'
      ? { role: 'assistant', content: r.text }
      : {
          role: 'assistant',
          content: null,
          tool_calls: r.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })),
        };
  return {
    id: `chatcmpl-${++callCounter}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: body.model,
    choices: [{ index: 0, finish_reason: r.kind === 'tools' ? 'tool_calls' : 'stop', message }],
    usage: { prompt_tokens: USAGE.input, completion_tokens: USAGE.output, total_tokens: USAGE.input + USAGE.output },
  };
}

function anthropicMessage(body: Json): Json {
  const r = reply(anthropicTurn(body));
  return {
    id: `msg_${++callCounter}`,
    type: 'message',
    role: 'assistant',
    model: body.model,
    content: r.kind === 'text' ? [{ type: 'text', text: r.text }] : r.calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })),
    stop_reason: r.kind === 'tools' ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: USAGE.input, output_tokens: USAGE.output },
  };
}

// -------------------------------------------------------------------- server

export interface FakeServices {
  /** http://127.0.0.1:<port> */
  url: string;
  /** Span documents received over OTLP. */
  spans: Doc[];
  /** Log documents received over OTLP (evaluation results). */
  logs: Doc[];
  /** Model requests served, by route ("converse", "converse-stream", "chat", "messages"). */
  modelCalls: string[];
  /** Requests the fake had no route for (method and path). */
  unhandled: string[];
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks);
  return req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
}

const EMPTY_SEARCH = { took: 1, timed_out: false, hits: { total: { value: 0, relation: 'eq' }, max_score: null, hits: [] }, aggregations: {} };

/** Start the fake services on a random port of 127.0.0.1. */
export async function startFakeServices(): Promise<FakeServices> {
  const state = { spans: [] as Doc[], logs: [] as Doc[], modelCalls: [] as string[], unhandled: [] as string[] };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0];
    const method = req.method ?? 'GET';
    const raw = await readBody(req);
    const body = (): Json => (raw.length ? (JSON.parse(raw.toString('utf8')) as Json) : {});

    // OTLP/HTTP
    if (method === 'POST' && path.endsWith('/v1/traces')) {
      state.spans.push(...decodeSpans(raw));
      res.writeHead(200, { 'content-type': 'application/x-protobuf' });
      return void res.end();
    }
    if (method === 'POST' && path.endsWith('/v1/logs')) {
      state.logs.push(...decodeLogs(raw));
      res.writeHead(200, { 'content-type': 'application/x-protobuf' });
      return void res.end();
    }

    // Amazon Bedrock runtime
    const m = /^\/model\/[^/]+\/(converse|converse-stream)$/.exec(path);
    if (method === 'POST' && m) {
      state.modelCalls.push(m[1]);
      if (m[1] === 'converse') return json(res, 200, converse(body()));
      res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
      return void res.end(converseStream(body()));
    }
    // OpenAI Chat Completions
    if (method === 'POST' && /\/chat\/completions$/.test(path)) {
      state.modelCalls.push('chat');
      return json(res, 200, chatCompletion(body()));
    }
    // Anthropic Messages API (Claude on Bedrock through the Mantle endpoint, or the Claude API)
    if (method === 'POST' && /\/v1\/messages$/.test(path)) {
      state.modelCalls.push('messages');
      return json(res, 200, anthropicMessage(body()));
    }

    // OpenSearch
    if (method === 'POST' && path === '/_plugins/_ppl') {
      const query = String(body().query ?? '');
      const source = /^source=\s*(\S+)/.exec(query)?.[1] ?? '';
      const docs = /evaluation/.test(source) ? state.logs.filter((d) => d.eventName === 'gen_ai.evaluation.result') : state.spans;
      return json(res, 200, runPpl(docs, query));
    }
    if (/\/_search$/.test(path)) return json(res, 200, EMPTY_SEARCH);
    if (/\/_count$/.test(path)) return json(res, 200, { count: 0 });
    if (path.startsWith('/_cat/indices')) return json(res, 200, []);
    if (path === '/' && (method === 'GET' || method === 'HEAD')) {
      return json(res, 200, { name: 'fake', cluster_name: 'fake', version: { number: '3.3.0', distribution: 'opensearch' } });
    }
    if (method === 'HEAD' && /^\/[^_/][^/]*$/.test(path)) {
      res.writeHead(200);
      return void res.end();
    }

    state.unhandled.push(`${method} ${path}`);
    json(res, 404, { error: `fake services: no route for ${method} ${path}` });
  }

  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((e: unknown) => {
      state.unhandled.push(`${req.method} ${req.url}: ${(e as Error).message}`);
      json(res, 500, { error: String(e) });
    });
  };
  // HTTP/1.1 and cleartext HTTP/2 on one port: the AWS SDK streams (ConverseStream) over HTTP/2,
  // everything else is HTTP/1.1. A connection that opens with the HTTP/2 preface goes to h2.
  const h1 = createServer(onRequest);
  const h2 = createHttp2Server(onRequest as never);
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', (first) => {
      if (first.subarray(0, 3).toString() !== 'PRI') {
        socket.pause();
        socket.unshift(first);
        h1.emit('connection', socket);
        socket.resume();
        return;
      }
      // HTTP/2 reads the socket's handle directly, so it gets a stream that replays the
      // first bytes, then relays the socket.
      const relay = new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          socket.write(chunk, done);
        },
        final(done) {
          socket.end();
          done();
        },
      });
      relay.push(first);
      socket.on('data', (d) => relay.push(d));
      socket.on('end', () => relay.push(null));
      socket.on('error', () => relay.destroy());
      relay.on('error', () => socket.destroy());
      h2.emit('connection', relay);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    ...state,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
