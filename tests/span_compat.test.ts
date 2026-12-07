// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * OpenTelemetry JS 1.x and 2.x span fields: a user's exporter written for 1.x spans still
 * reads parentSpanId / instrumentationLibrary, and the SigV4 exporter serializes spans of a
 * 1.x provider (parentSpanId / instrumentationLibrary only) with their parent and scope.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ROOT_CONTEXT, trace, TraceFlags } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { register } from '../src/register.js';
import { AWSSigV4OTLPExporter } from '../src/exporters.js';
import { LegacySpanFieldsProcessor, withCurrentFields, withLegacyFields } from '../src/span_compat.js';
import { decodeOtlp } from './helpers/otlp_proto.js';

const TRACE_ID = 'b109337ec7745e8429515abede895c61';
const PARENT = 'aaaaaaaaaaaaaaaa';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock('@aws-sdk/credential-providers');
});

describe('OTel JS 1.x span fields', () => {
  it("a user's exporter gets spans that also carry parentSpanId and instrumentationLibrary", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = await register({ exporter, batch: false, setGlobal: false, logs: false, autoInstrument: false });
    const parent = trace.setSpanContext(ROOT_CONTEXT, { traceId: TRACE_ID, spanId: PARENT, traceFlags: TraceFlags.SAMPLED });
    provider.getTracer('scope-a', '1.2').startSpan('child', {}, parent).end();
    const [span] = exporter.getFinishedSpans() as unknown as Array<Record<string, { name?: string } | string>>;
    expect(span.parentSpanId).toBe(PARENT);
    expect((span.instrumentationLibrary as { name: string }).name).toBe('scope-a');
    // Not enumerable: the span's own shape is unchanged.
    expect(Object.keys(span)).not.toContain('parentSpanId');
    await provider.shutdown();
  });

  it('the shim keeps fields a span already has, and leaves a span without a parent alone', () => {
    const own = { parentSpanId: 'x', instrumentationLibrary: { name: 'lib' }, spanContext: () => ({}) };
    expect(withLegacyFields(own as unknown as ReadableSpan)).toBe(own);
    expect(own.parentSpanId).toBe('x');
    const root = { instrumentationScope: undefined } as unknown as ReadableSpan;
    withLegacyFields(root);
    expect('parentSpanId' in root).toBe(false);
    withCurrentFields(root);
    expect('parentSpanContext' in root).toBe(false);
    const processor = new LegacySpanFieldsProcessor();
    processor.onStart();
    return Promise.all([processor.forceFlush(), processor.shutdown()]);
  });

  it('the SigV4 exporter sends the parent and scope of a span with the 1.x fields only', async () => {
    // Static credentials, as in tests/exporters.test.ts (no provider chain on any Node version).
    vi.doMock('@aws-sdk/credential-providers', () => ({
      fromNodeProviderChain: () => async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' }),
    }));
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const legacy = {
      name: 'old',
      kind: 0,
      spanContext: () => ({ traceId: TRACE_ID, spanId: '1234567890abcdef', traceFlags: 1 }),
      parentSpanId: PARENT,
      instrumentationLibrary: { name: 'old-lib', version: '0.1' },
      startTime: [1, 0],
      endTime: [2, 0],
      duration: [1, 0],
      status: { code: 0 },
      attributes: {},
      links: [],
      events: [],
      ended: true,
      resource: { attributes: {}, getRawAttributes: () => [] },
      droppedAttributesCount: 0,
      droppedEventsCount: 0,
      droppedLinksCount: 0,
    };
    const exporter = new AWSSigV4OTLPExporter({ endpoint: 'https://pipe.us-east-1.osis.amazonaws.com/v1/traces', region: 'us-east-1' });
    const result = await new Promise<{ code: number; error?: Error }>((resolve) => exporter.export([legacy as never], resolve));
    expect(result.error?.message).toBeUndefined();
    expect(result.code).toBe(0);
    const body = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as Uint8Array;
    const sent = decodeOtlp('trace', body, { bytes: String });
    const scope = sent.resourceSpans[0].scopeSpans[0];
    expect(scope.scope.name).toBe('old-lib');
    expect(Buffer.from(scope.spans[0].parentSpanId, 'base64').toString('hex')).toBe(PARENT);
  });
});
