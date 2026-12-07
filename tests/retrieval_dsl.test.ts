// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// OpenSearchTraceRetriever over DSL, against an in-memory _search (tests/helpers/fake_opensearch.ts).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenSearchTraceRetriever, ROOT_RULE_HINT, resetRootHint } from '../src/retrieval.js';
import { fakeSearch } from './helpers/fake_opensearch.js';

type Doc = Record<string, unknown>;

function span(o: {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  start?: string;
  op?: string | null;
  agent?: string;
  marked?: boolean;
  service?: string;
  testRun?: string;
  conversation?: string;
}): Doc {
  const attributes: Doc = {};
  if (o.op !== null) attributes['gen_ai.operation.name'] = o.op ?? 'invoke_agent';
  if (o.agent) attributes['gen_ai.agent.name'] = o.agent;
  if (o.marked) attributes['derived.gen_ai.is_root'] = true;
  if (o.testRun) attributes['test.suite.run.id'] = o.testRun;
  if (o.conversation) attributes['gen_ai.conversation.id'] = o.conversation;
  attributes['gen_ai.input.messages'] = JSON.stringify([{ role: 'user', content: `q ${o.spanId}` }]);
  return {
    traceId: o.traceId,
    spanId: o.spanId,
    parentSpanId: o.parentSpanId ?? '',
    name: `span ${o.spanId}`,
    startTime: o.start ?? '2026-01-01T00:00:00Z',
    serviceName: o.service ?? 'svc',
    attributes,
  };
}

const retrieverOver = (docs: Doc[], pageSize?: number) => {
  const search = fakeSearch(docs);
  const retriever = new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl', pageSize });
  return { retriever, search };
};

// The spans start on 2026-01-01; list reads default to the last 15 minutes, so the clock is set
// just after them.
beforeEach(() => {
  resetRootHint();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T00:10:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('listRootSpans (DSL)', () => {
  it('UT-RET-019 lists agent operations and marked non-model spans, not a judge chat span', async () => {
    const { retriever } = retrieverOver([
      span({ traceId: 'a', spanId: 'agent', start: '2026-01-01T00:00:01Z' }),
      span({ traceId: 'w', spanId: 'workflow', op: 'invoke_workflow', start: '2026-01-01T00:00:02Z' }),
      span({ traceId: 'h', spanId: 'http', op: null, start: '2026-01-01T00:00:03Z' }),
      span({ traceId: 'h', spanId: 'marked', parentSpanId: 'http', op: null, marked: true, start: '2026-01-01T00:00:03.1Z' }),
      span({ traceId: 'j', spanId: 'judge', op: 'chat', marked: true, start: '2026-01-01T00:00:04Z' }),
      span({ traceId: 't', spanId: 'tool', op: 'execute_tool', start: '2026-01-01T00:00:05Z' }),
    ]);
    const roots = await retriever.listRootSpans({ excludeTestRuns: false });
    expect(roots.map((r) => r.spanId)).toEqual(['marked', 'workflow', 'agent']);
  });

  it('UT-RET-020 filters services, since, agentName and test runs on the server, before maxResults', async () => {
    const docs = [
      span({ traceId: 'old', spanId: 'o', agent: 'A', start: '2025-12-31T23:59:00Z' }),
      span({ traceId: 'other-svc', spanId: 's', agent: 'A', service: 'other', start: '2026-01-01T00:00:05Z' }),
      span({ traceId: 'other-agent', spanId: 'b', agent: 'B', start: '2026-01-01T00:00:04Z' }),
      span({ traceId: 'test-run', spanId: 'r', agent: 'A', testRun: 'run-1', start: '2026-01-01T00:00:03Z' }),
      span({ traceId: 'online', spanId: 'ok', agent: 'A', start: '2026-01-01T00:00:01Z' }),
    ];
    const { retriever } = retrieverOver(docs);
    const since = new Date('2026-01-01T00:00:00Z');
    const roots = await retriever.listRootSpans({ services: ['svc'], since, agentName: 'A', maxResults: 1 });
    expect(roots.map((r) => r.traceId)).toEqual(['online']);
    const withRuns = await retriever.listRootSpans({ services: ['svc'], since, agentName: ['A', 'B'], excludeTestRuns: false });
    expect(withRuns.map((r) => r.traceId)).toEqual(['other-agent', 'test-run', 'online']);
  });

  it('UT-RET-021 picks the parentless root of a trace, else its earliest marked span', async () => {
    const { retriever } = retrieverOver([
      span({ traceId: 'p', spanId: 'marked-first', parentSpanId: 'x', marked: true, op: null, start: '2026-01-01T00:00:00Z' }),
      span({ traceId: 'p', spanId: 'parentless', start: '2026-01-01T00:00:01Z' }),
      span({ traceId: 'm', spanId: 'm2', parentSpanId: 'h', marked: true, op: null, start: '2026-01-01T00:00:03Z' }),
      span({ traceId: 'm', spanId: 'm1', parentSpanId: 'h', marked: true, op: null, start: '2026-01-01T00:00:02Z' }),
    ]);
    const roots = await retriever.listRootSpans();
    expect(roots.map((r) => [r.traceId, r.spanId])).toEqual([
      ['m', 'm1'],
      ['p', 'parentless'],
    ]);
  });

  it('UT-RET-022 orders traces by their newest matching span, to the nanosecond, ties by trace id', async () => {
    const { retriever } = retrieverOver([
      span({ traceId: 'b', spanId: '1', start: '2026-01-01T00:00:00.123000001Z' }),
      span({ traceId: 'c', spanId: '2', start: '2026-01-01T00:00:00.123Z' }),
      span({ traceId: 'a', spanId: '3', start: '2026-01-01T00:00:00.123Z' }),
      span({ traceId: 'd', spanId: '4', start: '2026-01-01T00:00:00.124Z' }),
    ]);
    expect((await retriever.listRootSpans()).map((r) => r.traceId)).toEqual(['d', 'b', 'c', 'a']);
  });

  it('UT-RET-023 logs the root rule once when nothing matches', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const { retriever } = retrieverOver([span({ traceId: 'j', spanId: 'judge', op: 'chat' })]);
      expect(await retriever.listRootSpans()).toEqual([]);
      expect(await retriever.listRootSpans()).toEqual([]);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith(ROOT_RULE_HINT);
    } finally {
      info.mockRestore();
    }
  });

  it('UT-RET-030 maxResults: 0 or less returns nothing without a query; not a number throws', async () => {
    const { retriever, search } = retrieverOver([span({ traceId: 'a', spanId: '1' })]);
    expect(await retriever.listRootSpans({ maxResults: 0 })).toEqual([]);
    expect(search.calls).toHaveLength(0);
    await expect(retriever.listRootSpans({ maxResults: NaN })).rejects.toThrow(/maxResults must be a number/);
    await expect(retriever.listRootSpans({ maxResults: '5' as never })).rejects.toThrow(/maxResults must be a number/);
    // Above the ceiling, it is capped; a fraction is rounded down (at least 1).
    expect(await retriever.listRootSpans({ maxResults: 50_000 })).toHaveLength(1);
    expect(await retriever.listRootSpans({ maxResults: 0.5 })).toHaveLength(1);
  });
});

describe('paging (DSL)', () => {
  const many = Array.from({ length: 23 }, (_, i) =>
    span({ traceId: 't', spanId: `s${String(i).padStart(2, '0')}`, parentSpanId: i ? 's00' : '', start: `2026-01-01T00:00:00.${String(100 + (i % 5)).padStart(3, '0')}Z` }),
  );

  it('UT-RET-018 reads with search_after on startTime, traceId, spanId, pageSize rows at a time', async () => {
    const { retriever, search } = retrieverOver(many, 5);
    const session = await retriever.getTraces('t');
    const spans = session.traces[0].spans;
    expect(spans).toHaveLength(23);
    expect(new Set(spans.map((s) => s.spanId)).size).toBe(23);
    const keys = spans.map((s) => `${s.startTime}|${s.spanId}`);
    expect(keys).toEqual([...keys].sort());
    const reads = search.calls.filter((c) => !(c['body'] as Doc)['aggs']);
    // 23 spans in pages of 5, then an empty page.
    expect(reads.map((c) => (c['body'] as Doc)['size'])).toEqual([5, 5, 5, 5, 5, 5]);
    expect((reads[1]['body'] as Doc)['search_after']).toBeDefined();
    expect((reads[0]['body'] as Doc)['sort']).toEqual([
      { startTime: { order: 'asc', unmapped_type: 'date' } },
      { traceId: { order: 'asc' } },
      { spanId: { order: 'asc' } },
    ]);
  });

  it('UT-RET-016 stops at the caller limit, mid-page, and never fetches past it', async () => {
    const { retriever, search } = retrieverOver(many, 5);
    const session = await retriever.getTraces('t', 7);
    expect(session.traces[0].spans).toHaveLength(7);
    expect(session.truncated).toBe(true);
    const reads = search.calls.filter((c) => !(c['body'] as Doc)['aggs']);
    // maxSpans + 1 rows at most (to tell truncation): 5, then 3.
    expect(reads.map((c) => (c['body'] as Doc)['size'])).toEqual([5, 3]);
    const roots = await retrieverOver(
      Array.from({ length: 9 }, (_, i) => span({ traceId: `r${i}`, spanId: `x${i}`, start: `2026-01-01T00:00:0${i}Z` })),
      2,
    ).retriever.listRootSpans({ maxResults: 3 });
    expect(roots.map((r) => r.traceId)).toEqual(['r8', 'r7', 'r6']);
  });

  it('UT-RET-024 getTraces groups a conversation by trace, earliest first, else reads a trace id', async () => {
    const { retriever } = retrieverOver([
      span({ traceId: 'late', spanId: 'l', conversation: 'c1', start: '2026-01-01T00:00:05Z' }),
      span({ traceId: 'early', spanId: 'e1', conversation: 'c1', start: '2026-01-01T00:00:01Z' }),
      span({ traceId: 'early', spanId: 'e2', parentSpanId: 'e1', start: '2026-01-01T00:00:02Z' }),
      span({ traceId: 'other', spanId: 'o', start: '2026-01-01T00:00:03Z' }),
    ]);
    const session = await retriever.getTraces('c1');
    expect(session.traces.map((t) => [t.traceId, t.spans.map((s) => s.spanId)])).toEqual([
      ['early', ['e1', 'e2']],
      ['late', ['l']],
    ]);
    expect((await retriever.getTraces('other')).traces[0].spans[0].spanId).toBe('o');
    expect((await retriever.getTraces('nothing')).traces).toEqual([]);
  });

  it('UT-RET-025 reports truncation by maxTraces, and validates the limits', async () => {
    const { retriever } = retrieverOver([
      span({ traceId: 'a', spanId: '1', conversation: 'c', start: '2026-01-01T00:00:01Z' }),
      span({ traceId: 'b', spanId: '2', conversation: 'c', start: '2026-01-01T00:00:02Z' }),
    ]);
    const one = await retriever.getTraces('c', undefined, { maxTraces: 1 });
    expect(one.traces.map((t) => t.traceId)).toEqual(['a']);
    expect(one.truncated).toBe(true);
    expect((await retriever.getTraces('c')).truncated).toBe(false);
    await expect(retriever.getTraces('c', 0)).rejects.toThrow(/maxSpans must be a positive integer/);
    await expect(retriever.getTraces('c', 1.5)).rejects.toThrow(/maxSpans/);
    await expect(retriever.getTraces('c', undefined, { maxTraces: -1 })).rejects.toThrow(/maxTraces must be a positive integer/);
    // Capped at the ceiling.
    expect((await retriever.getTraces('c', 50_000, { maxTraces: 50_000 })).traces).toHaveLength(2);
  });

  it('UT-RET-017 returns a span read twice across pages once', async () => {
    // A backend that serves the last row of each page again at the top of the next one.
    const docs = many.slice(0, 6);
    const inner = fakeSearch(docs);
    let lastHit: Doc | undefined;
    const search = async (params: Doc) => {
      const response = (await inner(params)) as { body: { hits?: { hits: Doc[] } } };
      const hits = response.body.hits;
      if (hits && lastHit && (params['body'] as Doc)['search_after'] && hits.hits.length > 0) hits.hits.unshift(lastHit);
      if (hits && hits.hits.length > 0) lastHit = hits.hits[hits.hits.length - 1];
      return response;
    };
    const retriever = new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl', pageSize: 2 });
    const spans = (await retriever.getTraces('t')).traces[0].spans;
    expect(spans.map((s) => s.spanId)).toEqual(['s00', 's05', 's01', 's02', 's03', 's04'].sort((a, b) => {
      const at = docs.find((d) => d['spanId'] === a)!['startTime'] as string;
      const bt = docs.find((d) => d['spanId'] === b)!['startTime'] as string;
      return at < bt ? -1 : at > bt ? 1 : a < b ? -1 : 1;
    }));
  });
});

describe('findEvaluatedTraceIds (DSL)', () => {
  const event = (traceId: string, evaluator: string, name: string): Doc => ({
    traceId,
    eventName: 'gen_ai.evaluation.result',
    attributes: { 'opensearch.gen_ai.evaluation.evaluator.name': evaluator, 'gen_ai.evaluation.name': name },
  });

  it('UT-RET-026 counts results of an evaluator or an evaluation name only when asked, pageSize ids at a time', async () => {
    const search = fakeSearch([event('t1', 'judge', 'quality'), event('t2', 'other', 'quality'), event('t3', 'judge', 'tone')]);
    const retriever = new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl', pageSize: 2 });
    const ids = ['t1', 't2', 't3', 't4', 't1', ''];
    expect([...(await retriever.findEvaluatedTraceIds(ids))].sort()).toEqual(['t1', 't2', 't3']);
    expect([...(await retriever.findEvaluatedTraceIds(ids, { evaluator: 'judge' }))].sort()).toEqual(['t1', 't3']);
    expect([...(await retriever.findEvaluatedTraceIds(ids, { evaluationName: 'quality' }))].sort()).toEqual(['t1', 't2']);
    expect([...(await retriever.findEvaluatedTraceIds(ids, { evaluator: 'judge', evaluationName: 'tone' }))]).toEqual(['t3']);
    // Four distinct ids, two per request.
    expect(search.calls.slice(0, 2).map((c) => ((c['body'] as Doc)['aggs'] as { by_trace: { terms: { size: number } } }).by_trace.terms.size)).toEqual([2, 2]);
    await expect(retriever.findEvaluatedTraceIds('t1' as never)).rejects.toThrow(/traceIds must be an array/);
  });
});

describe('DSL responses of other shapes', () => {
  it('UT-RET-058 reads responses without a body wrapper, hits without _source, and no aggregations', async () => {
    const docs = [span({ traceId: 'a', spanId: '1' })];
    const inner = fakeSearch(docs);
    // An older client: the response is the body, hits are documents without _source.
    const search = async (params: Doc) => {
      const { body } = (await inner(params)) as { body: Doc };
      const hits = body['hits'] as { hits: Doc[] } | undefined;
      if (hits) return { hits: { hits: hits.hits.map((h) => ({ ...(h['_source'] as Doc), sort: h['sort'] })) } };
      return {};
    };
    const retriever = new OpenSearchTraceRetriever({ client: { search }, queryLanguage: 'dsl' });
    const [root] = await retriever.listRootSpans();
    expect(root.spanId).toBe('1');
    expect((await retriever.getTraces('a')).traces[0].spans[0].spanId).toBe('1');
    expect((await retriever.findEvaluatedTraceIds(['a'])).size).toBe(0);
    const empty = new OpenSearchTraceRetriever({ client: { search: async () => ({ body: {} }) }, queryLanguage: 'dsl' });
    expect((await empty.getTraces('a')).traces).toEqual([]);
  });

  it('UT-RET-059 skips hits without a trace id, and keys documents with snake_case ids', async () => {
    const docs = [
      span({ traceId: 'a', spanId: '1' }),
      { ...span({ traceId: '', spanId: '2' }), traceId: undefined },
      { trace_id: 'z', span_id: '9', startTime: '2026-01-01T00:00:00Z', parentSpanId: 'p', traceId: 'z', attributes: {} },
    ];
    const { retriever } = retrieverOver(docs);
    expect((await retriever.listRootSpans()).map((r) => r.traceId)).toEqual(['a']);
    expect((await retriever.getTraces('z')).traces[0].spans).toHaveLength(1);
  });
});

describe('filter names and defaults (parity with the Python SDK)', () => {
  it('UT-RET-020 drops duplicate and blank names; a list empty then is no filter', async () => {
    const { retriever, search } = retrieverOver([
      span({ traceId: 'a', spanId: '1', agent: 'A', start: '2026-01-01T00:00:01Z' }),
      span({ traceId: 'b', spanId: '2', agent: 'B', start: '2026-01-01T00:00:02Z' }),
    ]);
    const roots = await retriever.listRootSpans({ agentName: ['A', ' ', 'A', ''], services: ['svc', 'svc', '  '] });
    expect(roots.map((r) => r.traceId)).toEqual(['a']);
    const filter = ((search.calls[0]['body'] as Doc)['query'] as { bool: { filter: Doc[] } }).bool.filter;
    expect(filter).toContainEqual({ terms: { serviceName: ['svc'] } });
    expect(filter).toContainEqual({ terms: { 'attributes.gen_ai.agent.name': ['A'] } });
    // Only blanks: no filter at all.
    expect((await retriever.listRootSpans({ agentName: ['', ' '], services: [''] })).map((r) => r.traceId)).toEqual(['b', 'a']);
    expect((await retriever.listRootSpans({ agentName: '  ' })).length).toBe(2);
  });

  it('UT-RET-025 getTraces reads up to 10000 spans by default, and 1000 traces', async () => {
    const { retriever, search } = retrieverOver([span({ traceId: 'a', spanId: '1', conversation: 'c' })], 10_000);
    await retriever.getTraces('c');
    const [lookup, read] = search.calls.map((c) => c['body'] as Doc);
    expect((lookup['aggs'] as { by_trace: { terms: { size: number } } }).by_trace.terms.size).toBe(1000);
    // 10000 spans, plus one to tell truncation, capped by pageSize.
    expect(read['size']).toBe(10_000);
  });
});
