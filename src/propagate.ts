// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Attributes carried to every span started in a scope: the shape of Langfuse's
 * `propagate_attributes`. In-process they ride on an OpenTelemetry context value that
 * register()'s span processor reads; with `asBaggage: true` they are also written to W3C
 * baggage, so a downstream service that opts in (register({ baggageKeyPredicate })) stamps
 * its spans too. Incoming baggage is not trusted by default: any caller can set it.
 */

import { context, createContextKey, propagation, type Baggage, type Context } from '@opentelemetry/api';
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { AGENT_VERSION_KEY } from './internal.js';

/** `gen_ai.conversation.id`: the session (conversation) of a span. */
export const SESSION_ID_KEY = 'gen_ai.conversation.id';
/** `user.id` (OTel general semantic conventions). */
export const USER_ID_KEY = 'user.id';

/** The keys propagateAttributes() sets from its options (metadata cannot set them). */
export const PROPAGATED_KEYS: readonly string[] = [SESSION_ID_KEY, USER_ID_KEY, AGENT_VERSION_KEY];

/** The context value propagateAttributes() sets: the attributes of the scope. */
const ATTRIBUTES_KEY = createContextKey('opensearch-genai-observability-sdk propagated attributes');

/** The longest value propagated (Langfuse's limit), and the allowed characters (US-ASCII). */
const MAX_VALUE_LENGTH = 200;
// eslint-disable-next-line no-control-regex
const ASCII = /^[\x00-\x7f]*$/;

export interface PropagateAttributesOptions {
  /** `gen_ai.conversation.id` of every span in the scope: groups its traces into a session. */
  sessionId?: string;
  /** `user.id` of every span in the scope. */
  userId?: string;
  /**
   * `gen_ai.agent.version`: the version of the independently versioned part of the
   * application, such as an agent (Langfuse's `version`).
   */
  version?: string;
  /** More attributes, by name: string keys, string, number or boolean values (sent as strings). */
  metadata?: Record<string, string | number | boolean>;
  /**
   * Also write the attributes to W3C baggage (default false), so they cross to the services
   * this one calls with context propagation. Baggage is sent to every one of them: do not set
   * it for values they must not see. The receiving service copies them onto its spans only when
   * it opts in with `register({ baggageKeyPredicate })`.
   */
  asBaggage?: boolean;
}

let warnedInvalid = new Set<string>();

/** @internal For tests: warn about invalid values again. */
export function resetPropagation(): void {
  warnedInvalid = new Set();
}

function dropWarning(key: string, reason: string): void {
  const id = `${key}\u0000${reason}`;
  if (warnedInvalid.has(id)) return;
  warnedInvalid.add(id);
  console.warn(`propagateAttributes(): dropped ${JSON.stringify(key)}: ${reason} (warned once per key and reason)`);
}

/** The value to propagate, or undefined (with a warning) when it cannot be one. */
function valueOf(key: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    dropWarning(key, 'the value must be a string, number or boolean');
    return undefined;
  }
  const text = String(value);
  if (text === '' || text.length > MAX_VALUE_LENGTH || !ASCII.test(text)) {
    dropWarning(key, `the value must be 1 to ${MAX_VALUE_LENGTH} US-ASCII characters`);
    return undefined;
  }
  return text;
}

/**
 * Run `fn` with attributes that every span started inside it gets: spans of the agent, of its
 * tools and LLM calls, of third-party instrumentations, nested and across `await` (with a
 * context manager, which register() installs). An inner call overrides the keys it sets.
 * Returns what `fn` returns.
 *
 * `sessionId` becomes `gen_ai.conversation.id`, `userId` `user.id`, `version`
 * `gen_ai.agent.version`; `metadata` keys are used as given (values sent as strings). Invalid
 * values (not 1 to 200 US-ASCII characters, or not a string, number or boolean) and metadata keys
 * the SDK owns are dropped with a warning once per key and reason; the call never throws for them. Spans
 * started before the call do not get the attributes.
 *
 * A key a span already has when it starts (set in `startSpan` attributes) keeps its value.
 *
 * In-process the attributes ride on the OpenTelemetry context, never on the wire. With
 * `asBaggage: true` they are also written to W3C baggage, which crosses to every service the
 * application calls with context propagation on (do not put secrets in it); a receiving service
 * stamps them only when it opts in with `register({ baggageKeyPredicate })`. Incoming baggage
 * is not copied by default because any caller can set it (it would let a client forge
 * `user.id` or `gen_ai.conversation.id`), as Langfuse (`as_baggage=False` by default) and
 * Strands Agents (an explicit baggage processor) do.
 */
export function propagateAttributes<T>(options: PropagateAttributesOptions, fn: () => T): T {
  if (typeof fn !== 'function') throw new Error('propagateAttributes(): fn must be a function');
  const entries: Array<[string, string]> = [];
  const add = (key: string, value: unknown) => {
    const v = valueOf(key, value);
    if (v !== undefined) entries.push([key, v]);
  };
  add(SESSION_ID_KEY, options?.sessionId);
  add(USER_ID_KEY, options?.userId);
  add(AGENT_VERSION_KEY, options?.version);
  const metadata = options?.metadata;
  if (metadata !== undefined) {
    if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
      dropWarning('metadata', 'metadata must be an object of attribute names to values');
    } else {
      for (const [key, value] of Object.entries(metadata)) {
        if (key.trim() === '' || !ASCII.test(key)) {
          dropWarning(key, 'a metadata key must be a non-empty US-ASCII string');
        } else if (PROPAGATED_KEYS.includes(key)) {
          dropWarning(key, 'the SDK sets this key: use sessionId, userId or version');
        } else {
          const v = valueOf(key, value);
          if (v !== undefined) entries.push([key, v]);
        }
      }
    }
  }
  const asBaggage = options?.asBaggage === true;
  /** `base` with the scope's attributes (and baggage entries) layered on top. */
  const enter = (base: Context): Context => {
    const attributes: Record<string, string> = { ...((base.getValue(ATTRIBUTES_KEY) as Record<string, string> | undefined) ?? {}) };
    for (const [key, value] of entries) attributes[key] = value;
    let next: Context = base.setValue(ATTRIBUTES_KEY, attributes);
    if (asBaggage) {
      let baggage: Baggage = propagation.getBaggage(base) ?? propagation.createBaggage();
      for (const [key, value] of entries) baggage = baggage.setEntry(key, { value });
      next = propagation.setBaggage(next, baggage);
    }
    return next;
  };
  return scoped(enter, context.with(enter(context.active()), fn));
}

type Step = 'next' | 'throw' | 'return';

/**
 * A generator (sync or async) runs its body at each `next()`, after `fn` has returned: each step
 * of a generator `fn` returns runs in the scope too, while the consumer between items is outside
 * it. The body's context is carried across its steps: the first step layers the scope on the
 * context active then (the consumer's active span is the starting parent), and every later step
 * runs in that same context, whatever the consumer has active at that time. The result is a real
 * generator of the same kind, delegating each step. Any other value is returned as is.
 */
function scoped<T>(enter: (base: Context) => Context, value: T): T {
  const tag = Object.prototype.toString.call(value);
  if (tag === '[object Generator]') return delegateSync(enter, value as unknown as Generator) as T;
  if (tag === '[object AsyncGenerator]') return delegateAsync(enter, value as unknown as AsyncGenerator) as T;
  return value;
}

function* delegateSync(enter: (base: Context) => Context, gen: Generator): Generator {
  let step: Step = 'next';
  let arg: unknown;
  let done = false;
  let body: Context | undefined;
  const inBody = () => (body ??= enter(context.active()));
  try {
    for (;;) {
      const method = step;
      const result = context.with(inBody(), () => gen[method](arg as never));
      if (result.done) {
        done = true;
        return result.value;
      }
      try {
        arg = yield result.value;
        step = 'next';
      } catch (error) {
        step = 'throw';
        arg = error;
      }
    }
  } finally {
    // The consumer stopped early (return(), a break): the inner generator's finally blocks run in the scope.
    if (!done) context.with(inBody(), () => gen.return(undefined));
  }
}

async function* delegateAsync(enter: (base: Context) => Context, gen: AsyncGenerator): AsyncGenerator {
  let step: Step = 'next';
  let arg: unknown;
  let done = false;
  let body: Context | undefined;
  const inBody = () => (body ??= enter(context.active()));
  try {
    for (;;) {
      const method = step;
      const result = await context.with(inBody(), () => gen[method](arg as never));
      if (result.done) {
        done = true;
        return result.value;
      }
      try {
        arg = yield result.value;
        step = 'next';
      } catch (error) {
        step = 'throw';
        arg = error;
      }
    }
  } finally {
    if (!done) await context.with(inBody(), () => gen.return(undefined));
  }
}

/**
 * @internal The span processor register() installs: copies the attributes of the
 * propagateAttributes() scope onto every span when it starts, and, when `baggageKeyPredicate`
 * is given, the baggage entries it accepts (OTel's BaggageSpanProcessor, opt-in). A key the
 * span already has, set when it was started, is left as is.
 */
export class PropagatedAttributesProcessor implements SpanProcessor {
  constructor(private readonly baggageKeyPredicate?: (key: string) => boolean) {}

  onStart(span: Span, parentContext: Context): void {
    const own = new Set(Object.keys(span.attributes));
    const set = (key: string, value: string) => {
      if (!own.has(key)) span.setAttribute(key, value);
    };
    const predicate = this.baggageKeyPredicate;
    if (predicate) {
      for (const [key, entry] of propagation.getBaggage(parentContext)?.getAllEntries() ?? []) {
        if (predicate(key)) set(key, entry.value);
      }
    }
    // In-process attributes win over baggage from the caller.
    const attributes = parentContext.getValue(ATTRIBUTES_KEY) as Record<string, string> | undefined;
    for (const [key, value] of Object.entries(attributes ?? {})) set(key, value);
  }

  onEnd(_span: ReadableSpan): void {}

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
