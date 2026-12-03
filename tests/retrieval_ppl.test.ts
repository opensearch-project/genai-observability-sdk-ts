// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MISSING_PPL_MESSAGE,
  OpenSearchTraceRetriever,
  pplQuote,
  pplRowToDoc,
  pplTimeToIso,
  resetRootHint,
  ROOT_RULE_HINT,
} from '../src/retrieval.js';

type Schema = Array<{ name: string; type?: string }>;
const SPAN_SCHEMA: Schema = [
  { name: 'traceId', type: 'string' },
  { name: 'spanId', type: 'string' },
  { name: 'parentSpanId', type: 'string' },
  { name: 'name', type: 'string' },
  { name: 'startTime', type: 'timestamp' },
  { name: 'serviceName', type: 'string' },
  { name: 'events', type: 'array' },
  { name: 'resource', type: 'struct' },
  { name: 'attributes', type: 'struct' },
];

/** A span as PPL returns it: nested structs, UTC timestamps without a zone, nulls for missing fields. */
function spanRow(o: { traceId: string; spanId: string; parentSpanId?: string; op?: string; agent?: string; start?: string }): unknown[] {
  return [
    o.traceId,
    o.spanId,
    o.parentSpanId ?? '',
    `invoke_agent ${o.agent ?? 'A'}`,
    o.start ?? '2026-01-01 00:00:00.123',
    'svc',
    null,
    { attributes: { service: { name: 'svc' } }, droppedAttributesCount: 0 },
    {
      gen_ai: {
        operation: { name: o.op ?? 'invoke_agent' },
        agent: { name: o.agent ?? 'A' },
        input: { messages: JSON.stringify([{ role: 'user', content: 'hi' }]) },
      },
      derived: { gen_ai: { is_root: true } },
    },
  ];
}
const result = (schema: Schema, datarows: unknown[][]) => ({ body: { schema, datarows } });
const traceIdsResult = (ids: string[]) =>
  result([{ name: 'latest', type: 'timestamp' }, { name: 'traceId', type: 'string' }], ids.map((id) => ['2026-01-01 00:00:00', id]));

const fieldNotFound = (field: string) =>
  Object.assign(new Error('Response Error'), {
    meta: { statusCode: 400, body: { error: { reason: `Field [${field}] not found.`, code: 'FIELD_NOT_FOUND' } } },
  });
const noSuchIndex = () =>
  Object.assign(new Error('Response Error'), {
    meta: { statusCode: 404, body: { error: { reason: 'no such index [x]', type: 'IndexNotFoundException' } } },
  });

/**
 * A retriever on a stub PPL endpoint. `mapping` lists the mapped fields (the one-row field
 * checks fail for others); `answer` answers the other queries.
 */
/** A keyset condition on the page key or the trace id: a query for a next page. */
const NEXT_PAGE = / \| where \(?(sdk_page_key|traceId) [<>] /;

function pplStub(answer: (query: string) => unknown, mapping?: string[] | 'missing-index') {
  const queries: string[] = [];
  const request = vi.fn(async (params: { method: string; path: string; body: { query: string } }) => {
    expect(params.method).toBe('POST');
    expect(params.path).toBe('/_plugins/_ppl');
    const { query } = params.body;
    queries.push(query);
    // A next page (keyset paging): the stub has served every row on the first page.
    if (NEXT_PAGE.test(query)) return result([], []);
    const check = /^source=\S+ \| fields `([^`]+)` \| head 1$/.exec(query);
    if (check) {
      if (mapping === 'missing-index') throw noSuchIndex();
      if (mapping && !mapping.includes(check[1])) throw fieldNotFound(check[1]);
      return result([], []);
    }
    const answered = (await answer(query)) as { body?: { schema?: Schema; datarows?: unknown[][] } } | undefined;
    // A span count (the whole-trace reads ask for one) of a stub that gives none: 1 span per trace.
    const body = answered?.body;
    if (/\| stats count\(\) as spans by traceId( \||$)/.test(query) && body?.schema && !body.schema.some((c) => c.name === 'spans')) {
      return result([{ name: 'spans' }, ...body.schema], (body.datarows ?? []).map((row) => [1, ...row]));
    }
    return answered;
  });
  const retriever = new OpenSearchTraceRetriever({ client: { transport: { request } }, queryLanguage: 'ppl' });
  return {
    retriever,
    queries,
    request,
    data: () => queries.filter((q) => !/\| fields `[^`]+` \| head 1$/.test(q) && !NEXT_PAGE.test(q)),
  };
}

/** The fields the list read tests map. */
const MAPPED = [
  'startTime',
  'endTime',
  'spanId',
  'parentSpanId',
  'name',
  'status.code',
  'durationInNanos',
  'serviceName',
  'attributes.gen_ai.agent.name',
  'attributes.gen_ai.agent.version',
  'attributes.gen_ai.request.model',
  'resource.attributes.deployment.environment.name',
  'attributes.user.id',
  'attributes.retries',
  'attributes.gen_ai.operation.name',
  'attributes.gen_ai.conversation.id',
  'attributes.test.suite.run.id',
];

describe('PPL helpers', () => {
  it('UT-RET-039 quotes strings', () => {
    expect(pplQuote("it's")).toBe("'it\\'s'");
    expect(pplQuote('a\\b')).toBe("'a\\\\b'");
  });

  it('UT-RET-029 turns PPL timestamps into the ISO form of _source', () => {
    expect(pplTimeToIso('2026-10-30 23:27:07.092156928')).toBe('2026-10-30T23:27:07.092156928Z');
    // PPL trims trailing zeros; Data Prepper writes 3, 6 or 9 digits.
    expect(pplTimeToIso('2026-10-30 23:27:07.87')).toBe('2026-10-30T23:27:07.870Z');
    expect(pplTimeToIso('2026-10-30 23:27:07.8723')).toBe('2026-10-30T23:27:07.872300Z');
    expect(pplTimeToIso('2026-10-30 23:27:07')).toBe('2026-10-30T23:27:07Z');
    expect(pplTimeToIso('2026-10-30T23:27:07Z')).toBe('2026-10-30T23:27:07Z');
    expect(pplTimeToIso(12)).toBe(12);
  });

  it('UT-RET-029 maps a PPL row back to the span document shape', () => {
    const doc = pplRowToDoc(
      [
        ...SPAN_SCHEMA,
        { name: 'status.code', type: 'int' },
        { name: 'attributes.gen_ai.usage.input_tokens', type: 'int' },
        { name: 'attributes.gen_ai.request', type: 'struct' },
        { name: 'attributes', type: 'string' },
        { name: 'instrumentationScope.attributes', type: 'struct' },
      ],
      [
        ...spanRow({ traceId: 't', spanId: 's' }).slice(0, 6),
        [{ name: 'e', attributes: { gen_ai: { output: { messages: '[]' } } } }, 'not an event', { name: 'no-attrs' }],
        ...spanRow({ traceId: 't', spanId: 's' }).slice(7),
        2,
        12,
        { model: 'm' },
        'ignored: attributes is not a map here',
        { a: { b: 1, c: null } },
      ],
    );
    expect(doc).toEqual({
      traceId: 't',
      spanId: 's',
      parentSpanId: '',
      name: 'invoke_agent A',
      startTime: '2026-01-01T00:00:00.123Z',
      serviceName: 'svc',
      events: [{ name: 'e', attributes: { 'gen_ai.output.messages': '[]' } }, 'not an event', { name: 'no-attrs' }],
      resource: { attributes: { 'service.name': 'svc' }, droppedAttributesCount: 0 },
      attributes: {
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.agent.name': 'A',
        'gen_ai.input.messages': JSON.stringify([{ role: 'user', content: 'hi' }]),
        'derived.gen_ai.is_root': true,
        'gen_ai.usage.input_tokens': 12,
        'gen_ai.request.model': 'm',
      },
      status: { code: 2 },
      instrumentationScope: { attributes: { 'a.b': 1 } },
    });
    // Null columns are fields the document does not have.
    expect(pplRowToDoc([{ name: 'x' }, { name: 'y' }], [null, undefined])).toEqual({});
    // A column below a non-object value replaces it.
    expect(pplRowToDoc([{ name: 'a' }, { name: 'a.b' }], [1, 2])).toEqual({ a: { b: 2 } });
  });
});

describe('getTraces (PPL)', () => {
  it('UT-RET-024 looks up the conversation, then reads every span of its traces, like DSL', async () => {
    const { retriever, data } = pplStub((q) =>
      q.includes('stats min(startTime)')
        ? result([{ name: 'first_start' }, { name: 'traceId' }], [['2026', 't1'], ['2026', 't2']])
        : result(SPAN_SCHEMA, [
            spanRow({ traceId: 't1', spanId: 'r1' }),
            spanRow({ traceId: 't1', spanId: 'c1', parentSpanId: 'r1', op: 'chat' }),
            spanRow({ traceId: 't2', spanId: 'r2' }),
          ]),
    );
    const session = await retriever.getTraces("conv'1");
    expect(session.traces.map((t) => [t.traceId, t.spans.map((s) => s.spanId)])).toEqual([
      ['t1', ['r1', 'c1']],
      ['t2', ['r2']],
    ]);
    expect(session.traces[0].spans[0].inputMessages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(session.traces[0].spans[0].startTime).toBe('2026-01-01T00:00:00.123Z');
    expect(session.truncated).toBe(false);
    const [lookup, fetch] = data();
    expect(lookup).toBe(
      "source=otel-v1-apm-span-* | where `attributes.gen_ai.conversation.id` = 'conv\\'1' or " +
        "`attributes.conversation_id` = 'conv\\'1' or `attributes.gen_ai.conversation_id` = 'conv\\'1'" +
        ' | stats min(startTime) as first_start by traceId | eval sdk_page_key = cast(first_start as string)' +
        ' | sort sdk_page_key, traceId | head 1000',
    );
    expect(fetch).toBe("source=otel-v1-apm-span-* | where `traceId` in ('t1', 't2') | eval sdk_page_key = cast(startTime as string) | sort sdk_page_key, traceId, spanId | head 1000");
  });

  it('UT-RET-025 reports truncation by maxTraces or maxSpans', async () => {
    const byTraces = pplStub((q) =>
      q.includes('stats')
        ? result([{ name: 'traceId' }], [['t1'], ['t2'], ['t3']])
        : result(SPAN_SCHEMA, [spanRow({ traceId: 't1', spanId: 'a' })]),
    );
    const s1 = await byTraces.retriever.getTraces('c', 10, { maxTraces: 2 });
    expect(s1.truncated).toBe(true);
    expect(byTraces.data()[1]).toContain("in ('t1', 't2')");

    const bySpans = pplStub((q) =>
      q.includes('stats')
        ? result([{ name: 'traceId' }], [['t1']])
        : result(SPAN_SCHEMA, [spanRow({ traceId: 't1', spanId: 'a' }), spanRow({ traceId: 't1', spanId: 'b' })]),
    );
    const s2 = await bySpans.retriever.getTraces('c', 1);
    expect(s2.traces[0].spans.map((s) => s.spanId)).toEqual(['a']);
    expect(s2.truncated).toBe(true);
  });

  it('UT-RET-028 falls back to a trace id, and skips conversation fields the index does not map', async () => {
    const { retriever, data } = pplStub(
      (q) => (q.includes('stats') ? result([{ name: 'traceId' }], []) : result(SPAN_SCHEMA, [spanRow({ traceId: 't9', spanId: 'x' })])),
      ['startTime', 'attributes.gen_ai.conversation.id'],
    );
    const session = await retriever.getTraces('t9');
    expect(session.traces[0].traceId).toBe('t9');
    expect(data()[0]).toContain("where `attributes.gen_ai.conversation.id` = 't9' | stats");
    expect(data()[1]).toBe("source=otel-v1-apm-span-* | where `traceId` = 't9' | eval sdk_page_key = cast(startTime as string) | sort sdk_page_key, traceId, spanId | head 1000");
  });

  it('UT-RET-038 finds a conversation by the attribute older SDK versions wrote', async () => {
    const { retriever, data } = pplStub(
      (q) =>
        q.includes('stats')
          ? result([{ name: 'first_start' }, { name: 'traceId' }], [['2026', 't9']])
          : result(SPAN_SCHEMA, [spanRow({ traceId: 't9', spanId: 'x' })]),
      ['startTime', 'attributes.conversation_id'],
    );
    const session = await retriever.getTraces('old-conv');
    expect(session.traces.map((t) => t.traceId)).toEqual(['t9']);
    expect(data()[0]).toBe(
      "source=otel-v1-apm-span-* | where `attributes.conversation_id` = 'old-conv'" +
        ' | stats min(startTime) as first_start by traceId | eval sdk_page_key = cast(first_start as string)' +
        ' | sort sdk_page_key, traceId | head 1000',
    );
  });

  it('UT-RET-028 reads by trace id only when no conversation field is mapped', async () => {
    const { retriever, data } = pplStub(() => result(SPAN_SCHEMA, []), ['startTime']);
    const session = await retriever.getTraces('t1');
    expect(session).toEqual({ sessionId: 't1', traces: [], truncated: false });
    expect(data()).toEqual(["source=otel-v1-apm-span-* | where `traceId` = 't1' | eval sdk_page_key = cast(startTime as string) | sort sdk_page_key, traceId, spanId | head 1000"]);
  });

  it('UT-RET-041 finds nothing, without a data query, in a missing index or one that is not a span index', async () => {
    for (const mapping of ['missing-index', ['traceId']] as const) {
      const { retriever, data } = pplStub(() => result(SPAN_SCHEMA, []), mapping as never);
      expect(await retriever.getTraces('t1')).toEqual({ sessionId: 't1', traces: [], truncated: false });
      expect(data()).toEqual([]);
    }
  });

  it('UT-RET-062 handles a response without rows or schema', async () => {
    const { retriever } = pplStub(() => ({ body: {} }));
    expect((await retriever.getTraces('x')).traces).toEqual([]);
  });
});

describe('listRootSpans (PPL)', () => {
  // listRootSpans() defaults to the last 15 minutes: the clock is fixed so the bound is known.
  beforeEach(() => {
    resetRootHint();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:15:00Z'));
  });
  afterEach(() => vi.useRealTimers());
  const DEFAULT_WINDOW = " and startTime >= '2026-01-01 00:00:00.000'";
  const AGENT_OPS = "`attributes.gen_ai.operation.name` in ('invoke_agent', 'invoke_workflow', 'create_agent')";
  const ROOT =
    `((parentSpanId = '' and ${AGENT_OPS}) or (\`attributes.derived.gen_ai.is_root\` = true and ` +
    `(isnull(\`attributes.gen_ai.operation.name\`) or ${AGENT_OPS})))`;

  it('UT-RET-020 filters on the server and picks one root per trace, newest trace first', async () => {
    const { retriever, data } = pplStub((q) =>
      q.includes('stats max')
        ? traceIdsResult(['t2', 't1', 'gone'])
        : result(SPAN_SCHEMA, [
            spanRow({ traceId: 't1', spanId: 'marked-early', parentSpanId: 'http', start: '2026-01-01 00:00:00' }),
            spanRow({ traceId: 't1', spanId: 'parentless', start: '2026-01-01 00:00:01' }),
            spanRow({ traceId: 't1', spanId: 'later', start: '2026-01-01 00:00:02' }),
            spanRow({ traceId: 't2', spanId: 'm1', parentSpanId: 'h', start: '2026-01-01 00:00:00' }),
            spanRow({ traceId: 't2', spanId: 'm2', parentSpanId: 'h', start: '2026-01-01 00:00:05' }),
          ]),
    );
    const since = new Date('2026-01-01T00:00:00.000Z');
    const roots = await retriever.listRootSpans({
      services: ['svc'],
      agentName: ['A', "B's"],
      since,
      maxResults: 3,
    });
    // The parentless agent root wins, else the earliest marked span.
    expect(roots.map((r) => [r.traceId, r.spanId])).toEqual([
      ['t2', 'm1'],
      ['t1', 'parentless'],
    ]);
    const where =
      `${ROOT} and \`serviceName\` in ('svc') and \`attributes.gen_ai.agent.name\` in ('A', 'B\\'s') and ` +
      'isnull(`attributes.test.suite.run.id`)';
    const [traces, rootsQuery] = data();
    expect(traces).toBe(
      `source=otel-v1-apm-span-* | where ${where} and startTime >= '2026-01-01 00:00:00.000'` +
        ' | stats max(startTime) as latest by traceId | eval sdk_page_key = cast(latest as string)' +
        ' | sort - sdk_page_key, - traceId | head 3',
    );
    expect(rootsQuery).toBe(
      `source=otel-v1-apm-span-* | where ${where} and \`traceId\` in ('t2', 't1', 'gone') | eval sdk_page_key = cast(startTime as string) | sort sdk_page_key, traceId, spanId | head 1000`,
    );
  });

  it('UT-RET-097 with toTime, roots are ordered by their newest span in the range, as DSL: a span after the range does not move a trace', async () => {
    const { retriever } = pplStub((q) => {
      if (q.includes('stats max')) return traceIdsResult(['t1', 't2']);
      // In the range: t1's newest span is newer than t2's.
      if (q.includes("startTime < '2026-01-01 00:10:00.000'")) {
        return result(SPAN_SCHEMA, [
          spanRow({ traceId: 't2', spanId: 'r2', start: '2026-01-01 00:01:00' }),
          spanRow({ traceId: 't1', spanId: 'r1', start: '2026-01-01 00:02:00' }),
        ]);
      }
      // At any time: t2 also has a span after the range.
      return result(SPAN_SCHEMA, [
        spanRow({ traceId: 't2', spanId: 'r2', start: '2026-01-01 00:01:00' }),
        spanRow({ traceId: 't1', spanId: 'r1', start: '2026-01-01 00:02:00' }),
        spanRow({ traceId: 't2', spanId: 'late', parentSpanId: 'r2', start: '2026-01-01 00:12:00' }),
      ]);
    });
    const roots = await retriever.listRootSpans({ fromTime: new Date('2026-01-01T00:00:00Z'), toTime: new Date('2026-01-01T00:10:00Z'), maxResults: 2 });
    expect(roots.map((r) => r.traceId)).toEqual(['t1', 't2']);
  });

  it('UT-RET-097 a trace the in-range read does not return again (its cap, or a deletion) is ordered by its newest span at any time, without an error', async () => {
    const { retriever } = pplStub((q) => {
      if (q.includes('stats max')) return traceIdsResult(['t1', 't2']);
      if (q.includes("startTime < '2026-01-01 00:10:00.000'")) return result(SPAN_SCHEMA, [spanRow({ traceId: 't1', spanId: 'r1', start: '2026-01-01 00:02:00' })]);
      return result(SPAN_SCHEMA, [
        spanRow({ traceId: 't1', spanId: 'r1', start: '2026-01-01 00:02:00' }),
        spanRow({ traceId: 't2', spanId: 'r2', start: '2026-01-01 00:01:00' }),
      ]);
    });
    const roots = await retriever.listRootSpans({ fromTime: new Date('2026-01-01T00:00:00Z'), toTime: new Date('2026-01-01T00:10:00Z'), maxResults: 2 });
    expect(roots.map((r) => r.traceId)).toEqual(['t1', 't2']);
  });

  it('UT-RET-020 lists test runs when asked, and a single agent name', async () => {
    const { retriever, data } = pplStub((q) =>
      q.includes('stats') ? traceIdsResult(['t1']) : result(SPAN_SCHEMA, [spanRow({ traceId: 't1', spanId: 'r' })]),
    );
    await retriever.listRootSpans({ excludeTestRuns: false, agentName: 'A' });
    expect(data()[0]).not.toContain('test.suite.run.id');
    expect(data()[0]).toContain("`attributes.gen_ai.agent.name` in ('A')");
    expect(data()[0]).toContain('| head 50');
  });

  it('UT-RET-028 names only mapped fields: no marker, no test run id yet', async () => {
    const { retriever, data } = pplStub(() => traceIdsResult([]), ['startTime', 'attributes.gen_ai.operation.name']);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      expect(await retriever.listRootSpans()).toEqual([]);
      expect(data()[0]).toBe(
        `source=otel-v1-apm-span-* | where ((parentSpanId = '' and ${AGENT_OPS}))${DEFAULT_WINDOW}` +
          ' | stats max(startTime) as latest by traceId | eval sdk_page_key = cast(latest as string)' +
          ' | sort - sdk_page_key, - traceId | head 50',
      );
      expect(info).toHaveBeenCalledWith(ROOT_RULE_HINT);
    } finally {
      info.mockRestore();
    }
  });

  it('UT-RET-028 a marker without an operation field matches marked spans', async () => {
    const { retriever, data } = pplStub(() => traceIdsResult([]), ['startTime', 'attributes.derived.gen_ai.is_root']);
    vi.spyOn(console, 'info').mockImplementationOnce(() => {});
    await retriever.listRootSpans();
    expect(data()[0]).toContain("where ((`attributes.derived.gen_ai.is_root` = true)) and startTime >= '2026-01-01 00:00:00.000' |");
  });

  it('UT-RET-028 returns nothing, without a data query, when nothing can match', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const missing = pplStub(() => traceIdsResult(['x']), 'missing-index');
      expect(await missing.retriever.listRootSpans()).toEqual([]);
      expect(missing.data()).toEqual([]);
      // Roots can match, but no span has an agent name yet.
      const noAgents = pplStub(() => traceIdsResult(['x']), [
        'attributes.gen_ai.operation.name',
        'attributes.derived.gen_ai.is_root',
      ]);
      expect(await noAgents.retriever.listRootSpans({ agentName: 'A' })).toEqual([]);
      expect(noAgents.data()).toEqual([]);
      expect(info).toHaveBeenCalledTimes(1);
    } finally {
      info.mockRestore();
    }
  });

  it('UT-RET-063 remembers mapped fields, and checks unmapped ones again after a minute', async () => {
    vi.useFakeTimers();
    try {
      const mapping = ['startTime', 'attributes.gen_ai.operation.name', 'attributes.derived.gen_ai.is_root', 'attributes.gen_ai.agent.name'];
      const { retriever, queries } = pplStub(() => traceIdsResult([]), mapping);
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const checks = () => queries.filter((q) => q.includes('| fields '));
      await retriever.listRootSpans({ agentName: 'A' });
      // operation, marker, agent name, test run id
      expect(checks()).toHaveLength(5);
      await retriever.listRootSpans({ agentName: 'A' });
      expect(checks()).toHaveLength(5);
      vi.advanceTimersByTime(61_000);
      await retriever.listRootSpans({ agentName: 'A' });
      // Only the unmapped test run id is checked again.
      expect(checks()).toHaveLength(6);
      expect(checks()[5]).toContain('attributes.test.suite.run.id');
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('UT-RET-031 throws other errors of a field check, and checks again next time', async () => {
    let fail = true;
    const request = vi.fn(async ({ body }: { body: { query: string } }) => {
      if (body.query.includes('| fields ') && fail) {
        throw Object.assign(new Error('security_exception'), { meta: { statusCode: 403, body: 'no permissions' } });
      }
      return result([{ name: 'traceId' }], []);
    });
    const retriever = new OpenSearchTraceRetriever({ client: { transport: { request } }, queryLanguage: 'ppl' });
    await expect(retriever.listRootSpans()).rejects.toThrow('security_exception');
    fail = false;
    vi.spyOn(console, 'info').mockImplementationOnce(() => {});
    expect(await retriever.listRootSpans()).toEqual([]);
  });

  it('UT-RET-031 a 400 that is not about a field is thrown', async () => {
    const request = vi.fn(async () => {
      throw Object.assign(new Error('Response Error'), { meta: { statusCode: 400, body: { error: { reason: 'syntax error' } } } });
    });
    const retriever = new OpenSearchTraceRetriever({ client: { transport: { request } }, queryLanguage: 'ppl' });
    await expect(retriever.listRootSpans()).rejects.toThrow('Response Error');
    const plain = new OpenSearchTraceRetriever({
      client: { transport: { request: async () => { throw 'boom'; } } },
      queryLanguage: 'ppl',
    });
    await expect(plain.listRootSpans()).rejects.toBe('boom');
  });

  it('UT-RET-059 ignores rows without a trace id', async () => {
    const { retriever } = pplStub(() => result([{ name: 'traceId' }], [[null]]));
    vi.spyOn(console, 'info').mockImplementationOnce(() => {});
    expect(await retriever.listRootSpans()).toEqual([]);
  });
});

describe('findEvaluatedTraceIds (PPL)', () => {
  const EVAL_FIELDS = [
    'traceId',
    'eventName',
    'attributes.opensearch.gen_ai.evaluation.evaluator.name',
    'attributes.gen_ai.evaluation.name',
  ];

  it('UT-RET-026 counts results per trace in the evaluation index, with the filters', async () => {
    const { retriever, data } = pplStub(
      () => result([{ name: 'results' }, { name: 'traceId' }], [[2, 't1'], [1, 'other'], [1, null]]),
      EVAL_FIELDS,
    );
    const found = await retriever.findEvaluatedTraceIds(['t1', 't2'], { evaluator: 'judge', evaluationName: 'q' });
    expect([...found]).toEqual(['t1']);
    expect(data()).toEqual([
      "source=otel-v1-genai-evaluation* | where `eventName` = 'gen_ai.evaluation.result' and " +
        "`attributes.opensearch.gen_ai.evaluation.evaluator.name` = 'judge' and " +
        "`attributes.gen_ai.evaluation.name` = 'q' and `traceId` in ('t1', 't2') | stats count() as results by traceId | sort traceId | head 2",
    ]);
  });

  it('UT-RET-027 a missing index, or one without a filtered field, has no result', async () => {
    const missing = pplStub(() => result([], []), 'missing-index');
    expect((await missing.retriever.findEvaluatedTraceIds(['t1'])).size).toBe(0);
    expect(missing.data()).toEqual([]);
    const noEvaluator = pplStub(() => result([], []), ['traceId', 'eventName']);
    expect((await noEvaluator.retriever.findEvaluatedTraceIds(['t1'], { evaluator: 'j' })).size).toBe(0);
    expect(noEvaluator.data()).toEqual([]);
  });

  it('UT-RET-031 throws other errors, so callers do not judge twice', async () => {
    const request = vi.fn(async () => {
      throw Object.assign(new Error('security_exception'), { meta: { statusCode: 403 } });
    });
    const retriever = new OpenSearchTraceRetriever({ client: { transport: { request } }, queryLanguage: 'ppl' });
    await expect(retriever.findEvaluatedTraceIds(['t1'])).rejects.toThrow('security_exception');
  });
});

describe('PPL row edge cases', () => {
  it('UT-RET-062 keeps a non-array events value, and rows without a schema have no columns', async () => {
    expect(pplRowToDoc([{ name: 'events' }], ['x'])).toEqual({ events: 'x' });
    const { retriever } = pplStub((q) => (q.includes('stats') ? { body: { datarows: [['t1']] } } : result(SPAN_SCHEMA, [])));
    expect((await retriever.getTraces('c')).traces).toEqual([]);
  });

  it('UT-RET-059 skips lookup rows and root candidates without a trace id', async () => {
    const lookup = pplStub((q) =>
      q.includes('stats') ? result([{ name: 'traceId' }], [[null], ['t1']]) : result(SPAN_SCHEMA, [spanRow({ traceId: 't1', spanId: 'a' })]),
    );
    expect((await lookup.retriever.getTraces('c')).traces.map((t) => t.traceId)).toEqual(['t1']);
    expect(lookup.data()[1]).toContain("`traceId` = 't1'");

    const roots = pplStub((q) =>
      q.includes('stats')
        ? traceIdsResult(['t1'])
        : result([{ name: 'spanId' }, { name: 'traceId' }], [['orphan', null], ['r', 't1']]),
    );
    expect((await roots.retriever.listRootSpans()).map((r) => r.spanId)).toEqual(['r']);
  });
});

describe('the default query language', () => {
  it('UT-RET-012 is PPL', async () => {
    const request = vi.fn(async () => result([{ name: 'traceId' }], []));
    const search = vi.fn();
    const retriever = new OpenSearchTraceRetriever({ client: { transport: { request }, search } });
    expect(retriever.queryLanguage).toBe('ppl');
    await retriever.findEvaluatedTraceIds(['t1']);
    expect(request).toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });
});

describe('a cluster without the SQL/PPL plugin', () => {
  const failing = (status: number, body: unknown) =>
    new OpenSearchTraceRetriever({
      client: {
        transport: {
          request: async () => {
            throw Object.assign(new Error('Response Error'), { meta: { statusCode: status, body } });
          },
        },
      },
    });

  it.each([
    [400, { error: 'no handler found for uri [/_plugins/_ppl] and method [POST]' }],
    [405, 'no handler found for uri [/_plugins/_ppl] and method [POST]'],
    [404, { message: 'Not Found' }],
  ])('UT-RET-013 points to queryLanguage: dsl (%s)', async (status, body) => {
    const error = await failing(status, body).listRootSpans().catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("OpenSearch has no PPL endpoint (/_plugins/_ppl). Install the SQL plugin, or pass queryLanguage: 'dsl'");
    expect(error.message).toBe(MISSING_PPL_MESSAGE);
    expect((error.cause as { meta: { statusCode: number } }).meta.statusCode).toBe(status);
  });

  it('UT-RET-013 other errors are not mistaken for it', async () => {
    for (const [status, body] of [
      [400, { error: { reason: 'syntax error' } }],
      [403, 'no handler found for uri'],
      [500, 'boom'],
    ] as const) {
      await expect(failing(status, body).listRootSpans()).rejects.toMatchObject({ meta: { statusCode: status } });
    }
    // A missing index is still an empty answer.
    const missing = failing(404, { error: { type: 'IndexNotFoundException', reason: 'no such index [x]' } });
    expect((await missing.findEvaluatedTraceIds(['t1'])).size).toBe(0);
    const noStatus = new OpenSearchTraceRetriever({
      client: { transport: { request: async () => { throw new Error('socket hang up'); } } },
    });
    await expect(noStatus.listRootSpans()).rejects.toThrow('socket hang up');
  });
});

describe('PPL root order', () => {
  it('UT-RET-022 traces whose newest spans start at the same time are ordered by trace id', async () => {
    const { retriever } = pplStub((q) =>
      q.includes('stats max')
        ? traceIdsResult(['a', 'b'])
        : result(SPAN_SCHEMA, [
            spanRow({ traceId: 'a', spanId: 'ra', start: '2026-01-01 00:00:00.5' }),
            spanRow({ traceId: 'b', spanId: 'rb', start: '2026-01-01 00:00:00.5' }),
          ]),
    );
    expect((await retriever.listRootSpans()).map((r) => r.traceId)).toEqual(['b', 'a']);
  });
});

describe('PPL service filter', () => {
  it('UT-RET-028 an index that maps no serviceName has no roots of a service, without a data query', async () => {
    const { retriever, data } = pplStub(() => traceIdsResult(['x']), ['attributes.gen_ai.operation.name']);
    vi.spyOn(console, 'info').mockImplementationOnce(() => {});
    expect(await retriever.listRootSpans({ services: ['svc'] })).toEqual([]);
    expect(data()).toEqual([]);
  });

  it('UT-RET-020 drops duplicate and blank names in PPL too', async () => {
    const { retriever, data } = pplStub(() => traceIdsResult([]), [
      'startTime',
      'attributes.gen_ai.operation.name',
      'serviceName',
      'attributes.gen_ai.agent.name',
    ]);
    vi.spyOn(console, 'info').mockImplementationOnce(() => {});
    await retriever.listRootSpans({ services: ['svc', ' ', 'svc'], agentName: ['A', '', 'A'] });
    expect(data()[0]).toContain("`serviceName` in ('svc') and `attributes.gen_ai.agent.name` in ('A')");
  });
});

describe('list reads, filters and time ranges (PPL)', () => {

  const T0 = new Date('2026-01-01T00:00:00.124Z');
  const T1 = new Date('2026-01-01T00:00:01Z');
  const SPAN_SORT = ' | eval sdk_page_key = cast(startTime as string) | sort sdk_page_key, traceId, spanId';

  it('UT-RET-083 UT-RET-084 UT-RET-085 listSpans sends every filter and the range in one condition (PPL)', async () => {
    const { retriever, data } = pplStub(() => result(SPAN_SCHEMA, [spanRow({ traceId: 't', spanId: 's' })]), MAPPED);
    const spans = await retriever.listSpans({
      traceIds: 't',
      spanIds: ['s', 'r'],
      parentSpanId: 'p',
      isRoot: false,
      name: 'n',
      operationName: ['chat'],
      hasError: true,
      minDurationMs: 1.5,
      maxDurationMs: 10,
      services: 'svc',
      agentName: 'A',
      agentVersion: 'v1',
      model: 'gpt',
      environment: 'prod',
      userId: 'u',
      attributes: { retries: 2 },
      excludeTestRuns: true,
      pplFilter: "| where `name` != 'x | y'",
      fromTime: T0,
      toTime: T1,
      maxResults: 5,
    });
    expect(spans.map((s) => s.spanId)).toEqual(['s']);
    expect(data()[0]).toBe(
      "source=otel-v1-apm-span-* | where `traceId` = 't' and " +
        "`spanId` in ('s', 'r') and `parentSpanId` in ('p') and `name` in ('n') and `attributes.gen_ai.operation.name` in ('chat') and " +
        "`serviceName` in ('svc') and `attributes.gen_ai.agent.name` in ('A') and `attributes.gen_ai.agent.version` in ('v1') and " +
        "`attributes.gen_ai.request.model` in ('gpt') and `resource.attributes.deployment.environment.name` in ('prod') and " +
        "`attributes.user.id` in ('u') and `attributes.retries` in (2) and parentSpanId != '' and `status.code` = 2 and " +
        "durationInNanos >= 1500000 and durationInNanos <= 10000000 and (`name` != 'x | y') and " +
        "isnull(`attributes.test.suite.run.id`) and startTime >= '2026-01-01 00:00:00.124' and startTime < '2026-01-01 00:00:01.000'" +
        `${SPAN_SORT} | head 5`,
    );
  });

  it('UT-RET-083 UT-RET-084 the other forms of root, error and time filters (PPL)', async () => {
    const { retriever, data } = pplStub(() => result(SPAN_SCHEMA, []), MAPPED);
    await retriever.listSpans({ isRoot: true, hasError: false, timeField: 'endTime', fromTime: T0, sort: { field: 'endTime', order: 'desc' } });
    expect(data()[0]).toBe(
      "source=otel-v1-apm-span-* | where parentSpanId = '' and (isnull(`status.code`) or `status.code` != 2) and " +
        "endTime >= '2026-01-01 00:00:00.124' | eval sdk_page_key = cast(endTime as string) | sort - sdk_page_key, - traceId, - spanId | head 1000",
    );
    // Without a status field, no span has an error: hasError false is no condition.
    const noStatus = pplStub(() => result(SPAN_SCHEMA, []), ['startTime']);
    await noStatus.retriever.listSpans({ hasError: false, fromTime: T0 });
    expect(noStatus.data()[0]).toContain("where startTime >= '2026-01-01 00:00:00.124' | eval");
  });

  it('UT-RET-075 a filter on a field the index does not map matches nothing, without a data query (PPL)', async () => {
    for (const options of [
      { agentName: 'A' },
      { hasError: true },
      { minDurationMs: 1 },
      { timeField: 'endTime' as const },
      { attributes: { x: 'y' } },
    ]) {
      const { retriever, data } = pplStub(() => result(SPAN_SCHEMA, [spanRow({ traceId: 't', spanId: 's' })]), ['startTime']);
      expect(await retriever.listSpans({ ...options, fromTime: T0 })).toEqual([]);
      expect(data()).toEqual([]);
    }
    // A sort on an unmapped field reads nothing either.
    const { retriever, data } = pplStub(() => result(SPAN_SCHEMA, []), ['startTime']);
    expect(await retriever.listSpans({ fromTime: T0, sort: { field: 'endTime', order: 'asc' } })).toEqual([]);
    expect(data()).toEqual([]);
  });

  it('UT-RET-091 pplFilter: a leading where is dropped, another command is rejected', async () => {
    const { retriever, data } = pplStub(() => result(SPAN_SCHEMA, []), MAPPED);
    await retriever.listSpans({ fromTime: T0, pplFilter: 'where durationInNanos > 5' });
    await retriever.listSpans({ fromTime: T0, pplFilter: '  `name` = "a|b"  ' });
    expect(data()[0]).toContain('where (durationInNanos > 5) and startTime');
    expect(data()[1]).toContain('where (`name` = "a|b") and startTime');
    await expect(retriever.listSpans({ pplFilter: 'a = 1 | head 5' })).rejects.toThrow(/a \| outside quotes/);
    await expect(retriever.listSpans({ pplFilter: '| where  ' })).rejects.toThrow('pplFilter must be a boolean expression');
    await expect(retriever.listSpans({ pplFilter: 5 as never })).rejects.toThrow('pplFilter must be a string');
  });

  it('UT-RET-093 pplFilter: an escaped or doubled quote does not end a string, so a | after it is still caught', async () => {
    const { retriever, data } = pplStub(() => result(SPAN_SCHEMA, []), MAPPED);
    // 'a\'' is the string a' in PPL: the | after it is outside quotes.
    await expect(retriever.listSpans({ pplFilter: "`name` = 'a\\'' | fields traceId" })).rejects.toThrow(/a \| outside quotes/);
    await expect(retriever.listSpans({ pplFilter: '`name` = "a\\"" | head 1' })).rejects.toThrow(/a \| outside quotes/);
    await expect(retriever.listSpans({ pplFilter: "`name` = 'it''s' | head 1" })).rejects.toThrow(/a \| outside quotes/);
    await expect(retriever.listSpans({ pplFilter: "`name` = 'open | end" })).rejects.toThrow("pplFilter has an unterminated ' quote");
    // Inside a string, escapes and doubled quotes keep a | quoted.
    await retriever.listSpans({ fromTime: T0, pplFilter: "`name` = 'a\\' | b' or `name` = 'it''s | x'" });
    expect(data()[0]).toContain("where (`name` = 'a\\' | b' or `name` = 'it''s | x') and startTime");
  });

  it('UT-RET-082 getTrace and getSession match traces by span bounds, then read them whole (PPL)', async () => {
    const counts: string[] = [];
    const { retriever, data } = pplStub((q) => {
      if (q.includes('stats count() as spans by traceId')) {
        counts.push(q);
        // A span starts before the from bound: the trace is out.
        return result([{ name: 'traceId' }], q.includes('startTime < ') ? [['t1']] : []);
      }
      if (q.includes('stats min')) return result([{ name: 'traceId' }], [['t1'], ['t2']]);
      return result(SPAN_SCHEMA, [spanRow({ traceId: 't2', spanId: 'b' })]);
    }, ['startTime', 'endTime', 'attributes.gen_ai.conversation.id']);
    expect(await retriever.getTrace('t1', { fromTime: T0 })).toBeUndefined();
    expect(counts[0]).toBe(
      "source=otel-v1-apm-span-* | where `traceId` = 't1' and startTime < '2026-01-01 00:00:00.124' | stats count() as spans by traceId | sort traceId | head 1",
    );
    const session = await retriever.getSession('c', { fromTime: T0 });
    expect(session?.traces.map((t) => t.traceId)).toEqual(['t2']);
    // Whole traces: the span read has no time bound.
    expect(data().at(-1)).toBe(`source=otel-v1-apm-span-* | where \`traceId\` = 't2'${SPAN_SORT} | head 1000`);
    // By the end: a trace ends in range when a span ends at or after fromTime, and none at or after toTime.
    counts.length = 0;
    await retriever.getTrace('t1', { timeField: 'endTime', fromTime: T0, toTime: T1 });
    expect(counts.map((q) => q.match(/endTime >= '[^']*'/)?.[0])).toEqual(["endTime >= '2026-01-01 00:00:00.124'", "endTime >= '2026-01-01 00:00:01.000'"]);
    // An unmapped time field: nothing has spans there, so no trace ends in the range.
    const noEnd = pplStub(() => result([{ name: 'traceId' }], [['t1']]), ['startTime']);
    expect(await noEnd.retriever.getTrace('t1', { timeField: 'endTime', fromTime: T0 })).toBeUndefined();
  });

  it('UT-RET-088 listTraces orders whole traces by their PPL bound, and listSessions groups them (PPL)', async () => {
    const { retriever, data } = pplStub((q) => {
      if (q.includes('stats min(startTime) as first by traceId, `attributes.gen_ai.conversation.id`')) {
        return result([{ name: 'first', type: 'timestamp' }, { name: 'traceId' }, { name: 'sdk_session' }], [['2026-01-01 00:00:00.5', 't2', 's']]);
      }
      if (q.includes('stats count() as spans by traceId')) {
        if (q.includes('isnotnull(`attributes.test.suite.run.id`)')) return result([{ name: 'traceId' }], [['t3']]);
        if (q.includes('startTime < ')) return result([{ name: 'traceId' }], []);
        return result([{ name: 'traceId' }], [['t1'], ['t2'], ['t3']]);
      }
      if (q.includes('stats min(startTime) as bound')) {
        return result([{ name: 'bound', type: 'timestamp' }, { name: 'traceId' }], [['2026-01-01 00:00:00.5', 't1'], ['2026-01-01 00:00:00.5', 't2'], ['2026-01-01 00:00:01', 't3']]);
      }
      if (q.includes('stats min(startTime) as first_start')) return result([{ name: 'traceId' }], [['t1'], ['t2']]);
      if (q.includes('isnotnull(`attributes.gen_ai.conversation.id`)')) {
        return result(
          [{ name: 'traceId' }, { name: 'spanId' }, { name: 'startTime', type: 'timestamp' }, { name: 'attributes', type: 'struct' }],
          [['t2', 'b', '2026-01-01 00:00:00.5', { gen_ai: { conversation: { id: 's' } } }]],
        );
      }
      return result(SPAN_SCHEMA, [spanRow({ traceId: 't1', spanId: 'a' }), spanRow({ traceId: 't2', spanId: 'b' })]);
    }, MAPPED);
    const traces = await retriever.listTraces({ fromTime: T0 });
    // Same start: ties by trace id, newest (largest) first; the offline run t3 is left out.
    expect(traces.map((t) => t.traceId)).toEqual(['t2', 't1']);
    expect(data().some((q) => q.includes('stats min(startTime) as bound by traceId'))).toBe(true);
    const sessions = await retriever.listSessions({ fromTime: T0 });
    expect(sessions.map((s) => s.sessionId)).toEqual(['s']);
    await retriever.listTraces({ fromTime: T0, sort: { field: 'endTime', order: 'asc' } });
    expect(data().some((q) => q.includes('stats max(endTime) as bound by traceId'))).toBe(true);
  });
});

describe('a span read with no condition (PPL)', () => {
  it('UT-RET-075 has no where command (reachable when the default window is no bound)', async () => {
    const { retriever, data } = pplStub(() => result(SPAN_SCHEMA, []), ['startTime']);
    const r = retriever as unknown as {
      _spanDocs: (q: { range: object }, limit: number) => Promise<unknown[]>;
      _traceIdsWhere: (ids: undefined, q: { range: object }) => Promise<Set<string>>;
    };
    expect(await r._spanDocs.call(retriever, { range: { field: 'startTime' } }, 5)).toEqual([]);
    expect(data()[0]).toBe(`source=otel-v1-apm-span-*${' | eval sdk_page_key = cast(startTime as string) | sort sdk_page_key, traceId, spanId'} | head 5`);
    await r._traceIdsWhere.call(retriever, undefined, { range: { field: 'startTime' } });
    expect(data()[1]).toBe('source=otel-v1-apm-span-* | stats count() as spans by traceId | sort traceId | head 1000');
  });

  it('UT-RET-094 the trace walk has no where command without a condition, and reads nothing when the sort field is unmapped (PPL)', async () => {
    const { retriever, data } = pplStub(() => result(SPAN_SCHEMA, []), ['startTime']);
    const r = retriever as unknown as {
      _listTraceIds: (q: { range: object }, limit: number, sort: object) => Promise<{ ids: string[] }>;
    };
    expect((await r._listTraceIds.call(retriever, { range: { field: 'startTime' } }, 1, { field: 'startTime', order: 'desc' })).ids).toEqual([]);
    expect(data()[0]).toBe('source=otel-v1-apm-span-* | eval sdk_page_key = cast(startTime as string) | sort - sdk_page_key, - traceId, - spanId | head 1000');
    const unmapped = pplStub(() => result(SPAN_SCHEMA, []), ['traceId']);
    expect(await unmapped.retriever.listTraces({ fromTime: new Date('2026-01-01T00:00:00Z') })).toEqual([]);
    expect(unmapped.data()).toEqual([]);
  });

  it('UT-RET-094 the walk stops once the head of the order is settled; a trace with no bound takes no slot (PPL)', async () => {
    const walk = (q: string) => q.includes('| eval sdk_page_key = cast(startTime as string) | sort - sdk_page_key');
    const { retriever, data } = pplStub((q) => {
      if (walk(q)) {
        return result(
          [...SPAN_SCHEMA, { name: 'sdk_page_key' }],
          [
            [...spanRow({ traceId: 't2', spanId: 'b', start: '2026-01-01 00:00:05' }), '2026-01-01 00:00:05'],
            [...spanRow({ traceId: 't1', spanId: 'a', start: '2026-01-01 00:00:01' }), '2026-01-01 00:00:01'],
            [...spanRow({ traceId: 't0', spanId: 'z', start: '2026-01-01 00:00:00.5' }), '2026-01-01 00:00:00.5'],
          ],
        );
      }
      if (q.includes('stats count() as spans by traceId')) {
        if (q.includes('isnotnull(`attributes.test.suite.run.id`)')) return result([{ name: 'traceId' }], []);
        if (q.includes('startTime < ')) return result([{ name: 'traceId' }], []);
        return result([{ name: 'traceId' }], [['t2'], ['t1'], ['t0']]);
      }
      // t0 has no bound (deleted since): it takes no slot.
      if (q.includes('as bound by traceId')) {
        return result([{ name: 'bound', type: 'timestamp' }, { name: 'traceId' }], [['2026-01-01 00:00:05', 't2'], ['2026-01-01 00:00:01', 't1']]);
      }
      return result(SPAN_SCHEMA, [spanRow({ traceId: 't2', spanId: 'b' })]);
    }, MAPPED);
    const traces = await retriever.listTraces({ fromTime: new Date('2026-01-01T00:00:00Z'), maxTraces: 1 });
    expect(traces.map((t) => t.traceId)).toEqual(['t2']);
    // One page of the walk was enough: no next page was asked for.
    expect(data().filter(walk)).toHaveLength(1);
    const r = retriever as unknown as { _orderedTraceIds: (q: object, sort: object, enough: () => Promise<boolean>) => Promise<{ ids: string[] }> };
    const all = await r._orderedTraceIds.call(retriever, { range: { field: 'startTime', fromTime: new Date('2026-01-01T00:00:00Z') } }, { field: 'startTime', order: 'desc' }, async () => false);
    expect(all.ids).toEqual(['t2', 't1']);
  });

  it('UT-RET-100 a trace with several session values belongs to the session of its earliest span that carries one (PPL)', async () => {
    const { retriever } = pplStub((q) => {
      if (q.includes('stats min(startTime) as first by traceId, `attributes.gen_ai.conversation.id`')) {
        return result(
          [{ name: 'first', type: 'timestamp' }, { name: 'traceId' }, { name: 'sdk_session' }],
          [['2026-01-01 00:00:02', 't1', 'a-later'], ['2026-01-01 00:00:01', 't1', 'z-first'], ['2026-01-01 00:00:01', 't1', 'zz-tie']],
        );
      }
      if (q.includes('stats count() as spans by traceId')) {
        if (q.includes('isnotnull(`attributes.test.suite.run.id`)') || q.includes('startTime < ')) return result([{ name: 'traceId' }], []);
        return result([{ name: 'traceId' }], [['t1']]);
      }
      if (q.includes('as bound by traceId')) return result([{ name: 'bound', type: 'timestamp' }, { name: 'traceId' }], [['2026-01-01 00:00:01', 't1']]);
      if (q.includes('stats min(startTime) as first_start')) return result([{ name: 'traceId' }], [['t1']]);
      return result(SPAN_SCHEMA, [spanRow({ traceId: 't1', spanId: 'a' })]);
    }, MAPPED);
    expect((await retriever.listSessions({ fromTime: new Date('2026-01-01T00:00:00Z') })).map((s) => s.sessionId)).toEqual(['z-first']);
  });

  it('UT-RET-107 a session whose first start is missing sorts last, and the row limit is the chunk\'s pairs (PPL)', async () => {
    const { retriever, data } = pplStub((q) => {
      if (q.includes('stats min(startTime) as first by traceId, `attributes.gen_ai.conversation.id`')) {
        return result([{ name: 'first', type: 'timestamp' }, { name: 'traceId' }, { name: 'sdk_session' }], [[null, 't1', 'a-no-time'], ['2026-01-01 00:00:01', 't1', 'z-timed']]);
      }
      if (q.includes('stats count() as spans by traceId')) {
        if (q.includes('isnotnull(`attributes.test.suite.run.id`)') || q.includes('startTime < ')) return result([{ name: 'traceId' }], []);
        return result([{ name: 'traceId' }], [['t1']]);
      }
      if (q.includes('as bound by traceId')) return result([{ name: 'bound', type: 'timestamp' }, { name: 'traceId' }], [['2026-01-01 00:00:01', 't1']]);
      if (q.includes('stats min(startTime) as first_start')) return result([{ name: 'traceId' }], [['t1']]);
      return result(SPAN_SCHEMA, [spanRow({ traceId: 't1', spanId: 'a' })]);
    }, MAPPED);
    expect((await retriever.listSessions({ fromTime: new Date('2026-01-01T00:00:00Z') })).map((x) => x.sessionId)).toEqual(['z-timed']);
    // One trace in the chunk: at most 100 (trace, session) pairs.
    expect(data().find((q) => q.includes('as first by traceId'))).toMatch(/\| head 100$/);
  });

  it('UT-RET-096 list sessions of a given session id reads one session id per trace among them (PPL)', async () => {
    const { retriever, data } = pplStub((q) => {
      if (q.includes('stats min(startTime) as first by traceId, `attributes.gen_ai.conversation.id`')) {
        return result([{ name: 'first', type: 'timestamp' }, { name: 'traceId' }, { name: 'sdk_session' }], [['2026-01-01 00:00:01', 't1', 's']]);
      }
      if (q.includes('stats count() as spans by traceId')) {
        if (q.includes('isnotnull(`attributes.test.suite.run.id`)') || q.includes('startTime < ')) return result([{ name: 'traceId' }], []);
        return result([{ name: 'traceId' }], [['t1']]);
      }
      if (q.includes('as bound by traceId')) return result([{ name: 'bound', type: 'timestamp' }, { name: 'traceId' }], [['2026-01-01 00:00:01', 't1']]);
      if (q.includes('stats min(startTime) as first_start')) return result([{ name: 'traceId' }], [['t1']]);
      return result(SPAN_SCHEMA, [spanRow({ traceId: 't1', spanId: 'a' })]);
    }, MAPPED);
    const sessions = await retriever.listSessions({ fromTime: new Date('2026-01-01T00:00:00Z'), sessionId: 's' });
    expect(sessions.map((s) => s.sessionId)).toEqual(['s']);
    expect(data().some((q) => /`attributes\.gen_ai\.conversation\.id` (= 's'|in \('s'\)) \| stats min\(startTime\) as first by traceId, `attributes\.gen_ai\.conversation\.id` \| eval sdk_session = `attributes\.gen_ai\.conversation\.id`/.test(q))).toBe(true);
  });
});

describe('PPL paged aggregates', () => {
  it('UT-RET-106 a trace that comes back on another page of a paged aggregate (its key moved) is read once', async () => {
    const { retriever } = pplStub((q) => {
      if (q.includes('stats min(startTime) as first_start')) {
        return result(
          [{ name: 'first_start', type: 'timestamp' }, { name: 'traceId' }, { name: 'sdk_page_key' }],
          [['2026-01-01 00:00:00', 't1', 'k1'], ['2026-01-01 00:00:01', 't2', 'k2'], ['2026-01-01 00:00:02', 't1', 'k3']],
        );
      }
      return result(SPAN_SCHEMA, [spanRow({ traceId: 't1', spanId: 'a' }), spanRow({ traceId: 't2', spanId: 'b' })]);
    }, MAPPED);
    const r = retriever as unknown as { _conversationTraceIds: (id: string, max: number) => Promise<{ traceIds: string[] }> };
    expect((await r._conversationTraceIds.call(retriever, 's', 10)).traceIds).toEqual(['t1', 't2']);
  });
});

describe('PPL list read edge cases', () => {
  const T0 = new Date('2026-01-01T00:00:00Z');
  it('UT-RET-088 rows without a trace id, traces without a bound, and test runs on an index without the field (PPL)', async () => {
    const { retriever } = pplStub((q) => {
      if (q.includes('stats count() as spans by traceId')) {
        return result([{ name: 'traceId' }], q.includes('startTime < ') ? [] : [[null], ['t1'], ['t2']]);
      }
      if (q.includes('as bound by traceId')) return result([{ name: 'bound', type: 'timestamp' }, { name: 'traceId' }], [['2026-01-01 00:00:01', null], ['2026-01-01 00:00:01', 't1']]);
      return result(SPAN_SCHEMA, [spanRow({ traceId: 't1', spanId: 'a' }), spanRow({ traceId: 't2', spanId: 'b' })]);
    }, ['startTime']);
    // t2 has no bound (deleted since it was found): it takes no slot; no test run field: nothing else is left out.
    expect((await retriever.listTraces({ fromTime: T0 })).map((t) => t.traceId)).toEqual(['t1']);
    expect((await retriever.listTraces({ fromTime: T0, sort: { field: 'startTime', order: 'asc' } })).map((t) => t.traceId)).toEqual(['t1']);
  });

  it('UT-RET-074 a session filter in PPL, and none when the index maps no session field', async () => {
    const mapped = ['startTime', 'attributes.gen_ai.conversation.id'];
    const { retriever, data } = pplStub(
      (q) => result([{ name: 'traceId' }], q.includes('startTime < ') || q.includes('conversation') ? [] : [['t1']]),
      mapped,
    );
    await retriever.listTraces({ fromTime: T0, sessionId: ['s1', 's2'] });
    expect(data().some((q) => q.includes("(`attributes.gen_ai.conversation.id` in ('s1', 's2'))"))).toBe(true);
    const none = pplStub(() => result([{ name: 'traceId' }], [['t1']]), ['startTime']);
    expect(await none.retriever.listTraces({ fromTime: T0, sessionId: 's1' })).toEqual([]);
    expect(await none.retriever.listSessions({ fromTime: T0 })).toEqual([]);
  });

  it('UT-RET-076 list root spans by an end time the index does not map lists nothing (PPL)', async () => {
    const { retriever, data } = pplStub(() => result([{ name: 'traceId' }], [['t']]), ['startTime', 'attributes.gen_ai.operation.name']);
    vi.spyOn(console, 'info').mockImplementationOnce(() => {});
    expect(await retriever.listRootSpans({ timeField: 'endTime', fromTime: T0 })).toEqual([]);
    expect(data()).toEqual([]);
  });

  it('UT-RET-079 findEvaluatedTraceIds bounds the result time when the index maps it (PPL)', async () => {
    const T1 = new Date('2026-01-01T00:00:01Z');
    const { retriever, data } = pplStub(() => result([{ name: 'traceId' }], [['t1']]), ['traceId', 'eventName', '@timestamp']);
    expect([...(await retriever.findEvaluatedTraceIds(['t1'], { fromTime: T0, toTime: T1 }))]).toEqual(['t1']);
    expect(data()[0]).toContain("`traceId` in ('t1') and `@timestamp` >= '2026-01-01 00:00:00.000' and `@timestamp` < '2026-01-01 00:00:01.000'");
    const noTime = pplStub(() => result([{ name: 'traceId' }], [['t1']]), ['traceId', 'eventName']);
    expect((await noTime.retriever.findEvaluatedTraceIds(['t1'], { fromTime: T0 })).size).toBe(0);
  });
});
