// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Span fields across OpenTelemetry JS 1.x and 2.x. A 2.x `ReadableSpan` has
 * `parentSpanContext` and `instrumentationScope`; a 1.x one has `parentSpanId` and
 * `instrumentationLibrary`. The SDK is on 2.x, but an exporter written for 1.x spans, or a
 * 1.x provider feeding the SDK's exporters, still sees the fields it reads.
 */

import { TraceFlags, type SpanContext } from '@opentelemetry/api';
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace';

interface SpanFields {
  parentSpanId?: string;
  parentSpanContext?: SpanContext;
  instrumentationLibrary?: { name: string; version?: string; schemaUrl?: string };
  instrumentationScope?: { name: string; version?: string; schemaUrl?: string };
}

function define(span: object, key: string, value: unknown): void {
  // Not enumerable: the span's own shape (and what serializes it) is unchanged.
  Object.defineProperty(span, key, { value, configurable: true, enumerable: false, writable: true });
}

/** Add the 1.x field names (`parentSpanId`, `instrumentationLibrary`) to a 2.x span. */
export function withLegacyFields(span: ReadableSpan): ReadableSpan {
  const s = span as unknown as SpanFields;
  if (!('parentSpanId' in s) && s.parentSpanContext) define(span, 'parentSpanId', s.parentSpanContext.spanId);
  if (!('instrumentationLibrary' in s) && s.instrumentationScope) {
    define(span, 'instrumentationLibrary', s.instrumentationScope);
  }
  return span;
}

/** Add the 2.x field names (`parentSpanContext`, `instrumentationScope`) to a 1.x span. */
export function withCurrentFields(span: ReadableSpan): ReadableSpan {
  const s = span as unknown as SpanFields;
  if (!s.parentSpanContext && s.parentSpanId) {
    const parent: SpanContext = {
      traceId: span.spanContext().traceId,
      spanId: s.parentSpanId,
      traceFlags: TraceFlags.SAMPLED,
    };
    define(span, 'parentSpanContext', parent);
  }
  if (!s.instrumentationScope && s.instrumentationLibrary) {
    define(span, 'instrumentationScope', s.instrumentationLibrary);
  }
  return span;
}

/**
 * Gives every ended span the 1.x field names before the export processor runs, so a user's
 * `exporter` written against OpenTelemetry JS 1.x spans keeps reading their parent and scope.
 */
export class LegacySpanFieldsProcessor implements SpanProcessor {
  onStart(): void {}

  onEnd(span: ReadableSpan): void {
    withLegacyFields(span);
  }

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}
