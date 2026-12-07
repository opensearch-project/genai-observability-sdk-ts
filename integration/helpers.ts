// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Shared settings of the integration suite. The stack is integration/docker-compose.yml
 * (compose project sdkts-it): OTel Collector -> Data Prepper -> OpenSearch.
 */

import { randomUUID } from 'node:crypto';

export const OPENSEARCH_URL = process.env.SDKTS_IT_OPENSEARCH_URL ?? 'http://127.0.0.1:39200';
export const OTLP_HTTP_URL = process.env.SDKTS_IT_OTLP_HTTP_URL ?? 'http://127.0.0.1:39318';
export const OTLP_GRPC_URL = process.env.SDKTS_IT_OTLP_GRPC_URL ?? 'http://127.0.0.1:39317';

export const SPAN_INDEX = 'otel-v1-apm-span-*';
export const EVALUATION_INDEX = 'otel-v1-genai-evaluation*';
export const LOGS_INDEX = 'logs-otel-v1*';

/** A name unique to this run, so tests never see each other's data. */
export function unique(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

/** Poll `fn` until it returns a value `done` accepts (default: truthy / non-empty), or time out. */
export async function waitFor<T>(
  fn: () => Promise<T>,
  done: (value: T) => boolean = (v) => (Array.isArray(v) ? v.length > 0 : Boolean(v)),
  { timeoutMs = 60_000, intervalMs = 500, what = 'data' } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  let error: unknown;
  for (;;) {
    try {
      last = await fn();
      if (done(last)) return last;
    } catch (e) {
      error = e;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(last)?.slice(0, 500)}`, {
        cause: error,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** `_search` on OpenSearch, returning the `_source` of each hit. */
export async function search(index: string, query: Record<string, unknown>, size = 100): Promise<Record<string, unknown>[]> {
  const response = await fetch(`${OPENSEARCH_URL}/${index}/_search?ignore_unavailable=true&allow_no_indices=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ size, query, sort: [{ '@timestamp': { order: 'asc', unmapped_type: 'date' } }] }),
  });
  if (!response.ok) throw new Error(`search ${index}: ${response.status} ${await response.text()}`);
  const body = (await response.json()) as { hits: { hits: Array<{ _source: Record<string, unknown> }> } };
  return body.hits.hits.map((h) => h._source);
}

/** The spans of a service. */
export const spansOf = (service: string) => search(SPAN_INDEX, { term: { serviceName: service } }, 500);

/** The evaluation results of a service. */
export const resultsOf = (service: string) =>
  search(EVALUATION_INDEX, { term: { 'resource.attributes.service.name': service } }, 500);

export const attrs = (doc: Record<string, unknown>) => (doc['attributes'] ?? {}) as Record<string, unknown>;
