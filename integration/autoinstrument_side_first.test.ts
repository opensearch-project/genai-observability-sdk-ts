// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Own file: the instrumentations are process-wide and the first register() wins, so here a
 * setGlobal: false pipeline is the first to turn them on.
 */

import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { register } from '../src/index.js';

const require = createRequire(import.meta.url);
let server: Server;
let mockUrl = '';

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
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('a setGlobal: false pipeline that registers first', () => {
  it('IT-AUTO-008 a setGlobal: false pipeline that registers first instruments with its own provider', async () => {
    const debug = new InMemorySpanExporter();
    const side = await register({ exporter: debug, batch: false, logs: false, setGlobal: false });
    try {
      const { OpenAI } = require('openai') as typeof import('openai');
      const client = new OpenAI({ apiKey: 'test', baseURL: `${mockUrl}/v1` });
      await client.chat.completions.create({ model: 'mock-gpt', messages: [{ role: 'user', content: 'Hello' }] });
      // Read before shutdown: an InMemorySpanExporter forgets its spans when shut down.
      const chats = debug.getFinishedSpans().filter((s) => s.attributes['gen_ai.operation.name'] === 'chat');
      expect(chats.map((s) => s.attributes['gen_ai.request.model'])).toEqual(['mock-gpt']);
    } finally {
      await side.shutdown();
    }
  });
});
