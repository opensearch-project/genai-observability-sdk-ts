// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * AGENTS.md tells coding agents how to use this SDK. These tests keep its usage section on the
 * public API: every SDK name and option it uses must exist, so a rename fails here instead of
 * misleading an agent. The public API is read from src/index.ts with the TypeScript compiler.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

const AGENTS_MD = fileURLToPath(new URL('../AGENTS.md', import.meta.url));
const INDEX = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const USAGE_HEADING = '## If you are helping someone use this SDK';

/** The SDK names the usage section uses, with the parameters and options it names for each. */
const API: Record<string, string[]> = {
  register: [
    'serviceName',
    'agentName',
    'agentVersion',
    'tracesEndpoint',
    'logsEndpoint',
    'protocol',
    'sigv4',
    'compression',
  ],
  observe: ['name', 'op'],
  withObserve: ['op'],
  'Op.INVOKE_AGENT': [],
  'Op.EXECUTE_TOOL': [],
  'Op.CHAT': [],
  enrich: ['sessionId', 'inputMessages', 'outputMessages', 'model', 'inputTokens', 'outputTokens'],
  markAgentRoot: [],
  score: [
    'name',
    'value',
    'traceId',
    'spanId',
    'conversationId',
    'evaluator',
    'evaluatorType',
    'evaluatorDescription',
    'threshold',
    'direction',
    'scoreMin',
    'scoreMax',
    'label',
    'judgeModel',
    'judgePromptName',
    'judgePromptVersion',
    'judgeTraceId',
    'timestamp',
  ],
  evaluate: ['name', 'task', 'data', 'scores', 'runName', 'runDescription', 'agentName', 'agentVersion'],
  defineScorer: [
    'name',
    'evaluatorType',
    'evaluatorDescription',
    'threshold',
    'scoreMin',
    'scoreMax',
    'judgeModel',
    'judgePromptName',
    'judgePromptVersion',
  ],
  Benchmark: ['runName', 'agentName', 'agentVersion'],
  'Benchmark.case': ['caseId', 'caseName'],
  'Benchmark.log': ['caseId', 'input', 'output', 'expected', 'scores', 'timestamp'],
  'Benchmark.close': [],
  'Benchmark.cases': [],
  EvalScore: ['name', 'errorType'],
  OpenSearchTraceRetriever: ['host', 'auth', 'queryLanguage'],
  'OpenSearchTraceRetriever.getTrace': ['traceId'],
  'OpenSearchTraceRetriever.getSession': [],
  'OpenSearchTraceRetriever.listSpans': ['traceIds', 'fromTime', 'toTime'],
  'OpenSearchTraceRetriever.listSessions': ['fromTime', 'toTime', 'excludeTestRuns'],
  'OpenSearchTraceRetriever.listRootSpans': ['agentName', 'excludeTestRuns'],
  'OpenSearchTraceRetriever.findEvaluatedTraceIds': ['traceIds', 'evaluator', 'evaluationName'],
};

/** Calls in the usage section that are not this SDK's (OpenTelemetry, Strands, JavaScript, the app). */
const EXTERNAL_CALLS = new Set(['setupTracer', 'forceFlush', 'with', 'at', 'agent']);

const CALL = /([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\(/g;

/** The usage section: from its heading to the next second-level heading. */
function usageSection(text: string): string {
  const start = text.indexOf(USAGE_HEADING);
  if (start < 0) throw new Error(`AGENTS.md has no "${USAGE_HEADING}"`);
  const end = text.indexOf('\n## ', start + USAGE_HEADING.length);
  return text.slice(start + USAGE_HEADING.length, end < 0 ? undefined : end);
}

function codeSpans(section: string): string[] {
  return [...section.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
}

/** Splits `text` at the commas outside brackets, braces, parentheses and quotes. */
function topLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let current = '';
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if ('([{'.includes(ch)) {
      depth++;
    } else if (')]}'.includes(ch)) {
      depth--;
    } else if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  return [...parts, current];
}

/** Each call in a code span, with the option names of the object literals it passes. */
function calls(span: string): Array<[string, string[]]> {
  const found: Array<[string, string[]]> = [];
  for (const match of span.matchAll(CALL)) {
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    while (i < span.length && depth > 0) {
      if (span[i] === '(') depth++;
      if (span[i] === ')') depth--;
      i++;
    }
    const options = topLevel(span.slice(start, depth > 0 ? i : i - 1))
      .map((arg) => arg.trim())
      .filter((arg) => arg.startsWith('{') && arg.endsWith('}'))
      .flatMap((arg) => topLevel(arg.slice(1, -1)))
      .flatMap((entry) => /^\s*([A-Za-z_$][\w$]*)\s*(?::|$)/.exec(entry)?.[1] ?? []);
    found.push([match[1].split('.').at(-1)!, options]);
  }
  return found;
}

/** The public API of src/index.ts: each listed name's parameter and option names. */
class PublicApi {
  private readonly checker: ts.TypeChecker;
  private readonly exports = new Map<string, ts.Symbol>();
  private readonly source: ts.SourceFile;

  constructor() {
    const program = ts.createProgram([INDEX], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    });
    this.checker = program.getTypeChecker();
    this.source = program.getSourceFile(INDEX)!;
    const module = this.checker.getSymbolAtLocation(this.source)!;
    for (const symbol of this.checker.getExportsOfModule(module)) this.exports.set(symbol.getName(), symbol);
  }

  /** The type of a dotted public name (`Benchmark.case` is the instance method), or an error. */
  typeOf(name: string): ts.Type {
    const [head, ...rest] = name.split('.');
    const exported = this.exports.get(head);
    if (!exported) throw new Error(`${head} is not exported by the SDK`);
    const symbol = exported.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(exported) : exported;
    let type =
      symbol.flags & ts.SymbolFlags.Value
        ? this.checker.getTypeOfSymbolAtLocation(symbol, this.source)
        : this.checker.getDeclaredTypeOfSymbol(symbol);
    for (const part of rest) {
      const member =
        type.getProperty(part) ??
        type.getConstructSignatures().map((s) => s.getReturnType().getProperty(part)).find(Boolean);
      if (!member) throw new Error(`${name}: ${part} not found`);
      type = this.checker.getTypeOfSymbolAtLocation(member, this.source);
    }
    return type;
  }

  /** Parameter names and the option names of object parameters; an interface's properties. */
  parameters(name: string): Set<string> {
    const type = this.typeOf(name);
    const signatures = [...type.getCallSignatures(), ...type.getConstructSignatures()];
    const names = new Set<string>();
    if (signatures.length === 0) {
      for (const p of this.checker.getPropertiesOfType(type)) names.add(p.getName());
    }
    for (const signature of signatures) {
      for (const param of signature.getParameters()) {
        names.add(param.getName());
        const paramType = this.checker.getTypeOfSymbolAtLocation(param, this.source);
        const members = paramType.isUnion() ? paramType.types : [paramType];
        for (const member of members) {
          if (!(member.flags & ts.TypeFlags.Object) && !member.isIntersection()) continue;
          for (const p of this.checker.getPropertiesOfType(member)) names.add(p.getName());
        }
      }
    }
    return names;
  }
}

/** Calls the usage section makes that are neither listed nor external, or that pass an option the SDK callee does not take. */
function unknownCalls(section: string, api: PublicApi): string[] {
  const byShort = new Map<string, string[]>();
  for (const name of Object.keys(API)) {
    const short = name.split('.').at(-1)!;
    byShort.set(short, [...(byShort.get(short) ?? []), name]);
  }
  const problems: string[] = [];
  for (const span of codeSpans(section)) {
    for (const [short, options] of calls(span)) {
      if (EXTERNAL_CALLS.has(short)) continue;
      const names = byShort.get(short);
      if (!names) {
        problems.push(`${short}() is not in the API list: \`${span}\``);
        continue;
      }
      const accepted = new Set(names.flatMap((n) => [...api.parameters(n)]));
      for (const option of options) {
        if (!accepted.has(option)) problems.push(`${short}() has no option ${option}: \`${span}\``);
      }
    }
  }
  return problems;
}

describe('AGENTS.md usage guide', () => {
  let api: PublicApi;
  let section: string;

  beforeAll(() => {
    api = new PublicApi();
    section = usageSection(readFileSync(AGENTS_MD, 'utf8'));
  }, 60_000);

  it('UT-DOC-002 each listed name is exported with its parameters and options', () => {
    for (const [name, params] of Object.entries(API)) {
      const accepted = api.parameters(name);
      const missing = params.filter((p) => !accepted.has(p));
      expect(missing, `${name} has no parameter or option ${missing.join(', ')}`).toEqual([]);
    }
  });

  it('UT-DOC-002 the usage section mentions each listed name and option', () => {
    const words = new Set(codeSpans(section).join(' ').match(/[A-Za-z_$][\w$]*/g));
    for (const [name, params] of Object.entries(API)) {
      expect(words.has(name.split('.').at(-1)!), `AGENTS.md does not mention ${name}`).toBe(true);
      for (const p of params) expect(words.has(p), `AGENTS.md does not mention ${name}'s ${p}`).toBe(true);
    }
  });

  it('UT-DOC-002 the usage section calls only listed names, with options they take', () => {
    expect(unknownCalls(section, api)).toEqual([]);
  });

  it('UT-DOC-002 a wrong name or option is caught', () => {
    const wrong = '`markAgentRooot()` and `score({ name, traceIds: x })` and `withObserve("a", { op: Op.CHAT }, fn)`';
    expect(unknownCalls(wrong, api)).toEqual([
      'markAgentRooot() is not in the API list: `markAgentRooot()`',
      'score() has no option traceIds: `score({ name, traceIds: x })`',
    ]);
    expect(() => api.typeOf('Benchmark.nothing')).toThrow('Benchmark.nothing: nothing not found');
    expect(() => api.typeOf('nothing')).toThrow('nothing is not exported by the SDK');
    expect(() => usageSection('# no usage section')).toThrow('AGENTS.md has no');
    expect(usageSection(`x\n${USAGE_HEADING}\nbody`)).toBe('\nbody');
  });
});
