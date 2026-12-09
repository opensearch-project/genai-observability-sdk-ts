// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * The tracer provider `register()` builds and returns.
 *
 * OpenTelemetry JS 2.x takes span processors only at construction and dropped
 * `addSpanProcessor()`, `getActiveSpanProcessor()`, `register()` and the public `resource` of
 * the 1.x `BasicTracerProvider`. This class is the 2.x `TracerProvider` with those members
 * back, so code written against the provider `register()` returned with OTel JS 1.x keeps
 * working: processors added later join an SDK-owned composite processor.
 */

import {
  context,
  propagation,
  trace,
  type Context,
  type ContextManager,
  type TextMapPropagator,
} from '@opentelemetry/api';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { defaultResource, type Resource } from '@opentelemetry/resources';
import {
  TracerProvider,
  type ReadableSpan,
  type Span,
  type SpanProcessor,
  type TracerProviderOptions,
} from '@opentelemetry/sdk-trace';

/** Span processors that can be added after the provider is built, run in order. */
class ComposedSpanProcessor implements SpanProcessor {
  constructor(private readonly processors: SpanProcessor[]) {}

  add(processor: SpanProcessor): void {
    this.processors.push(processor);
  }

  onStart(span: Span, parentContext: Context): void {
    for (const p of this.processors) p.onStart(span, parentContext);
  }

  onEnding(span: Span): void {
    for (const p of this.processors) p.onEnding?.(span);
  }

  onEnd(span: ReadableSpan): void {
    for (const p of this.processors) p.onEnd(span);
  }

  async forceFlush(): Promise<void> {
    await Promise.all(this.processors.map((p) => p.forceFlush()));
  }

  async shutdown(): Promise<void> {
    await Promise.all(this.processors.map((p) => p.shutdown()));
  }
}

/** What `register()` of the provider sets globally, as with OTel JS 1.x. */
export interface SDKRegistrationConfig {
  /** Global propagator; default W3C trace context and baggage; `null` leaves it alone. */
  propagator?: TextMapPropagator | null;
  /** Global context manager; unset or `null` leaves it alone (`register()` of the SDK sets one). */
  contextManager?: ContextManager | null;
}

/** An OTel JS 2.x `TracerProvider` with the 1.x `BasicTracerProvider` members. */
export class BasicTracerProvider extends TracerProvider {
  /** The resource of every span from this provider. */
  readonly resource: Resource;
  private readonly composed: ComposedSpanProcessor;

  constructor(options: TracerProviderOptions = {}) {
    const composed = new ComposedSpanProcessor([...(options.spanProcessors ?? [])]);
    const resource = options.resource ?? defaultResource();
    super({ ...options, resource, spanProcessors: [composed] });
    this.composed = composed;
    this.resource = resource;
  }

  /** Add a span processor; it sees the spans started from now on. */
  addSpanProcessor(spanProcessor: SpanProcessor): void {
    this.composed.add(spanProcessor);
  }

  /** The processor every span goes through (the added processors, in order). */
  getActiveSpanProcessor(): SpanProcessor {
    return this.composed;
  }

  /** Make this the global tracer provider, with a propagator and a context manager. */
  register(config: SDKRegistrationConfig = {}): void {
    trace.setGlobalTracerProvider(this);
    if (config.propagator !== null) {
      propagation.setGlobalPropagator(
        config.propagator ??
          new CompositePropagator({
            propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
          }),
      );
    }
    if (config.contextManager) context.setGlobalContextManager(config.contextManager);
  }
}
