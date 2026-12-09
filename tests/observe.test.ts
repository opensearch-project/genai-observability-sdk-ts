// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { observe, withObserve, Op, namedArguments, parseParams, resolveNameFromArgs } from '../src/observe.js';
import { enrich } from '../src/enrich.js';
import { getFinishedSpans, clearSpans } from './setup.js';

beforeEach(() => clearSpans());
afterEach(() => clearSpans());

describe('Op constants', () => {
  it('UT-TRC-016 has all expected operation types', () => {
    expect(Op.CHAT).toBe('chat');
    expect(Op.CREATE_AGENT).toBe('create_agent');
    expect(Op.INVOKE_AGENT).toBe('invoke_agent');
    expect(Op.EXECUTE_TOOL).toBe('execute_tool');
    expect(Op.RETRIEVAL).toBe('retrieval');
    expect(Op.EMBEDDINGS).toBe('embeddings');
    expect(Op.GENERATE_CONTENT).toBe('generate_content');
    expect(Op.TEXT_COMPLETION).toBe('text_completion');
  });
});

describe('observe - sync functions', () => {
  it('UT-TRC-002 wraps a named function and creates a span', () => {
    function greet(name: string) { return `Hello ${name}`; }
    const wrapped = observe(greet);

    const result = wrapped('world');
    expect(result).toBe('Hello world');

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('greet');
  });

  it('UT-TRC-003 captures output in span attributes', () => {
    function add(a: number, b: number) { return a + b; }
    const wrapped = observe(add);

    const result = wrapped(2, 3);
    expect(result).toBe(5);

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    const attrs = spans[0].attributes;
    expect(attrs['gen_ai.output.messages']).toBeDefined();
    expect(String(attrs['gen_ai.output.messages'])).toContain('5');
  });

  it('UT-TRC-003 captures input in span attributes', () => {
    function echo(msg: string) { return msg; }
    const wrapped = observe(echo);
    wrapped('test-input');

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    const attrs = spans[0].attributes;
    expect(attrs['gen_ai.input.messages']).toBeDefined();
    expect(String(attrs['gen_ai.input.messages'])).toContain('test-input');
  });

  it('UT-TRC-004 records errors on span', () => {
    function failing() { throw new Error('boom'); }
    const wrapped = observe(failing);

    expect(() => wrapped()).toThrow('boom');

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(SpanStatusCode.ERROR);
    expect(spans[0].events.length).toBeGreaterThanOrEqual(1);
  });

  it('UT-TRC-017 observe(fn) preserves function name', () => {
    function myFunc() { return 42; }
    const wrapped = observe(myFunc);
    expect(wrapped.name).toBe('myFunc');
  });
});

describe('observe - with options', () => {
  it('UT-TRC-018 observe(options, fn) sets custom name', () => {
    const wrapped = observe({ name: 'custom-span' }, function () { return 1; });
    wrapped();

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('custom-span');
  });

  it('UT-TRC-018 observe(options) returns a decorator', () => {
    const decorator = observe({ name: 'decorated' });
    const wrapped = decorator(function () { return 'ok'; });
    const result = wrapped();
    expect(result).toBe('ok');

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('decorated');
  });

  it('UT-TRC-019 op prefixes span name for known operations', () => {
    const wrapped = observe({ name: 'myAgent', op: Op.INVOKE_AGENT }, function () { return 'ok'; });
    wrapped();

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('invoke_agent myAgent');
  });

  it('UT-TRC-019 sets gen_ai.operation.name attribute for op', () => {
    const wrapped = observe({ name: 'myChat', op: Op.CHAT }, function () { return 'ok'; });
    wrapped();

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].attributes['gen_ai.operation.name']).toBe('chat');
  });

  it('UT-TRC-001 sets gen_ai.agent.name for non-tool ops', () => {
    const wrapped = observe({ name: 'agent1', op: Op.INVOKE_AGENT }, function () { return 'ok'; });
    wrapped();

    const spans = getFinishedSpans();
    expect(spans[0].attributes['gen_ai.agent.name']).toBe('agent1');
  });

  it('UT-TRC-020 sets gen_ai.tool.name and gen_ai.tool.type for execute_tool', () => {
    const wrapped = observe(
      { name: 'myTool', op: Op.EXECUTE_TOOL },
      function () { return 'result'; },
    );
    wrapped();

    const spans = getFinishedSpans();
    expect(spans[0].attributes['gen_ai.tool.name']).toBe('myTool');
    expect(spans[0].attributes['gen_ai.tool.type']).toBe('function');
  });

  it('UT-TRC-020 uses tool-specific input/output attribute keys for execute_tool', () => {
    const wrapped = observe(
      { name: 'tool1', op: Op.EXECUTE_TOOL },
      function (arg: string) { return `result:${arg}`; },
    );
    wrapped('input1');

    const spans = getFinishedSpans();
    const attrs = spans[0].attributes;
    expect(attrs['gen_ai.tool.call.arguments']).toBeDefined();
    expect(attrs['gen_ai.tool.call.result']).toBeDefined();
  });

  it('UT-TRC-021 respects custom SpanKind', () => {
    const wrapped = observe(
      { name: 'server', kind: SpanKind.SERVER },
      function () { return 'ok'; },
    );
    wrapped();

    const spans = getFinishedSpans();
    expect(spans[0].kind).toBe(SpanKind.SERVER);
  });
});

describe('observe - async functions', () => {
  it('UT-TRC-022 wraps async function and creates span', async () => {
    async function asyncGreet(name: string) { return `Hello ${name}`; }
    const wrapped = observe(asyncGreet);

    const result = await wrapped('async');
    expect(result).toBe('Hello async');

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('asyncGreet');
  });

  it('UT-TRC-004 records async errors on span', async () => {
    async function asyncFail() { throw new Error('async-boom'); }
    const wrapped = observe(asyncFail);

    await expect(wrapped()).rejects.toThrow('async-boom');

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(SpanStatusCode.ERROR);
  });

  it('UT-TRC-022 captures async output', async () => {
    async function asyncCompute() { return { value: 42 }; }
    const wrapped = observe(asyncCompute);

    const result = await wrapped();
    expect(result).toEqual({ value: 42 });

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    const output = spans[0].attributes['gen_ai.output.messages'];
    expect(output).toBeDefined();
    expect(String(output)).toContain('42');
  });
});

describe('observe - generators', () => {
  it('UT-TRC-005 wraps sync generator and collects output', () => {
    function* genNumbers() {
      yield 1;
      yield 2;
      yield 3;
    }
    const wrapped = observe(genNumbers);
    const gen = wrapped();

    const values: number[] = [];
    for (const v of gen) {
      values.push(v);
    }
    expect(values).toEqual([1, 2, 3]);

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    const output = spans[0].attributes['gen_ai.output.messages'];
    expect(output).toBeDefined();
    expect(String(output)).toContain('[1,2,3]');
  });

  it('UT-TRC-005 wraps async generator and collects output', async () => {
    async function* asyncGen() {
      yield 'a';
      yield 'b';
    }
    const wrapped = observe(asyncGen);
    const gen = wrapped();

    const values: string[] = [];
    for await (const v of gen) {
      values.push(v);
    }
    expect(values).toEqual(['a', 'b']);

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    const output = spans[0].attributes['gen_ai.output.messages'];
    expect(output).toBeDefined();
  });

  it('UT-TRC-023 records error on generator throw', () => {
    function* genError() {
      yield 1;
      throw new Error('gen-boom');
    }
    const wrapped = observe(genError);
    const gen = wrapped();

    expect(gen.next()).toEqual({ value: 1, done: false });
    expect(() => gen.next()).toThrow('gen-boom');

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(SpanStatusCode.ERROR);
  });
});

describe('observe - nameFrom', () => {
  it('UT-TRC-009 resolves name from function argument', () => {
    function processAgent(agentName: string, data: number) { return data; }
    const wrapped = observe({ nameFrom: 'agentName', op: Op.INVOKE_AGENT }, processAgent);

    wrapped('myDynamicAgent', 42);

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('invoke_agent myDynamicAgent');
    expect(spans[0].attributes['gen_ai.agent.name']).toBe('myDynamicAgent');
  });

  it('UT-TRC-009 reads a getter of a class instance first argument', () => {
    class Req { get agentName() { return 'planner'; } }
    const wrapped = observe({ name: 'fallback', nameFrom: 'agentName', op: Op.INVOKE_AGENT }, (_req: Req) => 1);
    wrapped(new Req());
    expect(getFinishedSpans()[0].name).toBe('invoke_agent planner');
  });

  it('UT-TRC-010 ignores Object.prototype keys of an object first argument', () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.polluted = 'evil';
    try {
      const wrapped = observe({ name: 'fallback', nameFrom: 'polluted', op: Op.INVOKE_AGENT }, (_o: object) => 1);
      wrapped({});
      expect(getFinishedSpans()[0].name).toBe('invoke_agent fallback');
    } finally {
      delete proto.polluted;
    }
  });

  it('UT-TRC-010 falls back to static name if nameFrom param not found', () => {
    function processAgent(agentName: string) { return agentName; }
    const wrapped = observe({ name: 'fallback', nameFrom: 'missing', op: Op.CHAT }, processAgent);

    wrapped('test');

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('chat fallback');
  });
});

describe('observe - parent-child spans', () => {
  it('UT-TRC-025 creates nested spans', () => {
    const inner = observe({ name: 'child' }, function () { return 'inner'; });
    const outer = observe({ name: 'parent' }, function () { return inner(); });

    outer();

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(2);

    const childSpan = spans.find(s => s.name === 'child')!;
    const parentSpan = spans.find(s => s.name === 'parent')!;
    expect(childSpan).toBeDefined();
    expect(parentSpan).toBeDefined();
    expect(childSpan.parentSpanContext?.spanId).toBe(parentSpan.spanContext().spanId);
  });
});

describe('observe - edge cases', () => {
  it('UT-TRC-026 handles function returning null', () => {
    const wrapped = observe(function nullFn() { return null; });
    const result = wrapped();
    expect(result).toBeNull();

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    // null output should not be recorded
    expect(spans[0].attributes['gen_ai.output.messages']).toBeUndefined();
  });

  it('UT-TRC-026 handles function returning undefined', () => {
    const wrapped = observe(function voidFn() { /* no return */ });
    const result = wrapped();
    expect(result).toBeUndefined();

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
  });

  it('UT-TRC-026 handles function with no arguments', () => {
    const wrapped = observe(function noArgs() { return 'ok'; });
    const result = wrapped();
    expect(result).toBe('ok');

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
  });

  it('UT-TRC-019 no op means no prefix on span name', () => {
    const wrapped = observe({ name: 'plain' }, function () { return 'ok'; });
    wrapped();

    const spans = getFinishedSpans();
    expect(spans[0].name).toBe('plain');
  });

  it('UT-TRC-017 preserves this context', () => {
    const obj = {
      value: 42,
      method: observe(function method(this: { value: number }) {
        return this.value;
      }),
    };
    const result = obj.method();
    expect(result).toBe(42);
  });
});

describe('withObserve', () => {
  it('UT-TRC-027 creates a span around sync callback', () => {
    const result = withObserve('my-block', (span) => {
      expect(span).toBeDefined();
      return 42;
    });
    expect(result).toBe(42);

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('my-block');
  });

  it('UT-TRC-027 creates a span around async callback', async () => {
    const result = await withObserve('async-block', async (span) => {
      expect(span).toBeDefined();
      return 'async-result';
    });
    expect(result).toBe('async-result');

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('async-block');
  });

  it('UT-TRC-006 records error on sync throw', () => {
    expect(() =>
      withObserve('error-block', () => {
        throw new Error('block-boom');
      }),
    ).toThrow('block-boom');

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(SpanStatusCode.ERROR);
  });

  it('UT-TRC-006 records error on async rejection', async () => {
    await expect(
      withObserve('async-error', async () => {
        throw new Error('async-block-boom');
      }),
    ).rejects.toThrow('async-block-boom');

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(SpanStatusCode.ERROR);
  });

  it('UT-TRC-019 accepts options with op', () => {
    withObserve('myAgent', { op: Op.INVOKE_AGENT }, (_span) => {
      return 'ok';
    });

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('invoke_agent myAgent');
    expect(spans[0].attributes['gen_ai.operation.name']).toBe('invoke_agent');
  });

  it('UT-TRC-021 accepts options with custom kind', () => {
    withObserve('server-block', { kind: SpanKind.SERVER }, (_span) => {
      return 'ok';
    });

    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].kind).toBe(SpanKind.SERVER);
  });
});

describe('observe - keeps output set inside the function', () => {
  const text = (role: string, content: string) => [{ role, parts: [{ type: 'text', content }] }];

  it('UT-TRC-028 keeps gen_ai.output.messages set by enrich() (sync)', () => {
    const agent = observe({ name: 'agent', op: Op.INVOKE_AGENT }, function agent(q: string) {
      enrich({ outputMessages: text('assistant', `answer to ${q}`) });
      return 'raw return value';
    });
    expect(agent('q1')).toBe('raw return value');
    const out = String(getFinishedSpans()[0].attributes['gen_ai.output.messages']);
    expect(JSON.parse(out)).toEqual(text('assistant', 'answer to q1'));
  });

  it('UT-TRC-028 keeps gen_ai.output.messages set by enrich() (async)', async () => {
    const agent = observe({ name: 'agent', op: Op.INVOKE_AGENT }, async (q: string) => {
      await Promise.resolve();
      enrich({ outputMessages: text('assistant', `async ${q}`) });
      return 'raw';
    });
    await agent('q2');
    const out = String(getFinishedSpans()[0].attributes['gen_ai.output.messages']);
    expect(JSON.parse(out)).toEqual(text('assistant', 'async q2'));
  });

  it('UT-TRC-003 records the return value when nothing was set', () => {
    observe({ name: 'agent', op: Op.INVOKE_AGENT }, () => 'sunny, 22C')();
    expect(getFinishedSpans()[0].attributes['gen_ai.output.messages']).toBe('"sunny, 22C"');
  });

  it('UT-TRC-028 keeps a tool result set inside the tool', () => {
    const tool = observe({ name: 't', op: Op.EXECUTE_TOOL }, function t(city: string) {
      trace.getActiveSpan()!.setAttribute('gen_ai.tool.call.result', 'custom');
      return { city };
    });
    tool('Paris');
    expect(getFinishedSpans()[0].attributes['gen_ai.tool.call.result']).toBe('custom');
  });

  it('UT-TRC-028 withObserve() keeps enrich() output and does not auto-record', () => {
    withObserve('agent', { op: Op.INVOKE_AGENT }, () => {
      enrich({ outputMessages: text('assistant', 'kept') });
      return 'raw';
    });
    const out = String(getFinishedSpans()[0].attributes['gen_ai.output.messages']);
    expect(JSON.parse(out)).toEqual(text('assistant', 'kept'));
  });
});

// Sources exactly as tsx 4.23 (esbuild) compiles these TypeScript functions, captured with
// `tsx probe.ts` printing String(fn). Rebuilt with `new Function` so the SDK sees that text.
const TSX_COMPILED = {
  oneParam: 'city=>({city,temp:22})', // (city: string) => ({ city, temp: 22 })
  asyncOne: 'async city=>({city})', // async (city: string) => ({ city })
  defaults: '(city="Paris",units={c:true})=>`${city}${units}`',
  destructured: '({city,units},[first])=>city+units+first',
  rest: '(first,...others)=>[first,...others]',
  twoParams: '(a,b)=>a+b',
};
const compiled = (src: string) => new Function(`return (${src});`)() as (...a: unknown[]) => unknown;

describe('argument names', () => {
  it('UT-TRC-029 one-parameter arrow without parentheses (tsx/esbuild output)', () => {
    const fn = compiled(TSX_COMPILED.oneParam);
    expect(String(fn)).toBe('city=>({city,temp:22})');
    expect(namedArguments(fn, ['Paris'])).toEqual({ city: 'Paris' });
  });

  it('UT-TRC-003 records {"city":"Paris"} as tool arguments for a tsx-compiled arrow tool', () => {
    const tool = observe({ name: 'get_weather', op: Op.EXECUTE_TOOL }, compiled(TSX_COMPILED.oneParam));
    tool('Paris');
    expect(getFinishedSpans()[0].attributes['gen_ai.tool.call.arguments']).toBe('{"city":"Paris"}');
  });

  it('UT-TRC-029 async arrow without parentheses', () => {
    expect(namedArguments(compiled(TSX_COMPILED.asyncOne), ['Rome'])).toEqual({ city: 'Rome' });
    expect(namedArguments(async (x: number) => x, [1])).toEqual({ x: 1 });
  });

  it('UT-TRC-029 default parameters, including ones with parentheses and commas', () => {
    expect(namedArguments(compiled(TSX_COMPILED.defaults), ['Oslo', 'f'])).toEqual({
      city: 'Oslo',
      units: 'f',
    });
    const fn = compiled('(a = Math.max(1, 2), b = ")", c = [1, 2]) => a');
    expect(parseParams(fn)).toEqual([
      { name: 'a', rest: false },
      { name: 'b', rest: false },
      { name: 'c', rest: false },
    ]);
  });

  it('UT-TRC-029 destructured parameters fall back to positional names', () => {
    const fn = compiled(TSX_COMPILED.destructured);
    expect(namedArguments(fn, [{ city: 'Lima', units: 'c' }, ['x']])).toEqual({
      arg0: { city: 'Lima', units: 'c' },
      arg1: ['x'],
    });
  });

  it('UT-TRC-029 rest parameter collects the remaining arguments', () => {
    expect(namedArguments(compiled(TSX_COMPILED.rest), [1, 2, 3])).toEqual({ first: 1, others: [2, 3] });
  });

  it('UT-TRC-029 plain parameter lists, function expressions and methods', () => {
    expect(namedArguments(compiled(TSX_COMPILED.twoParams), [1, 2])).toEqual({ a: 1, b: 2 });
    expect(namedArguments(function add(a: number, b: number) { return a + b; }, [1, 2])).toEqual({ a: 1, b: 2 });
    const obj = { greet(name: string) { return name; } };
    expect(namedArguments(obj.greet, ['Ann'])).toEqual({ name: 'Ann' });
    expect(namedArguments(compiled('async function f(x, /* c, d */ y) { return (x); }'), [1, 2])).toEqual({ x: 1, y: 2 });
  });

  it('UT-TRC-029 extra arguments get positional names', () => {
    expect(namedArguments(compiled('(a) => a'), [1, 2])).toEqual({ a: 1, arg1: 2 });
    expect(namedArguments(compiled('() => 1'), ['x'])).toEqual({ arg0: 'x' });
  });

  it('UT-TRC-029 non-ASCII parameter names', () => {
    expect(namedArguments(compiled('(café, naïve) => café'), [1, 2])).toEqual({ café: 1, naïve: 2 });
    // A bare arrow: the parameter, not the call in the body.
    expect(parseParams(compiled('é => fetch(url, opts)'))).toEqual([{ name: 'é', rest: false }]);
    expect(namedArguments(compiled('async ünits => ünits'), ['c'])).toEqual({ ünits: 'c' });
  });

  it('UT-TRC-029 unparseable sources (native, bound) fall back to positional names', () => {
    expect(parseParams(Math.max)).toBeUndefined();
    const bound = function f(a: number) { return a; }.bind(null);
    expect(parseParams(bound)).toBeUndefined();
    expect(namedArguments(bound, [5, 6])).toEqual({ arg0: 5, arg1: 6 });
  });

  it('UT-TRC-029 never produces keys with brackets or braces', () => {
    for (const src of Object.values(TSX_COMPILED)) {
      const keys = Object.keys(namedArguments(compiled(src), [1, 2, 3]));
      for (const k of keys) expect(k).toMatch(/^[A-Za-z_$][\w$]*$/);
    }
  });
});

describe('gen_ai.agent.name only for agent operations', () => {
  for (const op of [Op.INVOKE_AGENT, Op.CREATE_AGENT]) {
    it(`UT-TRC-001 ${op} names the agent`, () => {
      withObserve('planner', { op }, () => 'ok');
      expect(getFinishedSpans()[0].attributes['gen_ai.agent.name']).toBe('planner');
    });
  }

  for (const op of [Op.CHAT, Op.RETRIEVAL, Op.EMBEDDINGS, Op.GENERATE_CONTENT, Op.TEXT_COMPLETION]) {
    it(`UT-TRC-011 ${op} does not (withObserve and observe)`, () => {
      withObserve('judge', { op }, () => 'ok');
      observe({ name: 'judge2', op }, () => 'ok')();
      for (const span of getFinishedSpans()) {
        expect(span.attributes['gen_ai.operation.name']).toBe(op);
        expect(span.attributes['gen_ai.agent.name']).toBeUndefined();
      }
    });
  }

  it('UT-TRC-011 execute_tool names the tool, not an agent', () => {
    withObserve('lookup', { op: Op.EXECUTE_TOOL }, () => 'ok');
    const attrs = getFinishedSpans()[0].attributes;
    expect(attrs['gen_ai.tool.name']).toBe('lookup');
    expect(attrs['gen_ai.agent.name']).toBeUndefined();
  });

  it('UT-TRC-011 no op sets no GenAI attributes, as in Python', () => {
    withObserve('plain', () => 'ok');
    observe(function plainFn() { return 'ok'; })();
    for (const span of getFinishedSpans()) {
      expect(span.attributes['gen_ai.agent.name']).toBeUndefined();
      expect(span.attributes['gen_ai.operation.name']).toBeUndefined();
    }
  });

  it('UT-TRC-011 keeps an agent name set explicitly on a chat span', () => {
    withObserve('judge', { op: Op.CHAT }, (span) => {
      span.setAttribute('gen_ai.agent.name', 'judge_agent');
    });
    expect(getFinishedSpans()[0].attributes['gen_ai.agent.name']).toBe('judge_agent');
  });
});

describe('argument keys (review follow-ups)', () => {
  it('UT-TRC-029 a parameter named like an Object.prototype member keeps its name', () => {
    for (const name of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
      expect(namedArguments(compiled(`function f(${name}) { return 1; }`), [1])).toEqual({ [name]: 1 });
    }
  });

  it('UT-TRC-029 a positional key never overwrites a declared parameter', () => {
    const fn = compiled('function f(arg1, { x }) { return x; }');
    expect(namedArguments(fn, [1, { x: 2 }])).toEqual({ arg1: 1, _arg1: { x: 2 } });
  });
});

describe('observe - nameFrom uses the parsed parameters', () => {
  it('UT-TRC-009 one-parameter arrow without parentheses', () => {
    const wrapped = observe({ nameFrom: 'city', op: Op.INVOKE_AGENT }, compiled(TSX_COMPILED.oneParam));
    wrapped('Paris');
    const span = getFinishedSpans()[0];
    expect(span.name).toBe('invoke_agent Paris');
    expect(span.attributes['gen_ai.agent.name']).toBe('Paris');
  });

  it('UT-TRC-009 default values with parentheses and commas', () => {
    const wrapped = observe(
      { nameFrom: 'name', op: Op.INVOKE_AGENT },
      compiled('function (a = Math.max(1, 2), name) { return name; }'),
    );
    wrapped(1, 'planner');
    expect(getFinishedSpans()[0].name).toBe('invoke_agent planner');
  });

  it('UT-TRC-029 parses the source once per wrapped function, not per call', () => {
    const fn = compiled('(agent, q) => q');
    const spy = vi.spyOn(Function.prototype, 'toString');
    try {
      const wrapped = observe({ nameFrom: 'agent', op: Op.INVOKE_AGENT }, fn);
      const after = spy.mock.calls.length;
      wrapped('a', 1);
      wrapped('b', 2);
      wrapped('c', 3);
      expect(spy.mock.calls.length).toBe(after);
    } finally {
      spy.mockRestore();
    }
    expect(getFinishedSpans().map((s) => s.name)).toEqual([
      'invoke_agent a',
      'invoke_agent b',
      'invoke_agent c',
    ]);
  });
});

describe('observe - generator wrappers: return, throw, errors and nameFrom', () => {
  it('UT-TRC-024 ends the span with the collected output when a sync generator is returned early', () => {
    const wrapped = observe(function* letters() { yield 'a'; yield 'b'; });
    const gen = wrapped();
    expect(gen.next()).toEqual({ value: 'a', done: false });
    expect(gen.return('stop')).toEqual({ value: 'stop', done: true });
    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].attributes['gen_ai.output.messages']).toBe('["a"]');
    expect(spans[0].status.code).toBe(SpanStatusCode.UNSET);
  });

  it('UT-TRC-023 records the error passed to a sync generator throw()', () => {
    const wrapped = observe(function* waits() { yield 1; yield 2; });
    const gen = wrapped();
    gen.next();
    expect(() => gen.throw(new Error('injected'))).toThrow('injected');
    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status).toEqual({ code: SpanStatusCode.ERROR, message: 'Error: injected' });
    expect(spans[0].events.map(e => e.name)).toContain('exception');
  });

  it('UT-TRC-010 names a sync generator span from nameFrom, falling back to the function name', () => {
    const wrapped = observe({ nameFrom: 'topic', op: Op.INVOKE_AGENT }, function* gen(topic: unknown) { yield topic; });
    expect([...wrapped('weather')]).toEqual(['weather']);
    expect([...wrapped(7)]).toEqual([7]);
    expect(getFinishedSpans().map(s => s.name)).toEqual(['invoke_agent weather', 'invoke_agent gen']);
  });

  it('UT-TRC-023 records an async generator failure and rethrows it', async () => {
    const wrapped = observe(async function* failing() { yield 1; throw new Error('async-gen-boom'); });
    const gen = wrapped();
    expect(await gen.next()).toEqual({ value: 1, done: false });
    await expect(gen.next()).rejects.toThrow('async-gen-boom');
    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status).toEqual({ code: SpanStatusCode.ERROR, message: 'Error: async-gen-boom' });
  });

  it('UT-TRC-024 ends the span with the collected output when an async generator is returned early', async () => {
    const wrapped = observe(async function* letters() { yield 'x'; yield 'y'; });
    const gen = wrapped();
    await gen.next();
    expect(await gen.return('done')).toEqual({ value: 'done', done: true });
    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].attributes['gen_ai.output.messages']).toBe('["x"]');
  });

  it('UT-TRC-023 records the error passed to an async generator throw()', async () => {
    const wrapped = observe(async function* waits() { yield 1; yield 2; });
    const gen = wrapped();
    await gen.next();
    await expect(gen.throw(new Error('async-injected'))).rejects.toThrow('async-injected');
    const spans = getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(SpanStatusCode.ERROR);
  });

  it('UT-TRC-010 names an async generator span from nameFrom, falling back to the function name', async () => {
    const wrapped = observe({ nameFrom: 'topic' }, async function* agen(topic: unknown) { yield topic; });
    for await (const _ of wrapped('news')) { /* drain */ }
    for await (const _ of wrapped(null)) { /* drain */ }
    expect(getFinishedSpans().map(s => s.name)).toEqual(['news', 'agen']);
  });
});

describe('observe - recorded values', () => {
  it('UT-TRC-007 truncates a long input or output to the attribute limit', () => {
    const wrapped = observe(function echo(text: string) { return text; });
    wrapped('x'.repeat(20_000));
    const attrs = getFinishedSpans()[0].attributes;
    for (const key of ['gen_ai.input.messages', 'gen_ai.output.messages']) {
      const value = String(attrs[key]);
      expect(value).toHaveLength(10_000);
      expect(value.endsWith('...(truncated)')).toBe(true);
    }
  });

  it('UT-TRC-008 skips a value JSON cannot serialize, and writes a bigint as its digits', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    observe(function loop(_input: unknown) { return circular; })(circular);
    observe(function fn() { return () => 1; })();
    observe(function big(n: bigint) { return { n }; })(12345678901234567890n);
    const [loop, fn, big] = getFinishedSpans();
    expect(loop.attributes['gen_ai.output.messages']).toBeUndefined();
    expect(loop.attributes['gen_ai.input.messages']).toBeUndefined();
    expect(fn.attributes['gen_ai.output.messages']).toBeUndefined();
    expect(big.attributes['gen_ai.output.messages']).toBe('{"n":"12345678901234567890"}');
    expect(big.attributes['gen_ai.input.messages']).toBe('{"n":"12345678901234567890"}');
  });

  it('UT-TRC-029 keys arguments by position for a function whose source cannot be read', () => {
    function target(a: number, b: number) { return a + b; }
    const wrapped = observe({ name: 'bound' }, target.bind(null));
    expect(wrapped(1, 2)).toBe(3);
    expect(getFinishedSpans()[0].attributes['gen_ai.input.messages']).toBe('{"arg0":1,"arg1":2}');
  });

  it('UT-TRC-002 names a span "anonymous" when the function has no name property value', () => {
    const fn = (): string => 'ok';
    Object.defineProperty(fn, 'name', { value: undefined });
    observe(fn)();
    expect(getFinishedSpans()[0].name).toBe('anonymous');
  });

  it('UT-TRC-036 an anonymous function, or an empty name option, gives the entity name "anonymous"', () => {
    observe(() => 'inline')();
    observe({ name: '' }, () => 'empty')();
    observe({ name: '', op: Op.EXECUTE_TOOL }, () => 'tool')();
    const named = observe({ name: '' }, function lookup() {
      return 'named';
    });
    named();
    expect(getFinishedSpans().map((s) => s.name)).toEqual(['anonymous', 'anonymous', 'execute_tool anonymous', 'lookup']);
  });

  it('UT-TRC-008 still runs the function and records its output when recording the input fails', () => {
    const real = trace.getTracer('real');
    const tracer = {
      startActiveSpan: (name: string, options: unknown, fn: (span: unknown) => unknown) =>
        real.startActiveSpan(name, options as never, (span) => {
          const setAttribute = span.setAttribute.bind(span);
          span.setAttribute = (key: string, value: never) => {
            if (key === 'gen_ai.input.messages') throw new Error('exporter-side failure');
            return setAttribute(key, value);
          };
          return fn(span);
        }),
    };
    const spy = vi.spyOn(trace, 'getTracer').mockReturnValue(tracer as never);
    try {
      expect(observe(function shout(text: string) { return text.toUpperCase(); })('hi')).toBe('HI');
    } finally {
      spy.mockRestore();
    }
    const attrs = getFinishedSpans()[0].attributes;
    expect(attrs['gen_ai.input.messages']).toBeUndefined();
    expect(attrs['gen_ai.output.messages']).toBe('"HI"');
  });
});

describe('parseParams - sources the tokenizer must handle', () => {
  it('UT-TRC-029 skips an escaped quote inside a string default value', () => {
    const fn = new Function('a = "x\\")"', 'b', 'return a;') as (...args: unknown[]) => unknown;
    expect(parseParams(fn)).toEqual([{ name: 'a', rest: false }, { name: 'b', rest: false }]);
  });

  it('UT-TRC-029 skips a line comment inside the parameter list', () => {
    const fn = new Function('a // first, (not a param)\n', 'b', 'return a;') as (...args: unknown[]) => unknown;
    expect(parseParams(fn)).toEqual([{ name: 'a', rest: false }, { name: 'b', rest: false }]);
  });

  it('UT-TRC-029 gives up on a regex default that looks like an unclosed block comment', () => {
    const fn = new Function('a = /[/*]/', 'return a;') as (...args: unknown[]) => unknown;
    expect(parseParams(fn)).toBeUndefined();
    expect(namedArguments(fn, [1])).toEqual({ arg0: 1 });
  });

  it('UT-TRC-029 gives up on a regex default whose closing bracket ends the list', () => {
    const fn = new Function('a = /\\]/', 'return a;') as (...args: unknown[]) => unknown;
    expect(parseParams(fn)).toBeUndefined();
  });

  it('UT-TRC-029 gives up on a list that is never closed', () => {
    const fn = new Function('a = /[(]/', 'return a;') as (...args: unknown[]) => unknown;
    expect(parseParams(fn)).toBeUndefined();
  });

  it('UT-TRC-029 returns undefined for a value whose source cannot be read, or a class without a constructor', () => {
    expect(parseParams({} as unknown as () => void)).toBeUndefined();
    expect(parseParams(class Empty {} as unknown as () => void)).toBeUndefined();
  });

  it('UT-TRC-029 keys a destructured rest parameter by position', () => {
    function collect(...[first, second]: unknown[]) { return [first, second]; }
    expect(namedArguments(collect, [1, 2])).toEqual({ arg0: [1, 2] });
  });
});

describe('resolveNameFromArgs', () => {
  it('UT-TRC-029 reads an object first argument when no parameters were parsed', () => {
    expect(resolveNameFromArgs('topic', [{ topic: 'sports' }], undefined)).toBe('sports');
  });

  it('UT-TRC-029 ignores a named argument that is not a string', () => {
    expect(resolveNameFromArgs('topic', [42], [{ name: 'topic', rest: false }])).toBeUndefined();
  });
});
