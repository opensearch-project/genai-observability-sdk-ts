// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Attributes carried to every span started in a scope, on OpenTelemetry baggage: the shape of
 * Langfuse's `propagate_attributes`, the mechanism of Strands Agents (baggage entries copied onto
 * spans by a BaggageSpanProcessor). Baggage crosses services in the W3C `baggage` header when the
 * application propagates context, so a downstream service's spans get them too.
 */

import { context, propagation, type Baggage } from '@opentelemetry/api';
import { BaggageSpanProcessor } from '@opentelemetry/baggage-span-processor';
import { AGENT_VERSION_KEY } from './internal.js';

/** `gen_ai.conversation.id`: the session (conversation) of a span. */
export const SESSION_ID_KEY = 'gen_ai.conversation.id';
/** `user.id` (OTel general semantic conventions). */
export const USER_ID_KEY = 'user.id';

/** The baggage keys register() always copies onto spans. */
export const PROPAGATED_KEYS: readonly string[] = [SESSION_ID_KEY, USER_ID_KEY, AGENT_VERSION_KEY];

/** Metadata keys propagateAttributes() set in this process: copied onto spans too. */
const metadataKeys = new Set<string>();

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
}

let warnedInvalid = new Set<string>();

/** @internal For tests: warn about invalid values again, and forget the metadata keys. */
export function resetPropagation(): void {
  warnedInvalid = new Set();
  metadataKeys.clear();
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
 * The attributes ride on OpenTelemetry baggage, so a service that receives the W3C `baggage`
 * header stamps its spans too (register() copies `gen_ai.conversation.id`, `user.id` and
 * `gen_ai.agent.version` from baggage, and the metadata keys set in its own process; see
 * `register({ baggageKeyPredicate })` for others). Baggage is sent to every service the
 * application calls with context propagation on: do not put secrets in it.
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
          if (v !== undefined) {
            metadataKeys.add(key);
            entries.push([key, v]);
          }
        }
      }
    }
  }
  const active = context.active();
  let baggage: Baggage = propagation.getBaggage(active) ?? propagation.createBaggage();
  for (const [key, value] of entries) baggage = baggage.setEntry(key, { value });
  return context.with(propagation.setBaggage(active, baggage), fn);
}

/**
 * @internal The baggage keys copied onto spans: the SDK's keys, the metadata keys set with
 * propagateAttributes() in this process, and those `extra` accepts.
 */
export function baggageKeyPredicate(extra?: (key: string) => boolean): (key: string) => boolean {
  return (key) => PROPAGATED_KEYS.includes(key) || metadataKeys.has(key) || (extra?.(key) ?? false);
}

/**
 * @internal The span processor register() installs: copies the propagated baggage entries onto
 * every span when it starts.
 */
export function propagationProcessor(extra?: (key: string) => boolean): BaggageSpanProcessor {
  return new BaggageSpanProcessor(baggageKeyPredicate(extra));
}
