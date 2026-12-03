// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Own file: the instrumentations are process-wide and the first register() wins, so the env
 * vars are read here before any instrumentation is on.
 */

import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { register } from '../src/index.js';

const require = createRequire(import.meta.url);
const saved = { ...process.env };
let server: Server;
let mockUrl = '';

async function chat(): Promise<void> {
  const { OpenAI } = require('openai') as typeof import('openai');
  const client = new OpenAI({ apiKey: 'test', baseURL: `${mockUrl}/v1` });
  await client.chat.completions.create({ model: 'mock-gpt', messages: [{ role: 'user', content: 'Hello' }] });
}
const chats = (e: InMemorySpanExporter) => e.getFinishedSpans().filter((s) => s.attributes['gen_ai.operation.name'] === 'chat');

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-it',
          object: 'chat.completion',
          created: 1,
          model: 'mock-gpt',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hi' } }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  mockUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  process.env = { ...saved };
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('the OTel Node instrumentation env vars', () => {
  it('IT-AUTO-012 the standard disabled/enabled instrumentation env vars are honored, and an explicit option wins over them', async () => {
    // Disabled wins over enabled: OpenAI is not instrumented.
    process.env.OTEL_NODE_ENABLED_INSTRUMENTATIONS = 'openai';
    process.env.OTEL_NODE_DISABLED_INSTRUMENTATIONS = 'openai';
    const off = new InMemorySpanExporter();
    const p1 = await register({ exporter: off, batch: false, logs: false, setGlobal: false });
    try {
      await chat();
      expect(chats(off)).toEqual([]);
    } finally {
      await p1.shutdown();
    }
    // An explicit { openai: true } wins over the env vars.
    const on = new InMemorySpanExporter();
    const p2 = await register({ exporter: on, batch: false, logs: false, setGlobal: false, autoInstrument: { openai: true } });
    try {
      await chat();
      // Read before shutdown: an InMemorySpanExporter forgets its spans when shut down.
      expect(chats(on).map((s) => s.attributes['gen_ai.request.model'])).toEqual(['mock-gpt']);
    } finally {
      await p2.shutdown();
    }
  });
});
