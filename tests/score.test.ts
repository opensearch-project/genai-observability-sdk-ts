// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { trace } from '@opentelemetry/api';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { score, EVALUATION_RESULT_EVENT, JUDGE_LABEL_KEY } from '../src/score.js';
import { SDK_SCOPE_NAME, SDK_VERSION } from '../src/version.js';
import { resetWarnedKeys } from '../src/internal.js';
import { getFinishedSpans, getFinishedLogRecords, clearSpans } from './setup.js';

const TRACE_ID = 'abcdef1234567890abcdef1234567890';
const SPAN_ID = '1234567890abcdef';

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  clearSpans();
  resetWarnedKeys();
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  clearSpans();
  warnSpy.mockRestore();
});

function onlyRecord() {
  const records = getFinishedLogRecords();
  expect(records).toHaveLength(1);
  return records[0];
}

describe('score', () => {
  it('UT-SCO-001 emits one gen_ai.evaluation.result log event and no span', () => {
    const before = Date.now();
    score({ name: 'accuracy', value: 0.95 });

    expect(getFinishedSpans()).toHaveLength(0);
    const r = onlyRecord();
    expect(r.eventName).toBe(EVALUATION_RESULT_EVENT);
    expect(r.eventName).toBe('gen_ai.evaluation.result');
    expect(r.severityNumber).toBe(SeverityNumber.INFO);
    expect(r.body).toBeUndefined();
    expect(r.attributes['gen_ai.evaluation.name']).toBe('accuracy');
    expect(r.attributes['gen_ai.evaluation.score.value']).toBe(0.95);
    // event name is a top-level field, not an attribute
    expect(r.attributes['event.name']).toBeUndefined();
    // timestamp set explicitly to evaluation time
    const tsMs = r.hrTime[0] * 1000 + r.hrTime[1] / 1e6;
    expect(tsMs).toBeGreaterThanOrEqual(before - 1);
    expect(tsMs).toBeLessThanOrEqual(Date.now() + 1);
  });

  it('UT-SCO-015 uses the SDK scope when no evaluator is named', () => {
    score({ name: 'x', value: 1 });
    const r = onlyRecord();
    expect(r.instrumentationScope.name).toBe(SDK_SCOPE_NAME);
    expect(r.instrumentationScope.name).toBe('opensearch-genai-observability-sdk-ts');
    expect(r.instrumentationScope.version).toBe(SDK_VERSION);
    expect(r.attributes['opensearch.gen_ai.evaluation.evaluator.name']).toBeUndefined();
  });

  it('UT-SCO-015 records the evaluator as attributes; the scope stays the SDK', () => {
    score({ name: 'relevance', value: 0.9, evaluator: 'helpfulness_judge', evaluatorVersion: '3.1.0' });
    const r = onlyRecord();
    expect(r.instrumentationScope.name).toBe(SDK_SCOPE_NAME);
    expect(r.instrumentationScope.version).toBe(SDK_VERSION);
    expect(r.attributes['opensearch.gen_ai.evaluation.evaluator.name']).toBe('helpfulness_judge');
    expect(r.attributes['opensearch.gen_ai.evaluation.evaluator.version']).toBe('3.1.0');
  });

  it('UT-SCO-016 maps all options to standard and opensearch.* attributes', () => {
    score({
      name: 'faithfulness',
      value: 0.4,
      label: 'fail',
      explanation: 'Unsupported claim',
      responseId: 'chatcmpl-123',
      level: 'tool_call',
      evaluatorType: 'llm_judge',
      direction: 'maximize',
      scoreMin: 0,
      scoreMax: 1,
      conversationId: 'sess-1',
      agentName: 'travel-planner',
      errorType: 'timeout',
      judgeTraceId: 'ffffffffffffffffffffffffffffffff',
    });
    const a = onlyRecord().attributes;
    expect(a).toEqual({
      'gen_ai.evaluation.name': 'faithfulness',
      'gen_ai.evaluation.score.value': 0.4,
      'gen_ai.evaluation.score.label': 'fail',
      'gen_ai.evaluation.explanation': 'Unsupported claim',
      'gen_ai.response.id': 'chatcmpl-123',
      'gen_ai.conversation.id': 'sess-1',
      'gen_ai.agent.name': 'travel-planner',
      'error.type': 'timeout',
      'opensearch.gen_ai.evaluation.level': 'tool_call',
      'opensearch.gen_ai.evaluation.evaluator.type': 'llm_judge',
      'opensearch.gen_ai.evaluation.score.direction': 'maximize',
      'opensearch.gen_ai.evaluation.score.min': 0,
      'opensearch.gen_ai.evaluation.score.max': 1,
      'opensearch.gen_ai.evaluation.judge.trace_id': 'ffffffffffffffffffffffffffffffff',
    });
  });

  it('UT-SCO-009 truncates explanation to 500 chars', () => {
    score({ name: 'test', value: 0.5, explanation: 'x'.repeat(600) });
    expect((onlyRecord().attributes['gen_ai.evaluation.explanation'] as string).length).toBe(500);
  });

  it('UT-SCO-017 passes through primitive custom attributes; explicit options win', () => {
    score({
      name: 'test',
      value: 0.5,
      attributes: {
        'custom.key': 'value',
        'custom.num': 42,
        'custom.flag': true,
        'custom.obj': { nested: 1 },
        'gen_ai.evaluation.name': 'override',
      },
    });
    const a = onlyRecord().attributes;
    expect(a['custom.key']).toBe('value');
    expect(a['custom.num']).toBe(42);
    expect(a['custom.flag']).toBe(true);
    expect(a['custom.obj']).toBeUndefined();
    expect(a['gen_ai.evaluation.name']).toBe('test');
  });

  it('UT-SCO-018 handles score without value', () => {
    score({ name: 'binary', label: 'pass' });
    const a = onlyRecord().attributes;
    expect(a['gen_ai.evaluation.score.value']).toBeUndefined();
    expect(a['gen_ai.evaluation.score.label']).toBe('pass');
  });

  it('UT-SCO-002 parents to the active span (inline evaluation)', () => {
    const tracer = trace.getTracer('test');
    let ids: { traceId: string; spanId: string } | undefined;
    tracer.startActiveSpan('chat gpt-4o', (span) => {
      ids = span.spanContext();
      score({ name: 'relevance', value: 0.9 });
      span.end();
    });
    const r = onlyRecord();
    expect(r.spanContext?.traceId).toBe(ids!.traceId);
    expect(r.spanContext?.spanId).toBe(ids!.spanId);
    // A result on an evaluated span is span-level.
    expect(r.attributes['opensearch.gen_ai.evaluation.level']).toBe('span');
  });

  it('UT-SCO-019 has no span context when standalone', () => {
    score({ name: 'standalone', value: 0.7 });
    expect(onlyRecord().spanContext).toBeUndefined();
  });

  it('UT-SCO-033 the level defaults to span with an evaluated span, else trace, else session; an explicit level wins', () => {
    score({ name: 'stored', value: 1, traceId: TRACE_ID, spanId: SPAN_ID });
    trace.getTracer('test').startActiveSpan('active', (span) => {
      score({ name: 'inline', value: 1 });
      span.end();
    });
    score({ name: 'trace', value: 1, traceId: TRACE_ID });
    score({ name: 'session', value: 1, conversationId: 'c' });
    score({ name: 'none', value: 1 });
    score({ name: 'explicit', value: 1, traceId: TRACE_ID, spanId: SPAN_ID, level: 'tool_call' });
    const levels = getFinishedLogRecords().map((r) => r.attributes['opensearch.gen_ai.evaluation.level']);
    expect(levels).toEqual(['span', 'span', 'trace', 'session', undefined, 'tool_call']);
  });

  it('UT-SCO-020 parents to a stored span when traceId and spanId are given', () => {
    const tracer = trace.getTracer('test');
    tracer.startActiveSpan('unrelated', (span) => {
      score({ name: 'test', value: 1.0, traceId: TRACE_ID, spanId: SPAN_ID });
      span.end();
    });
    const r = onlyRecord();
    expect(r.spanContext?.traceId).toBe(TRACE_ID);
    expect(r.spanContext?.spanId).toBe(SPAN_ID);
  });

  it('UT-SCO-003 normalizes 0x-prefixed ids', () => {
    score({ name: 'test', value: 1.0, traceId: `0x${TRACE_ID}`, spanId: `0X${SPAN_ID}` });
    const r = onlyRecord();
    expect(r.spanContext?.traceId).toBe(TRACE_ID);
    expect(r.spanContext?.spanId).toBe(SPAN_ID);
  });

  it('UT-SCO-004 trace-level score: the record trace id, no span id, level=trace', () => {
    const tracer = trace.getTracer('test');
    tracer.startActiveSpan('unrelated', (span) => {
      score({ name: 'task_success', value: 1, traceId: TRACE_ID });
      span.end();
    });
    const r = onlyRecord();
    expect(r.spanContext?.traceId).toBe(TRACE_ID);
    expect(r.spanContext?.spanId).toBe('');
    expect(r.attributes['opensearch.gen_ai.evaluation.level']).toBe('trace');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('UT-SCO-021 trace-level score keeps an explicit level', () => {
    score({ name: 'session_quality', value: 1, traceId: TRACE_ID, level: 'session' });
    expect(onlyRecord().attributes['opensearch.gen_ai.evaluation.level']).toBe('session');
  });

  it('UT-SCO-005 scores at trace level, with a warning, when the spanId is invalid', () => {
    score({ name: 'task_success', value: 1, traceId: TRACE_ID, spanId: 'not-hex' });
    const r = onlyRecord();
    expect(r.spanContext?.traceId).toBe(TRACE_ID);
    expect(r.spanContext?.spanId).toBe('');
    expect(r.attributes['opensearch.gen_ai.evaluation.level']).toBe('trace');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('invalid spanId "not-hex"'));
  });

  it('UT-SCO-006 a span id without a trace id is ignored, with a warning once', () => {
    resetWarnedKeys();
    trace.getTracer('test').startActiveSpan('active', (span) => {
      score({ name: 'x', value: 1, spanId: SPAN_ID });
      score({ name: 'y', value: 1, spanId: SPAN_ID });
      span.end();
    });
    const [a, b] = getFinishedLogRecords();
    // Neither the given span id nor the active span.
    expect(a.spanContext).toBeUndefined();
    expect(b.spanContext).toBeUndefined();
    const warnings = warnSpy.mock.calls.filter((c) => String(c[0]).includes('spanId given without traceId'));
    expect(warnings).toHaveLength(1);
  });

  it('UT-SCO-007 a conversation id gives a session-level result', () => {
    score({ name: 'goal', value: 1, conversationId: 'conv-1' });
    trace.getTracer('test').startActiveSpan('active', (span) => {
      score({ name: 'inline', value: 1, conversationId: 'conv-1' });
      span.end();
    });
    score({ name: 'trace', value: 1, conversationId: 'conv-1', traceId: TRACE_ID });
    score({ name: 'explicit', value: 1, conversationId: 'conv-1', level: 'agent' as never });
    const [goal, inline, traceLevel, explicit] = getFinishedLogRecords().map((r) => r.attributes);
    expect(goal['opensearch.gen_ai.evaluation.level']).toBe('session');
    expect(goal['gen_ai.conversation.id']).toBe('conv-1');
    // An evaluated span or trace wins over the session default.
    expect(inline['opensearch.gen_ai.evaluation.level']).toBe('span');
    expect(traceLevel['opensearch.gen_ai.evaluation.level']).toBe('trace');
    expect(explicit['opensearch.gen_ai.evaluation.level']).toBe('agent');
  });

  it('UT-SCO-022 ignores an invalid traceId instead of parenting to the active span', () => {
    const tracer = trace.getTracer('test');
    tracer.startActiveSpan('unrelated', (span) => {
      score({ name: 'x', value: 1, traceId: 'not-hex' });
      span.end();
    });
    const r = onlyRecord();
    expect(r.spanContext).toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();
  });

  it('UT-SCO-034 trace ids are 1 to 32 hex digits and span ids 1 to 16 (a 0x prefix is stripped); invalid ids warn once each', () => {
    resetWarnedKeys();
    for (const traceId of ['not-hex', 'a'.repeat(33), '0x', 'zz']) score({ name: 'bad_trace', value: 1, traceId });
    for (const spanId of ['nope', 'b'.repeat(17), '0x']) score({ name: 'bad_span', value: 1, traceId: TRACE_ID, spanId });
    score({ name: 'short', value: 1, traceId: '0xABC', spanId: '0x1' });
    const records = getFinishedLogRecords();
    expect(records.slice(0, 4).every((r) => r.spanContext === undefined)).toBe(true);
    expect(records.slice(4, 7).every((r) => r.spanContext?.spanId === '')).toBe(true);
    expect([records[7].spanContext?.traceId, records[7].spanContext?.spanId]).toEqual(['0'.repeat(29) + 'abc', '0'.repeat(15) + '1']);
    const said = (what: string) => warnSpy.mock.calls.filter((c) => String(c[0]).includes(`invalid ${what}`));
    expect(said('traceId')).toHaveLength(1);
    expect(said('spanId')).toHaveLength(1);
  });

  it('UT-SCO-023 multiple scores emit multiple events', () => {
    score({ name: 'accuracy', value: 0.95 });
    score({ name: 'relevance', value: 0.8 });
    score({ name: 'fluency', value: 0.9 });
    expect(getFinishedLogRecords().map(r => r.attributes['gen_ai.evaluation.name'])).toEqual([
      'accuracy',
      'relevance',
      'fluency',
    ]);
  });

  it('UT-SCO-001 does not warn and never creates a span', () => {
    score({ name: 'x', value: 1, traceId: TRACE_ID, spanId: SPAN_ID });
    expect(warnSpy).not.toHaveBeenCalled();
    expect(getFinishedSpans()).toHaveLength(0);
  });

  it('UT-SCO-015 uses the SDK scope with no scope attributes, evaluator-named or not', () => {
    score({ name: 'a', value: 1 });
    score({ name: 'b', value: 1, evaluator: 'judge', evaluatorVersion: '2' });
    for (const r of getFinishedLogRecords()) {
      expect(r.instrumentationScope.name).toBe(SDK_SCOPE_NAME);
      expect(r.instrumentationScope.version).toBe(SDK_VERSION);
      expect(r.instrumentationScope.attributes ?? {}).toEqual({});
    }
  });

  it('UT-SCO-015 uses the SDK version, not evaluatorVersion, when no evaluator is named', () => {
    score({ name: 'a', value: 1, evaluatorVersion: '9' });
    const r = onlyRecord();
    expect(r.instrumentationScope.name).toBe(SDK_SCOPE_NAME);
    expect(r.instrumentationScope.version).toBe(SDK_VERSION);
  });
});

describe('score verdicts', () => {
  const LABEL = 'gen_ai.evaluation.score.label';
  const THRESHOLD = 'opensearch.gen_ai.evaluation.score.threshold';
  const DIRECTION = 'opensearch.gen_ai.evaluation.score.direction';

  it('UT-SCO-024 records no verdict without a rule', () => {
    score({ name: 'relevance', value: 0.9 });
    const a = onlyRecord().attributes;
    expect(a[LABEL]).toBeUndefined();
    expect(a[THRESHOLD]).toBeUndefined();
    expect(a[DIRECTION]).toBeUndefined();
  });

  it('UT-SCO-025 records an explicit pass / fail label', () => {
    score({ name: 'a', label: 'pass' });
    score({ name: 'b', label: 'fail' });
    expect(getFinishedLogRecords().map(r => r.attributes[LABEL])).toEqual(['pass', 'fail']);
  });

  it('UT-SCO-010 computes the label from threshold (maximize by default)', () => {
    score({ name: 'q', value: 4, threshold: 4 });
    score({ name: 'q', value: 3, threshold: 4 });
    const [a, b] = getFinishedLogRecords().map(r => r.attributes);
    expect(a[THRESHOLD]).toBe(4);
    expect(a[DIRECTION]).toBe('maximize');
    expect(a[LABEL]).toBe('pass');
    expect(b[LABEL]).toBe('fail');
  });

  it('UT-SCO-010 applies minimize thresholds', () => {
    score({ name: 'latency', value: 12, threshold: 12, direction: 'minimize' });
    score({ name: 'latency', value: 12.5, threshold: 12, direction: 'minimize' });
    const [a, b] = getFinishedLogRecords().map(r => r.attributes);
    expect(a[DIRECTION]).toBe('minimize');
    expect(a[LABEL]).toBe('pass');
    expect(b[LABEL]).toBe('fail');
  });

  it('UT-SCO-012 lets an explicit label win over the threshold, with a warning once per name', () => {
    resetWarnedKeys();
    score({ name: 'q', value: 1, threshold: 4, label: 'pass' });
    const a = onlyRecord().attributes;
    expect(a[LABEL]).toBe('pass');
    expect(a[THRESHOLD]).toBe(4);
    score({ name: 'q', value: 1, threshold: 4, label: 'PASS' });
    // Agreeing label and rule: no warning.
    score({ name: 'agree', value: 5, threshold: 4, label: 'pass' });
    const warnings = warnSpy.mock.calls.filter((c) => String(c[0]).includes('wins over the threshold'));
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0][0])).toContain('"q" has the "pass" label and a "fail" verdict from its threshold');
  });

  it('UT-SCO-011 the verdict wins the label; a non-verdict label moves to judge_label with a warning', () => {
    score({ name: 'q_conflict', value: 2, threshold: 4, label: 'partially_correct' });
    const a = onlyRecord().attributes;
    expect(a[LABEL]).toBe('fail');
    expect(a[JUDGE_LABEL_KEY]).toBe('partially_correct');
    expect(JUDGE_LABEL_KEY).toBe('opensearch.gen_ai.evaluation.judge_label');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/"q_conflict" has label "partially_correct"/));
  });

  it('UT-SCO-026 keeps a non-verdict label as the label when there is no verdict', () => {
    score({ name: 'q', value: 2, label: 'relevant' });
    const a = onlyRecord().attributes;
    expect(a[LABEL]).toBe('relevant');
    expect(a[JUDGE_LABEL_KEY]).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('UT-SCO-027 stores a verdict label lowercase, and it wins over the threshold', () => {
    score({ name: 'q', value: 2, threshold: 4, label: ' PASS ' });
    const a = onlyRecord().attributes;
    expect(a[LABEL]).toBe('pass');
    expect(a[JUDGE_LABEL_KEY]).toBeUndefined();
  });

  it('UT-SCO-028 records a threshold without a value but no verdict', () => {
    score({ name: 'q', threshold: 4, errorType: 'TimeoutError' });
    const a = onlyRecord().attributes;
    expect(a[THRESHOLD]).toBe(4);
    expect(a[LABEL]).toBeUndefined();
  });
});

describe('score attributes', () => {
  it('UT-SCO-008 SDK fields win and reserved keys are dropped from attributes', () => {
    score({
      name: 'relevance',
      value: 0.5,
      attributes: {
        'gen_ai.evaluation.name': 'spoofed',
        'gen_ai.evaluation.score.label': 'pass',
        'opensearch.gen_ai.evaluation.evaluator.name': 'spoofed',
        'error.type': 'Spoofed',
        'gen_ai.agent.name': 'spoofed',
        'test.case.id': 'case-1',
        team: 'search',
      },
    });
    const a = onlyRecord().attributes;
    expect(a['gen_ai.evaluation.name']).toBe('relevance');
    expect(a['gen_ai.evaluation.score.label']).toBeUndefined();
    expect(a['opensearch.gen_ai.evaluation.evaluator.name']).toBeUndefined();
    expect(a['error.type']).toBeUndefined();
    expect(a['gen_ai.agent.name']).toBeUndefined();
    expect(a['test.case.id']).toBe('case-1');
    expect(a.team).toBe('search');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/dropped attributes the SDK sets itself \("gen_ai.evaluation.name"/));
  });
});

describe('score() evaluatorDescription', () => {
  it('UT-SCO-029 is capped at 1024 characters (code points), like runDescription', () => {
    score({ name: 'rubric', value: 1, evaluatorDescription: '😀'.repeat(1500) });
    const description = onlyRecord().attributes['opensearch.gen_ai.evaluation.evaluator.description'] as string;
    expect(Array.from(description)).toHaveLength(1024);
    expect(description).toBe('😀'.repeat(1024));
    expect(onlyRecord().attributes['opensearch.gen_ai.evaluation.evaluator.description_truncated']).toBeUndefined();
  });

  it('UT-SCO-029 keeps a description within the cap as is', () => {
    score({ name: 'rubric', value: 1, evaluatorDescription: 'Checks the answer cites a source.' });
    expect(onlyRecord().attributes['opensearch.gen_ai.evaluation.evaluator.description']).toBe(
      'Checks the answer cites a source.',
    );
  });
});
