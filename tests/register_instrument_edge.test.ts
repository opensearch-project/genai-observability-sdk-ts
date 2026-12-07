// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// No tests/setup.ts. Own file: instrumentations are process-wide, so each test loads a fresh
// register module (vi.resetModules) to start with no instrumentation loaded or failed.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { BasicTracerProvider } from '../src/provider.js';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import type { AutoInstrumentationSpec } from '../src/register.js';

const EDGE = new URL('./fixtures/edge-instrumentations.mjs', import.meta.url).href;
const THROWS_NON_ERROR = new URL('./fixtures/throws-non-error-instrumentation.mjs', import.meta.url).href;

interface EdgeState {
  instances: Array<{ disable(): void }>;
  enableCalls: number;
}
const edgeState = (): EdgeState => (globalThis as unknown as { __edgeInstrumentations: EdgeState }).__edgeInstrumentations;
const spec = (packageName: string, exportName: string): AutoInstrumentationSpec => ({ packageName, exportName, supported: '*' });

let provider: BasicTracerProvider | undefined;
let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;

async function freshRegister() {
  vi.resetModules();
  const mod = await import('../src/register.js');
  provider = await mod.register({ exporter: new InMemorySpanExporter(), logs: false, setGlobal: false, autoInstrument: false });
  return { ...mod, provider };
}

const warnings = () => warn.mock.calls.map((c) => String(c[0]));
const errors = () => error.mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  await provider?.shutdown();
  provider = undefined;
  vi.doUnmock('@opentelemetry/instrumentation-openai');
  vi.doUnmock('@opentelemetry/instrumentation-aws-sdk');
  vi.restoreAllMocks();
});

describe('autoInstrument() with thrown values that are not Errors', () => {
  it('UT-AUTO-006 logs an error with the value when the package throws one at import', async () => {
    const { autoInstrument, provider: p } = await freshRegister();
    expect(await autoInstrument(p, [spec(THROWS_NON_ERROR, 'X')])).toEqual([]);
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toContain('instrumentation module exploded');
    expect(warnings()).toEqual([]);
  });

  it('UT-AUTO-006 logs an error with the value when the constructor throws one', async () => {
    const { autoInstrument, provider: p } = await freshRegister();
    expect(await autoInstrument(p, [spec(EDGE, 'CtorThrowsNonError')])).toEqual([]);
    expect(errors()[0]).toContain('cannot construct');
  });

  it('UT-AUTO-006 logs an error with the value when setTracerProvider() throws one', async () => {
    const { autoInstrument, provider: p } = await freshRegister();
    expect(await autoInstrument(p, [spec(EDGE, 'ProviderThrowsNonError')])).toEqual([]);
    expect(errors()[0]).toContain('failed to instrument: provider rejected');
  });
});

describe('autoInstrument()', () => {
  it('UT-AUTO-009 logs one error for a package that fails to load in two concurrent calls', async () => {
    const { autoInstrument, provider: p } = await freshRegister();
    const results = await Promise.all([
      autoInstrument(p, [spec(THROWS_NON_ERROR, 'X')]),
      autoInstrument(p, [spec(THROWS_NON_ERROR, 'X')]),
    ]);
    expect(results).toEqual([[], []]);
    expect(errors()).toHaveLength(1);
  });

  it('UT-AUTO-009 logs one error for a package that fails to instrument in two concurrent calls', async () => {
    const { autoInstrument, provider: p } = await freshRegister();
    const results = await Promise.all([
      autoInstrument(p, [spec(EDGE, 'ProviderThrowsNonError')]),
      autoInstrument(p, [spec(EDGE, 'ProviderThrowsNonError')]),
    ]);
    expect(results).toEqual([[], []]);
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toContain('failed to instrument');
  });

  it('UT-AUTO-004 does not enable an instrumentation that is already enabled', async () => {
    const { autoInstrument, provider: p } = await freshRegister();
    const before = edgeState()?.enableCalls ?? 0;
    expect(await autoInstrument(p, [spec(EDGE, 'AlreadyEnabled')])).toEqual([EDGE]);
    expect(edgeState().enableCalls).toBe(before);
  });
});

describe('autoInstrument() leaves functions wrapped by another instrumentation alone', () => {
  it('UT-AUTO-010 wraps only its own targets, warns once, and unwraps only its own wraps', async () => {
    const { autoInstrument, provider: p } = await freshRegister();
    const { targets } = (await import(/* @vite-ignore */ EDGE)) as {
      targets: Record<'foreignA' | 'foreignB' | 'plain', { create: () => string }>;
    };
    const foreign = targets.foreignA.create;
    expect(await autoInstrument(p, [spec(EDGE, 'WrapsTargets')])).toEqual([EDGE]);
    expect(targets.foreignA.create).toBe(foreign);
    expect(targets.foreignB.create).toBe(foreign);
    expect(targets.plain.create()).toBe('wrapped plain');
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('create() already instrumented');
    expect(warnings()[0]).toContain('Pass autoInstrument: false to silence');

    edgeState().instances.at(-1)!.disable();
    expect(targets.foreignA.create).toBe(foreign);
    expect(targets.plain.create()).toBe('plain');
  });

  it.each([
    ['@opentelemetry/instrumentation-openai', 'OpenAIInstrumentation', 'autoInstrument: { openai: false }'],
    ['@opentelemetry/instrumentation-aws-sdk', 'AwsInstrumentation', 'autoInstrument: { awsSdk: false }'],
  ])('UT-AUTO-010 names the option that turns %s off', async (packageName, exportName, option) => {
    const { WrapsTargets } = (await import(/* @vite-ignore */ EDGE)) as { WrapsTargets: new () => unknown };
    vi.doMock(packageName, () => ({ [exportName]: WrapsTargets }));
    const { autoInstrument, provider: p } = await freshRegister();
    expect(await autoInstrument(p, [spec(packageName, exportName)])).toEqual([packageName]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(`Pass ${option} to silence`);
  });
});

describe('register() guards itself against auto-instrumentation failures', () => {
  it.each([
    ['an Error', new Error('export getter failed'), 'export getter failed'],
    ['a value that is not an Error', 'export getter failed (string)', 'export getter failed (string)'],
  ])('UT-AUTO-006 resolves and logs an error when loading throws %s', async (_kind, thrown, message) => {
    // A module whose default export throws on access: loadInstrumentation does not guard that read.
    vi.doMock('@opentelemetry/instrumentation-openai', () => ({
      OpenAIInstrumentation: undefined,
      default: {
        get OpenAIInstrumentation() {
          throw thrown;
        },
      },
    }));
    vi.resetModules();
    const { register } = await import('../src/register.js');
    provider = await register({ exporter: new InMemorySpanExporter(), logs: false, setGlobal: false });
    expect(provider).toBeDefined();
    expect(errors()).toEqual([
      `[opensearch-genai-observability-sdk-ts] register(): auto-instrumentation failed and was skipped: ${message}`,
    ]);
  });
});
