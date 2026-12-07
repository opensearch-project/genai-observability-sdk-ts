// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * register() -> observe() / enrich() -> OTLP/HTTP -> Collector -> Data Prepper -> OpenSearch,
 * then read back with OpenSearchTraceRetriever over DSL and PPL: roots, traces of a
 * conversation, server-side filters, the test-run skip and evaluated traces.
 */

import { SpanKind } from '@opentelemetry/api';
import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Benchmark,
  enrich,
  evaluate,
  markAgentRoot,
  observe,
  Op,
  OpenSearchTraceRetriever,
  register,
  score,
  withObserve,
  type SpanRecord,
} from '../src/index.js';
import { attrs, OPENSEARCH_URL, OTLP_HTTP_URL, spansOf, unique, waitFor } from './helpers.js';

const SERVICE = unique('it-retrieval');
const AGENT = 'travel_planner';
const CONVERSATION = unique('conv');

let provider: BasicTracerProvider;
const dsl = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, queryLanguage: 'dsl' });
// PPL is the default.
const ppl = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL });

const lookup = observe({ name: 'lookup_weather', op: Op.EXECUTE_TOOL }, (city: string) => `sunny in ${city}`);
const chat = observe({ name: 'mock-model', op: Op.CHAT }, async (prompt: string) => {
  enrich({ model: 'mock-model', provider: 'mock', inputTokens: 12, outputTokens: 7 });
  return `reply to ${prompt}`;
});
const agent = observe({ name: AGENT, op: Op.INVOKE_AGENT }, async (question: string) => {
  enrich({
    sessionId: CONVERSATION,
    'gen_ai.agent.version': 'v7',
    inputMessages: [{ role: 'user', parts: [{ type: 'text', content: question }] }],
  });
  lookup('paris');
  const answer = await chat(question);
  enrich({ outputMessages: [{ role: 'assistant', parts: [{ type: 'text', content: answer }] }] });
  return answer;
});

/** An agent behind an HTTP handler: the server span is the trace root, the agent span is marked. */
async function handleRequest(question: string): Promise<string> {
  return withObserve('POST /chat', { kind: SpanKind.SERVER }, async () =>
    observe({ name: 'support_bot', op: Op.INVOKE_AGENT }, async (q: string) => {
      markAgentRoot();
      return `support: ${q}`;
    })(question),
  );
}

/** A traced LLM judge: its own parentless chat span, which Data Prepper marks as a root. */
const judge = observe({ name: 'judge-model', op: Op.CHAT }, async (output: string) => (output.length > 0 ? 1 : 0));

let first: string;
let second: string;
let offlineRunId: string;
let benchRunId: string;
const strip = (spans: SpanRecord[]) => spans.map(({ raw: _raw, ...rest }) => rest);

beforeAll(async () => {
  provider = (await register({
    endpoint: OTLP_HTTP_URL,
    serviceName: SERVICE,
    agentName: AGENT,
    autoInstrument: false,
  })) as unknown as BasicTracerProvider;

  await agent('weekend in paris?');
  await agent('and in rome?');
  await handleRequest('reset my password');
  await judge('some answer');
  // An offline run of the same agent, in the same service.
  const result = await evaluate({
    name: 'it-suite',
    task: (q) => agent(String(q)),
    data: [{ input: 'offline question', caseId: 'offline-1' }],
    scores: [() => 1],
  });
  offlineRunId = result.summary.runId;
  const bench = new Benchmark('it-bench');
  benchRunId = bench.runId;
  await bench.case({ caseId: 'bench-1' }, () => agent('bench question'));
  bench.log({ caseId: 'bench-1', scores: { quality: 1 } });
  bench.close();
  await provider.forceFlush();

  // 2 online agent traces, 1 HTTP trace, 1 judge, 1 evaluate() case, 1 Benchmark.case().
  await waitFor(
    async () => (await spansOf(SERVICE)).filter((s) => attrs(s)['derived.gen_ai.is_root'] === true || s['parentSpanId'] === ''),
    (roots) => roots.length >= 7,
    { what: 'the spans of every trace' },
  );
  const roots = await dsl.listRootSpans({ services: [SERVICE], agentName: AGENT });
  [second, first] = roots.map((r) => r.traceId);
}, 120_000);

afterAll(async () => {
  await provider?.shutdown();
});

describe.each([
  ['dsl', dsl],
  ['ppl', ppl],
])('OpenSearchTraceRetriever (%s)', (_language, retriever) => {
  it('IT-RET-002 lists the agent roots of the service, newest first, with messages, agent and tokens', async () => {
    const roots = await retriever.listRootSpans({ services: [SERVICE] });
    // The judge's chat span is not an agent root, though Data Prepper marks it; offline runs are skipped.
    expect(roots.map((r) => r.name).sort()).toEqual(
      [`invoke_agent ${AGENT}`, `invoke_agent ${AGENT}`, 'invoke_agent support_bot'].sort(),
    );
    const online = roots.filter((r) => r.agentName === AGENT);
    expect(online.map((r) => r.traceId)).toEqual([second, first]);
    expect(online[0].inputMessages).toEqual([{ role: 'user', content: 'and in rome?' }]);
    expect(online[0].outputMessages).toEqual([{ role: 'assistant', content: 'reply to and in rome?' }]);
    expect(online[0].agentVersion).toBe('v7');
    expect(online[0].parentSpanId).toBe('');
    expect(online[0].startTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  });

  it('IT-RET-003 returns the marked agent span behind an HTTP root, not the server span', async () => {
    const [root] = await retriever.listRootSpans({ services: [SERVICE], agentName: 'support_bot' });
    expect(root.name).toBe('invoke_agent support_bot');
    expect(root.parentSpanId).not.toBe('');
    expect(root.raw['attributes']).toMatchObject({ 'derived.gen_ai.is_root': true });
  });

  it('IT-RET-005 filters by agent name, one or several, on the server', async () => {
    expect((await retriever.listRootSpans({ services: [SERVICE], agentName: AGENT })).length).toBe(2);
    expect((await retriever.listRootSpans({ services: [SERVICE], agentName: [AGENT, 'support_bot'] })).length).toBe(3);
    expect(await retriever.listRootSpans({ services: [SERVICE], agentName: 'nobody' })).toEqual([]);
    // Duplicates and blank names are dropped, as in the Python SDK.
    expect((await retriever.listRootSpans({ services: [SERVICE, SERVICE, ' '], agentName: [AGENT, '', AGENT] })).length).toBe(2);
  });

  it('IT-RET-006 skips offline runs by default and lists them with excludeTestRuns: false', async () => {
    const all = await retriever.listRootSpans({ services: [SERVICE], agentName: AGENT, excludeTestRuns: false });
    expect(all).toHaveLength(4);
    const runIds = all.map((r) => (r.raw['attributes'] as Record<string, unknown>)['test.suite.run.id']).filter(Boolean);
    expect(runIds.sort()).toEqual([offlineRunId, benchRunId].sort());
  });

  it('IT-RET-007 applies maxResults after the filters', async () => {
    const [newest] = await retriever.listRootSpans({ services: [SERVICE], agentName: AGENT, maxResults: 1 });
    expect(newest.traceId).toBe(second);
  });

  it('IT-RET-008 filters by start time', async () => {
    expect(await retriever.listRootSpans({ services: [SERVICE], since: new Date(Date.now() + 3600_000) })).toEqual([]);
    expect((await retriever.listRootSpans({ services: [SERVICE], since: new Date(Date.now() - 3600_000) })).length).toBe(3);
  });

  it('IT-RET-009 gets every span of the conversation, grouped by trace in order', async () => {
    const session = await retriever.getTraces(CONVERSATION);
    expect(session.sessionId).toBe(CONVERSATION);
    // The two online traces and the two offline ones carry the conversation id.
    expect(session.traces).toHaveLength(4);
    expect(session.traces[0].traceId).toBe(first);
    const names = session.traces[0].spans.map((s) => s.name).sort();
    expect(names).toEqual([`invoke_agent ${AGENT}`, 'chat mock-model', 'execute_tool lookup_weather'].sort());
    const model = session.traces[0].spans.find((s) => s.name === 'chat mock-model')!;
    expect(model).toMatchObject({ model: 'mock-model', inputTokens: 12, outputTokens: 7, operationName: 'chat' });
    const tool = session.traces[0].spans.find((s) => s.operationName === 'execute_tool')!;
    expect(tool.toolName).toBe('lookup_weather');
    expect(session.truncated).toBe(false);
  });

  it('IT-RET-010 reports truncation by maxSpans and maxTraces', async () => {
    expect((await retriever.getTraces(CONVERSATION, 2)).truncated).toBe(true);
    const one = await retriever.getTraces(CONVERSATION, undefined, { maxTraces: 1 });
    expect(one.traces.map((t) => t.traceId)).toEqual([first]);
    expect(one.truncated).toBe(true);
  });

  it('IT-RET-031 gets one trace by its id', async () => {
    const session = await retriever.getTraces(second);
    expect(session.traces.map((t) => t.traceId)).toEqual([second]);
    expect(session.traces[0].spans).toHaveLength(3);
  });

  it('IT-RET-032 returns nothing for an unknown id', async () => {
    expect((await retriever.getTraces('0123456789abcdef0123456789abcdef')).traces).toEqual([]);
  });

  it('IT-RET-033 a service filter that matches nothing returns no roots', async () => {
    expect(await retriever.listRootSpans({ services: [`${SERVICE}-other`] })).toEqual([]);
  });
});

describe('DSL and PPL agree', () => {
  it('IT-RET-001 on roots and on traces', async () => {
    const options = { services: [SERVICE], excludeTestRuns: false };
    // Read both until the index has settled (a late span can land between two reads under load).
    const [fromDsl, fromPpl] = await waitFor(
      async () => [strip(await dsl.listRootSpans(options)), strip(await ppl.listRootSpans(options))],
      ([a, b]) => JSON.stringify(a) === JSON.stringify(b),
      { timeoutMs: 20_000, what: 'DSL and PPL to return the same roots' },
    );
    expect(fromPpl).toEqual(fromDsl);
    const [a, b] = await Promise.all([dsl.getTraces(CONVERSATION), ppl.getTraces(CONVERSATION)]);
    expect(b.traces.map((t) => strip(t.spans))).toEqual(a.traces.map((t) => strip(t.spans)));
    expect(b.truncated).toBe(a.truncated);
  });
});

describe('findEvaluatedTraceIds', () => {
  beforeAll(async () => {
    const [root] = await dsl.listRootSpans({ services: [SERVICE], agentName: AGENT, maxResults: 1 });
    score({
      name: 'helpfulness',
      value: 0.8,
      traceId: root.traceId,
      spanId: root.spanId,
      evaluator: 'it_online_judge',
      agentName: root.agentName,
    });
    await provider.forceFlush();
    await waitFor(() => dsl.findEvaluatedTraceIds([second], { evaluator: 'it_online_judge' }).then((s) => [...s]), undefined, {
      what: 'the online score',
    });
  }, 90_000);

  it.each([
    ['dsl', dsl],
    ['ppl', ppl],
  ])('IT-RET-011 finds the traces a job already scored (%s)', async (_language, retriever) => {
    const ids = [first, second, '0123456789abcdef0123456789abcdef'];
    expect([...(await retriever.findEvaluatedTraceIds(ids, { evaluator: 'it_online_judge' }))]).toEqual([second]);
    expect([...(await retriever.findEvaluatedTraceIds(ids, { evaluationName: 'helpfulness' }))]).toEqual([second]);
    expect((await retriever.findEvaluatedTraceIds(ids, { evaluator: 'another_judge' })).size).toBe(0);
    expect((await retriever.findEvaluatedTraceIds(ids, { evaluator: 'it_online_judge', evaluationName: 'other' })).size).toBe(0);
  });

  it.each([
    ['dsl', dsl],
    ['ppl', ppl],
  ])('IT-RET-041 findEvaluatedTraceIds counts only results in the time range (%s)', async (_language, retriever) => {
    const hourAgo = new Date(Date.now() - 3600_000);
    expect([...(await retriever.findEvaluatedTraceIds([second], { evaluator: 'it_online_judge', fromTime: hourAgo }))]).toEqual([second]);
    expect((await retriever.findEvaluatedTraceIds([second], { fromTime: new Date(Date.now() + 60_000) })).size).toBe(0);
    expect((await retriever.findEvaluatedTraceIds([second], { toTime: hourAgo })).size).toBe(0);
  });

  it.each([
    ['dsl', 'otel-v1-no-such-index*'],
    ['ppl', 'otel-v1-no-such-index'],
  ])('IT-RET-012 a missing evaluation index means nothing was evaluated (%s)', async (language, evaluationIndex) => {
    const retriever = new OpenSearchTraceRetriever({
      host: OPENSEARCH_URL,
      evaluationIndex,
      queryLanguage: language as 'dsl' | 'ppl',
    });
    expect((await retriever.findEvaluatedTraceIds([second])).size).toBe(0);
  });
});

describe('an index without GenAI spans', () => {
  it.each(['dsl', 'ppl'] as const)('IT-RET-025 has no roots and no traces, read on the evaluation index (%s)', async (queryLanguage) => {
    // The evaluation index maps none of the span fields the root rule names.
    const retriever = new OpenSearchTraceRetriever({ host: OPENSEARCH_URL, index: 'otel-v1-genai-evaluation*', queryLanguage });
    expect(await retriever.listRootSpans()).toEqual([]);
    expect((await retriever.getTraces('missing')).traces).toEqual([]);
  });
});

describe('explicit reads', () => {
  it.each([
    ['dsl', dsl],
    ['ppl', ppl],
  ])('IT-RET-038 getSession, getTrace, listSpans, listTraces and listSessions read the agent runs (%s)', async (_language, retriever) => {
    const session = await retriever.getSession(CONVERSATION);
    expect(session?.traces.map((t) => t.traceId)).toEqual((await dsl.getTraces(CONVERSATION)).traces.map((t) => t.traceId));
    expect(session?.traces[0].traceId).toBe(first);
    expect(await retriever.getSession(unique('no-such-session'))).toBeUndefined();
    const trace = await retriever.getTrace(second);
    expect(trace?.spans.map((s) => s.name).sort()).toEqual([`invoke_agent ${AGENT}`, 'chat mock-model', 'execute_tool lookup_weather'].sort());
    expect(await retriever.getTrace('0123456789abcdef0123456789abcdef')).toBeUndefined();
    const chats = await retriever.listSpans({ services: [SERVICE], operationName: 'chat', traceIds: second });
    expect(chats.map((s) => s.model)).toEqual(['mock-model']);
    // A session is a trace filter: listTraces returns the session's online traces, whole.
    const traces = await retriever.listTraces({ sessionId: CONVERSATION });
    expect(traces.map((t) => t.traceId)).toEqual([second, first]);
    expect(traces.every((t) => t.spans.length === 3)).toBe(true);
    // A trace matches when one span matches every filter: the chat span has no session id.
    expect(await retriever.listTraces({ sessionId: CONVERSATION, operationName: 'chat' })).toEqual([]);
    expect((await retriever.listTraces({ sessionId: CONVERSATION, excludeTestRuns: false })).length).toBe(4);
    const sessions = await retriever.listSessions({ services: [SERVICE] });
    expect(sessions.map((x) => x.sessionId)).toEqual([CONVERSATION]);
    expect(sessions[0].traces.map((t) => t.traceId)).toEqual([first, second]);
    // The default window (15 minutes) holds every span of this run.
    expect((await retriever.listSpans({ services: [SERVICE], agentName: AGENT })).length).toBeGreaterThan(0);
    // Nothing starts after now.
    expect(await retriever.listSpans({ services: [SERVICE], fromTime: new Date(Date.now() + 60_000) })).toEqual([]);
  });

  it('IT-RET-040 DSL and PPL agree on getSession, listSpans, listTraces and listSessions', async () => {
    const [a, b] = [await dsl.getSession(CONVERSATION), await ppl.getSession(CONVERSATION)];
    expect(b!.traces.map((t) => strip(t.spans))).toEqual(a!.traces.map((t) => strip(t.spans)));
    const opts = { services: [SERVICE], maxResults: 50 };
    expect(strip(await ppl.listSpans(opts))).toEqual(strip(await dsl.listSpans(opts)));
    const traces = async (r: OpenSearchTraceRetriever) =>
      (await r.listTraces({ services: [SERVICE], excludeTestRuns: false })).map((t) => [t.traceId, strip(t.spans)]);
    expect(await traces(ppl)).toEqual(await traces(dsl));
    const sessions = async (r: OpenSearchTraceRetriever) =>
      (await r.listSessions({ services: [SERVICE], excludeTestRuns: false })).map((x) => [x.sessionId, x.traces.map((t) => t.traceId)]);
    expect(await sessions(ppl)).toEqual(await sessions(dsl));
  });
});
