// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * An app that registers its own OpenAIInstrumentation (its own provider and config) before
 * register(): register() leaves that patch alone, with one warning, so each OpenAI call is traced
 * once, by the app's pipeline. Own file: instrumentations are process-wide.
 */

import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { OpenAIInstrumentation } from '@opentelemetry/instrumentation-openai';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BasicTracerProvider } from '../src/provider.js';
import { SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { observe, Op, register } from '../src/index.js';
import { autoInstrument } from '../src/register.js';
import { attrs, OTLP_HTTP_URL, spansOf, unique, waitFor } from './helpers.js';

const require = createRequire(import.meta.url);
const APP_SERVICE = unique('it-auto-app');
const SDK_SERVICE = unique('it-auto-sdk');

let server: Server;
let mockUrl: string;
let appProvider: BasicTracerProvider;
let provider: BasicTracerProvider;
let warnings: string[];

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-app',
          object: 'chat.completion',
          created: 1,
          model: 'app-model',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hi' } }],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  mockUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  appProvider = new BasicTracerProvider({ resource: resourceFromAttributes({ 'service.name': APP_SERVICE }) });
  appProvider.addSpanProcessor(new SimpleSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${OTLP_HTTP_URL}/v1/traces` }) }));
  registerInstrumentations({ instrumentations: [new OpenAIInstrumentation()], tracerProvider: appProvider });

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  provider = (await register({ endpoint: OTLP_HTTP_URL, serviceName: SDK_SERVICE })) as unknown as BasicTracerProvider;
  const { OpenAI } = require('openai') as typeof import('openai');
  const client = new OpenAI({ apiKey: 'test', baseURL: `${mockUrl}/v1` });
  await observe({ name: 'app_agent', op: Op.INVOKE_AGENT }, async () => {
    await client.chat.completions.create({ model: 'app-model', messages: [{ role: 'user', content: 'Hello' }] });
  })();
  warnings = warn.mock.calls.map((c) => String(c[0]));
  warn.mockRestore();
  await Promise.all([provider.forceFlush(), appProvider.forceFlush()]);
}, 120_000);

afterAll(async () => {
  await Promise.all([provider?.shutdown(), appProvider?.shutdown()]);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('an OpenAIInstrumentation the app registered first', () => {
  it('IT-AUTO-005 keeps the patch: the chat span goes to the app pipeline, once', async () => {
    const [appChat] = await waitFor(() => spansOf(APP_SERVICE), undefined, { what: 'the app chat span' });
    expect(attrs(appChat)['gen_ai.request.model']).toBe('app-model');
    const sdkSpans = await waitFor(() => spansOf(SDK_SERVICE), undefined, { what: 'the SDK agent span' });
    expect(sdkSpans.map((s) => s['name'])).toEqual(['invoke_agent app_agent']);
  });

  it('IT-AUTO-006 warns once, naming the option that turns it off', () => {
    const foreign = warnings.filter((m) => m.includes('already instrumented'));
    expect(foreign).toHaveLength(1);
    expect(foreign[0]).toContain('autoInstrument: { openai: false }');
  });

  it('IT-AUTO-003 autoInstrument() skips an instrumentation that fails when wired to the provider', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const enabled = await autoInstrument(provider, [
      { packageName: new URL('../tests/fixtures/throwing-instrumentation.mjs', import.meta.url).href, exportName: 'Throwing', supported: '*' },
    ]);
    expect(enabled).toEqual([]);
    expect(String(warn.mock.calls[0][0])).toContain('failed to instrument: no provider for you');
    warn.mockRestore();
  });
});
