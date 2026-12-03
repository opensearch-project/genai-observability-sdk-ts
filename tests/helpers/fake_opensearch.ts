// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * An in-memory stand-in for the `_search` API, enough for the queries OpenSearchTraceRetriever
 * sends: bool (filter, should + minimum_should_match, must_not), term, terms, range (gte, gt, lt, lte),
 * exists, constant_score; sort with search_after; size; and the by_trace terms aggregation
 * (with min, max and terms sub-aggregations, ordered by the first start). Documents keep attribute keys flat, as Data
 * Prepper writes them (`attributes['gen_ai.agent.name']`).
 */

type Doc = Record<string, unknown>;

/** The value of a query field: `attributes.gen_ai.agent.name` reads the flat attribute key. */
function valueOf(doc: Doc, field: string): unknown {
  if (field in doc) return doc[field];
  for (const map of ['attributes', 'resource.attributes']) {
    if (field.startsWith(`${map}.`)) {
      const container = map.split('.').reduce<unknown>((o, k) => (o as Doc | undefined)?.[k], doc) as Doc | undefined;
      return container?.[field.slice(map.length + 1)];
    }
  }
  return field.split('.').reduce<unknown>((o, k) => (o as Doc | undefined)?.[k], doc);
}

/** The values of a terms query as a Set, built once per query array (a fast lookup on big indexes). */
const valueSets = new WeakMap<unknown[], Set<unknown>>();
function setOf(values: unknown[]): Set<unknown> {
  let set = valueSets.get(values);
  if (!set) valueSets.set(values, (set = new Set(values)));
  return set;
}

function matches(doc: Doc, query: Doc | undefined): boolean {
  if (!query) return true;
  const [[kind, spec]] = Object.entries(query) as [[string, Doc]];
  switch (kind) {
    case 'bool': {
      const filter = (spec['filter'] as Doc[] | undefined) ?? [];
      const should = (spec['should'] as Doc[] | undefined) ?? [];
      const mustNot = (spec['must_not'] as Doc[] | undefined) ?? [];
      const minShould = (spec['minimum_should_match'] as number | undefined) ?? (filter.length > 0 ? 0 : 1);
      return (
        filter.every((q) => matches(doc, q)) &&
        mustNot.every((q) => !matches(doc, q)) &&
        (should.length === 0 || should.filter((q) => matches(doc, q)).length >= minShould)
      );
    }
    case 'term': {
      const [[field, value]] = Object.entries(spec);
      return valueOf(doc, field) === value;
    }
    case 'terms': {
      const [[field, values]] = Object.entries(spec);
      return setOf(values as unknown[]).has(valueOf(doc, field));
    }
    case 'range': {
      const [[field, bounds]] = Object.entries(spec) as [[string, { gte?: unknown; gt?: unknown; lt?: unknown; lte?: unknown }]];
      const raw = valueOf(doc, field);
      if (raw === undefined) return false;
      // Numbers compare as numbers, times to the nanosecond.
      const time = field === 'startTime' || field === 'endTime' || field === '@timestamp';
      // Keywords (traceId) compare as strings.
      const key = (v: unknown) => (field === 'traceId' ? String(v) : typeof v === 'number' && !time ? v : nanos(v));
      const value = key(raw);
      return (
        (bounds.gte === undefined || value >= key(bounds.gte)) &&
        (bounds.gt === undefined || value > key(bounds.gt)) &&
        (bounds.lt === undefined || value < key(bounds.lt)) &&
        (bounds.lte === undefined || value <= key(bounds.lte))
      );
    }
    case 'exists':
      return valueOf(doc, String(spec['field'])) !== undefined;
    case 'constant_score':
      return matches(doc, spec['filter'] as Doc);
    default:
      throw new Error(`fake OpenSearch: unsupported query ${kind}`);
  }
}

/** Nanoseconds since the epoch of an ISO time, as a sortable string (like date_nanos). */
/**
 * A time as epoch nanoseconds (a string of digits that sorts like the time), as OpenSearch sorts a
 * date_nanos field: ISO with Z or an offset (+00:00), or epoch milliseconds (a number).
 */
function nanos(value: unknown): string {
  if (typeof value === 'number') return `${String(Math.floor(value / 1000)).padStart(12, '0')}${String((value % 1000) * 1_000_000).padStart(9, '0')}`;
  const m = /^(.*?)(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(String(value ?? ''));
  if (!m) return '';
  return `${String(Date.parse(`${m[1]}${m[3]}`) / 1000).padStart(12, '0')}${(m[2] ?? '').padEnd(9, '0')}`;
}

/** A time as epoch milliseconds (aggregations give min / max that way). */
function millis(value: unknown): number {
  return typeof value === 'number' ? value : Date.parse(String(value));
}

function sortKey(doc: Doc, sort: Doc[]): unknown[] {
  return sort.map((s) => {
    const [field] = Object.keys(s);
    return field === 'startTime' || field === 'endTime' ? nanos(doc[field]) : String(valueOf(doc, field) ?? '');
  });
}

function compare(a: unknown[], b: unknown[], sort: Doc[]): number {
  for (let i = 0; i < sort.length; i++) {
    const [spec] = Object.values(sort[i]) as [{ order: string }];
    const c = String(a[i]) < String(b[i]) ? -1 : String(a[i]) > String(b[i]) ? 1 : 0;
    if (c !== 0) return spec.order === 'desc' ? -c : c;
  }
  return 0;
}

export interface FakeSearch {
  (params: Doc): Promise<Doc>;
  calls: Doc[];
}

/** A `search` function over `docs` (span documents, or evaluation events). */
export function fakeSearch(docs: Doc[]): FakeSearch {
  const calls: Doc[] = [];
  const search = (async (params: Doc): Promise<Doc> => {
    calls.push(params);
    const body = params['body'] as Doc;
    const matching = docs.filter((d) => matches(d, body['query'] as Doc));
    const aggs = body['aggs'] as Doc | undefined;
    if (aggs) {
      const byTrace = aggs['by_trace'] as Doc;
      const terms = byTrace['terms'] as { field: string; size: number };
      const sub = byTrace['aggs'] as Record<string, Record<string, { field: string }>> | undefined;
      const groups = new Map<string, Doc[]>();
      for (const d of matching) {
        const key = String(valueOf(d, terms.field));
        groups.set(key, [...(groups.get(key) ?? []), d]);
      }
      const buckets = [...groups].map(([key, group]) => {
        const bucket: Doc & { key: string; first: string } = { key, doc_count: group.length, first: group.map((d) => nanos(d["startTime"])).sort()[0] };
        for (const [name, spec] of Object.entries(sub ?? {})) {
          const [[fn, { field }]] = Object.entries(spec);
          // Pipeline aggregations run on the buckets below.
          if (name === 'first_start' || fn === 'bucket_selector' || fn === 'bucket_sort') continue;
          if (fn === 'terms') {
            // A terms sub-aggregation: the most frequent values, ties by value.
            const counts = new Map<string, number>();
            for (const d of group) {
              const v = valueOf(d, field);
              if (v !== undefined) counts.set(String(v), (counts.get(String(v)) ?? 0) + 1);
            }
            const terms = spec[fn] as unknown as { size?: number; order?: Array<Record<string, string>> };
            const size = terms.size ?? 10;
            // Nested min / max sub-aggregations over the documents with that value.
            const nested = (spec as unknown as { aggs?: Record<string, Record<string, { field: string }>> }).aggs ?? {};
            const minOf = (key: string, n: string) => {
              const [[, { field: f }]] = Object.entries(nested[n]);
              const times = group.filter((d) => String(valueOf(d, field)) === key).map((d) => valueOf(d, f)).filter((v) => v !== undefined).map(millis);
              return times.length > 0 ? Math.min(...times) : Infinity;
            };
            const byOrder = terms.order?.[0] ? Object.keys(terms.order[0])[0] : undefined;
            const keys = [...counts]
              .sort((x, y) =>
                byOrder && byOrder !== '_key'
                  ? minOf(x[0], byOrder) - minOf(y[0], byOrder) || (x[0] < y[0] ? -1 : 1)
                  : y[1] - x[1] || (x[0] < y[0] ? -1 : 1),
              )
              .slice(0, size);
            bucket[name] = {
              buckets: keys.map(([key, doc_count]) => {
                const inner: Doc = { key, doc_count };
                const members = group.filter((d) => String(valueOf(d, field)) === key);
                for (const [n, sub] of Object.entries(nested)) {
                  const [[f2, { field: f }]] = Object.entries(sub);
                  const times = members.map((d) => valueOf(d, f)).filter((v) => v !== undefined).map(millis);
                  // OpenSearch gives null for a min / max over no values.
                  inner[n] = { value: times.length === 0 ? null : f2 === 'min' ? Math.min(...times) : Math.max(...times) };
                }
                return inner;
              }),
            };
            continue;
          }
          const times = group.map((d) => valueOf(d, field)).filter((v) => v !== undefined).map(millis);
          // OpenSearch gives null for a min / max over no values.
          bucket[name] = { value: times.length === 0 ? null : fn === 'min' ? Math.min(...times) : Math.max(...times) };
        }
        return bucket;
      });
      buckets.sort((x, y) => (x.first < y.first ? -1 : x.first > y.first ? 1 : x.key < y.key ? -1 : 1));
      let kept: typeof buckets = buckets.slice(0, terms.size);
      const other = buckets.length - kept.length;
      // bucket_selector with the keyset script of the page reads: after (k0, t0) in the order.
      for (const spec of Object.values(sub ?? {}) as Doc[]) {
        const selector = spec['bucket_selector'] as { buckets_path: Record<string, string>; script: { source: string; params: { k0: number } } } | undefined;
        if (!selector) continue;
        // As OpenSearch: a selector reads numbers only (a metric), not the bucket key.
        if (Object.values(selector.buckets_path).includes('_key')) throw new Error('buckets_path must reference a number');
        const { k0 } = selector.script.params;
        const op = /params\.k (==|<|>) params\.k0/.exec(selector.script.source)![1];
        // gap_policy skip: a bucket without a value is left out.
        kept = kept.filter((b) => {
          const k = (b['k'] as { value: number | null }).value;
          if (k === null) return false;
          return op === '==' ? k === k0 : op === '<' ? k < k0 : k > k0;
        });
      }
      // bucket_sort by the k metric, then the key, in one direction, and its size.
      for (const spec of Object.values(sub ?? {}) as Doc[]) {
        const sorter = spec['bucket_sort'] as { sort: Array<Record<string, { order: string }>>; size: number } | undefined;
        if (!sorter) continue;
        const sign = Object.values(sorter.sort[0])[0].order === 'desc' ? -1 : 1;
        // gap_policy skip: a bucket without a value is left out.
        kept = [...kept.filter((b) => (b['k'] as { value: number | null }).value !== null)]
          .sort((x, y) => sign * (((x['k'] as { value: number }).value - (y['k'] as { value: number }).value) || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0)))
          .slice(0, sorter.size);
      }
      return {
        body: {
          aggregations: {
            by_trace: { buckets: kept.map(({ first: _first, ...b }) => b), sum_other_doc_count: other },
          },
        },
      };
    }
    const sort = body['sort'] as Doc[];
    const keyed = matching.map((d) => ({ d, key: sortKey(d, sort) })).sort((x, y) => compare(x.key, y.key, sort));
    const after = body['search_after'] as unknown[] | undefined;
    const rest = after ? keyed.filter((k) => compare(k.key, after, sort) > 0) : keyed;
    const page = rest.slice(0, Number(body['size']));
    return { body: { hits: { hits: page.map((k) => ({ _source: k.d, sort: k.key })) } } };
  }) as FakeSearch;
  search.calls = calls;
  return search;
}
