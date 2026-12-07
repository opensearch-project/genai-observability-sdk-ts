// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// No tests/setup.ts. Own file: instrumentations are process-wide, and this needs the first load.
import { createRequire } from 'node:module';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { expect, it, vi } from 'vitest';
import { register } from '../src/register.js';
import { chatWithOpenAI } from './fixtures/openai-chat.js';

const require = createRequire(import.meta.url);

it('UT-AUTO-014 concurrent first register() calls load one instrumentation instance: the first wins, without a warning', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const a = new InMemorySpanExporter();
  const b = new InMemorySpanExporter();
  const [pa, pb] = await Promise.all([
    register({ exporter: a, batch: false, logs: false, setGlobal: false }),
    register({ exporter: b, batch: false, logs: false, setGlobal: false }),
  ]);
  try {
    await chatWithOpenAI(require);
    const chats = (e: InMemorySpanExporter) => e.getFinishedSpans().filter((s) => s.attributes['gen_ai.operation.name'] === 'chat');
    // Read before shutdown: an InMemorySpanExporter forgets its spans when shut down.
    expect([chats(a).length, chats(b).length]).toEqual([1, 0]);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  } finally {
    await pa.shutdown();
    await pb.shutdown();
  }
});
