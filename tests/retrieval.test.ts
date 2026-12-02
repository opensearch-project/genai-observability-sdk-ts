// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { describe, it, expect, vi } from 'vitest';
import {
  parseMessages,
  extractMessagesFromDoc,
  mapSpanDoc,
  OpenSearchTraceRetriever,
} from '../src/retrieval.js';

describe('parseMessages', () => {
  it('UT-RET-042 returns empty array for null', () => {
    expect(parseMessages(null)).toEqual([]);
  });

  it('UT-RET-042 returns empty array for undefined-like null', () => {
    expect(parseMessages(null)).toEqual([]);
  });

  it('UT-RET-043 parses JSON string of messages', () => {
    const raw = JSON.stringify([
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi!' },
    ]);
    const messages = parseMessages(raw);
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[0].content).toBe('Hello');
    expect(messages[1].role).toBe('assistant');
    expect(messages[1].content).toBe('Hi!');
  });

  it('UT-RET-043 parses array of message objects directly', () => {
    const raw = [
      { role: 'user', content: 'test' },
    ];
    const messages = parseMessages(raw);
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe('user');
    expect(messages[0].content).toBe('test');
  });

  it('UT-RET-042 handles invalid JSON string', () => {
    const result = parseMessages('not valid json');
    // Invalid JSON returns empty array
    expect(result).toHaveLength(0);
  });

  it('UT-RET-043 handles single object JSON string', () => {
    const raw = JSON.stringify({ role: 'system', content: 'You are helpful' });
    const messages = parseMessages(raw);
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe('system');
  });

  it('UT-RET-042 handles empty array', () => {
    expect(parseMessages([])).toEqual([]);
  });

  it('UT-RET-042 skips null items in array', () => {
    const raw = [null, { role: 'user', content: 'test' }, null];
    const messages = parseMessages(raw);
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe('user');
  });

  it('UT-RET-033 parses GenAI messages from their text parts, joined by newlines', () => {
    const raw = JSON.stringify([
      {
        role: 'user',
        parts: [
          { type: 'text', content: 'first' },
          { type: 'image', content: 'ignored' },
          { type: 'text', content: 'second' },
        ],
      },
      { role: 'assistant', parts: [{ type: 'tool_call', name: 'search' }] },
    ]);
    expect(parseMessages(raw)).toEqual([{ role: 'user', content: 'first\nsecond' }]);
  });

  it('UT-RET-044 defaults role to unknown when missing', () => {
    const raw = [{ content: 'no role' }];
    const messages = parseMessages(raw);
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe('unknown');
  });

  it('UT-RET-042 skips items with no content or parts', () => {
    const raw = [{ role: 'user' }];
    const messages = parseMessages(raw);
    // Items with neither parts nor content are skipped
    expect(messages).toHaveLength(0);
  });
});

describe('extractMessagesFromDoc', () => {
  it('UT-RET-045 extracts messages from events', () => {
    const doc = {
      attributes: {},
      events: [
        {
          attributes: {
            'gen_ai.input.messages': JSON.stringify([{ role: 'user', content: 'hi' }]),
          },
        },
        {
          attributes: {
            'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', content: 'hello' }]),
          },
        },
      ],
    };

    const result = extractMessagesFromDoc(doc);
    expect(result.inputMessages).toHaveLength(1);
    expect(result.inputMessages[0].content).toBe('hi');
    expect(result.outputMessages).toHaveLength(1);
    expect(result.outputMessages[0].content).toBe('hello');
  });

  it('UT-RET-045 falls back to span attributes when no events', () => {
    const doc = {
      attributes: {
        'gen_ai.input.messages': JSON.stringify([{ role: 'user', content: 'from attr' }]),
        'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', content: 'response' }]),
      },
    };

    const result = extractMessagesFromDoc(doc);
    expect(result.inputMessages).toHaveLength(1);
    expect(result.inputMessages[0].content).toBe('from attr');
    expect(result.outputMessages).toHaveLength(1);
    expect(result.outputMessages[0].content).toBe('response');
  });

  it('UT-RET-034 messages in span events win over span attributes', () => {
    const doc = {
      attributes: {
        'gen_ai.input.messages': JSON.stringify([{ role: 'user', content: 'from attr' }]),
        'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', content: 'attr answer' }]),
      },
      events: [
        { attributes: { 'gen_ai.input.messages': JSON.stringify([{ role: 'user', content: 'from event' }]) } },
      ],
    };
    const result = extractMessagesFromDoc(doc);
    expect(result.inputMessages).toEqual([{ role: 'user', content: 'from event' }]);
    // No output messages in the events: the attribute is used for those.
    expect(result.outputMessages).toEqual([{ role: 'assistant', content: 'attr answer' }]);
  });

  it('UT-RET-046 returns empty arrays when no messages found', () => {
    const result = extractMessagesFromDoc({});
    expect(result.inputMessages).toEqual([]);
    expect(result.outputMessages).toEqual([]);
  });

  it('UT-RET-046 handles doc with no events array', () => {
    const doc = { attributes: {} };
    const result = extractMessagesFromDoc(doc);
    expect(result.inputMessages).toEqual([]);
    expect(result.outputMessages).toEqual([]);
  });
});

describe('mapSpanDoc', () => {
  it('UT-RET-047 maps a full span document', () => {
    const doc = {
      traceId: 'trace-1',
      spanId: 'span-1',
      parentSpanId: 'parent-1',
      name: 'chat gpt',
      startTime: '2024-01-01T00:00:00Z',
      endTime: '2024-01-01T00:00:01Z',
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.agent.name': 'my-agent',
        'gen_ai.request.model': 'gpt-4',
        'gen_ai.tool.name': 'search',
        'gen_ai.tool.call.arguments': '{"q":"test"}',
        'gen_ai.tool.call.result': 'found it',
        'gen_ai.usage.input_tokens': 100,
        'gen_ai.usage.output_tokens': 50,
      },
    };

    const span = mapSpanDoc(doc);
    expect(span.traceId).toBe('trace-1');
    expect(span.spanId).toBe('span-1');
    expect(span.parentSpanId).toBe('parent-1');
    expect(span.name).toBe('chat gpt');
    expect(span.operationName).toBe('chat');
    expect(span.agentName).toBe('my-agent');
    expect(span.model).toBe('gpt-4');
    expect(span.toolName).toBe('search');
    expect(span.toolCallArguments).toBe('{"q":"test"}');
    expect(span.toolCallResult).toBe('found it');
    expect(span.inputTokens).toBe(100);
    expect(span.outputTokens).toBe(50);
    expect(span.raw).toBe(doc);
  });

  it('UT-RET-048 handles missing attributes gracefully', () => {
    const doc = {};
    const span = mapSpanDoc(doc);
    expect(span.traceId).toBe('');
    expect(span.spanId).toBe('');
    expect(span.parentSpanId).toBe('');
    expect(span.name).toBe('');
    expect(span.operationName).toBe('');
    expect(span.agentName).toBe('');
    expect(span.model).toBe('');
    expect(span.toolName).toBe('');
    expect(span.inputTokens).toBe(0);
    expect(span.outputTokens).toBe(0);
  });

  it('UT-RET-049 prefers response model over request model', () => {
    const doc = {
      attributes: {
        'gen_ai.request.model': 'gpt-4',
        'gen_ai.response.model': 'gpt-4-turbo',
      },
    };
    const span = mapSpanDoc(doc);
    expect(span.model).toBe('gpt-4-turbo');
  });

  it('UT-RET-032 supports snake_case field names', () => {
    const doc = {
      trace_id: 'trace-2',
      span_id: 'span-2',
      parent_span_id: 'parent-2',
      start_time: '2024-01-01T00:00:00Z',
      end_time: '2024-01-01T00:00:01Z',
    };
    const span = mapSpanDoc(doc);
    expect(span.traceId).toBe('trace-2');
    expect(span.spanId).toBe('span-2');
    expect(span.parentSpanId).toBe('parent-2');
    expect(span.startTime).toBe('2024-01-01T00:00:00Z');
    expect(span.endTime).toBe('2024-01-01T00:00:01Z');
  });

  it('UT-RET-047 includes raw document reference', () => {
    const doc = { traceId: 'test', custom: 'data' };
    const span = mapSpanDoc(doc);
    expect(span.raw).toBe(doc);
  });
});

describe('findEvaluatedTraceIds', () => {
  function withClient(search: (opts: Record<string, unknown>) => Promise<unknown>, evaluationIndex?: string) {
    const retriever = new OpenSearchTraceRetriever({ evaluationIndex, queryLanguage: 'dsl' });
    // Swap the real client (an optional dependency) for a stub.
    (retriever as unknown as { _clientPromise: Promise<unknown> })._clientPromise = Promise.resolve({ search });
    return retriever;
  }

  it('UT-RET-051 looks up gen_ai.evaluation.result events in the evaluation index', async () => {
    const calls: Record<string, unknown>[] = [];
    const retriever = withClient(async (opts) => {
      calls.push(opts);
      return { body: { aggregations: { by_trace: { buckets: [{ key: 't1' }, { key: 'other' }] } } } };
    });
    const found = await retriever.findEvaluatedTraceIds(['t1', 't2']);
    expect([...found]).toEqual(['t1']);
    expect(calls).toHaveLength(1);
    expect(calls[0].index).toBe('otel-v1-genai-evaluation*');
    expect(calls[0].ignore_unavailable).toBe(true);
    expect(calls[0].allow_no_indices).toBe(true);
    const filter = (calls[0].body as { query: { bool: { filter: unknown[] } } }).query.bool.filter;
    expect(filter).toContainEqual({ term: { eventName: 'gen_ai.evaluation.result' } });
    expect(filter).toContainEqual({ terms: { traceId: ['t1', 't2'] } });
  });

  it('UT-RET-052 uses a custom evaluation index', async () => {
    let index: unknown;
    const retriever = withClient(async (opts) => {
      index = opts.index;
      return { body: {} };
    }, 'my-evals-*');
    expect((await retriever.findEvaluatedTraceIds(['t1'])).size).toBe(0);
    expect(index).toBe('my-evals-*');
  });

  it('UT-RET-031 propagates search errors instead of reporting nothing evaluated', async () => {
    const retriever = withClient(async () => {
      throw new Error('security_exception: no permissions');
    });
    await expect(retriever.findEvaluatedTraceIds(['t1'])).rejects.toThrow(/security_exception/);
  });

  it('UT-RET-053 returns an empty set without querying for no trace ids', async () => {
    let called = false;
    const retriever = withClient(async () => {
      called = true;
      return {};
    });
    expect((await retriever.findEvaluatedTraceIds([])).size).toBe(0);
    expect(called).toBe(false);
  });
});

function stub(...responses: unknown[]) {
  const retriever = new OpenSearchTraceRetriever({ queryLanguage: 'dsl' });
  const search = vi.fn();
  for (const r of responses) search.mockResolvedValueOnce(r);
  (retriever as unknown as { _clientPromise: Promise<unknown> })._clientPromise = Promise.resolve({ search });
  return { retriever, search };
}

describe('mapSpanDoc agent identity', () => {
  it('UT-RET-050 carries agent name and version', () => {
    const span = mapSpanDoc({ attributes: { 'gen_ai.agent.name': 'Weather', 'gen_ai.agent.version': 'v2' } });
    expect(span.agentName).toBe('Weather');
    expect(span.agentVersion).toBe('v2');
    expect(mapSpanDoc({ attributes: {} }).agentVersion).toBe('');
  });
});

describe('findEvaluatedTraceIds filters', () => {
  const filterOf = (search: ReturnType<typeof vi.fn>) => search.mock.calls[0][0].body.query.bool.filter;

  it('UT-RET-026 counts any evaluator without a filter', async () => {
    const { retriever, search } = stub({ body: {} });
    await retriever.findEvaluatedTraceIds(['t1']);
    expect(filterOf(search)).toEqual([
      { term: { eventName: 'gen_ai.evaluation.result' } },
      { terms: { traceId: ['t1'] } },
    ]);
  });

  it('UT-RET-026 filters on the evaluator name', async () => {
    const { retriever, search } = stub({ body: { aggregations: { by_trace: { buckets: [{ key: 't1' }] } } } });
    const found = await retriever.findEvaluatedTraceIds(['t1', 't2'], { evaluator: 'answer_quality_judge' });
    expect([...found]).toEqual(['t1']);
    expect(filterOf(search)).toContainEqual({
      term: { 'attributes.opensearch.gen_ai.evaluation.evaluator.name': 'answer_quality_judge' },
    });
    expect(JSON.stringify(filterOf(search))).not.toContain('attributes.gen_ai.evaluation.name');
  });

  it('UT-RET-026 filters on the evaluation name, or both', async () => {
    const { retriever, search } = stub({ body: {} }, { body: {} });
    await retriever.findEvaluatedTraceIds(['t1'], { evaluationName: 'answer_quality' });
    expect(filterOf(search)).toContainEqual({ term: { 'attributes.gen_ai.evaluation.name': 'answer_quality' } });
    expect(JSON.stringify(filterOf(search))).not.toContain('evaluator.name');
    await retriever.findEvaluatedTraceIds(['t1'], { evaluator: 'j', evaluationName: 'q' });
    const both = search.mock.calls[1][0].body.query.bool.filter;
    expect(both).toContainEqual({ term: { 'attributes.opensearch.gen_ai.evaluation.evaluator.name': 'j' } });
    expect(both).toContainEqual({ term: { 'attributes.gen_ai.evaluation.name': 'q' } });
  });
});

describe('response and document edge cases', () => {
  it('UT-RET-042 parses messages from empty strings, parts without content and odd events', () => {
    expect(parseMessages('')).toEqual([]);
    expect(parseMessages([{ role: 'user', parts: [{ type: 'text' }] }])).toEqual([{ role: 'user', content: '' }]);
    const doc = {
      events: [null, 'x', { name: 'no attributes' }, { attributes: { 'gen_ai.output.messages': [{ role: 'assistant', content: 'ok' }] } }],
      attributes: {},
    };
    expect(extractMessagesFromDoc(doc).outputMessages).toEqual([{ role: 'assistant', content: 'ok' }]);
  });
});
