// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// No tests/setup.ts. Own file: instrumentations are process-wide.
import { describe, it, expect, afterEach } from 'vitest';
import type { BasicTracerProvider } from '../src/provider.js';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import {
  register,
  instrumentationsFor,
  isNotInstalled,
  OPENAI_INSTRUMENTATION,
  AWS_SDK_INSTRUMENTATION,
  type RegisterOptions,
} from '../src/register.js';

let provider: BasicTracerProvider | undefined;

afterEach(async () => {
  await provider?.shutdown();
  provider = undefined;
});

describe('register({ autoInstrument }) values from JS callers', () => {
  it('UT-AUTO-012 undefined is the default (OpenAI on), true too', () => {
    expect(instrumentationsFor(undefined)).toEqual([OPENAI_INSTRUMENTATION]);
    expect(instrumentationsFor(true)).toEqual([OPENAI_INSTRUMENTATION]);
  });

  it('UT-AUTO-012 any other falsy value turns all off, as on main', () => {
    for (const off of [false, null, 0, '', Number.NaN]) {
      expect(instrumentationsFor(off as RegisterOptions['autoInstrument'])).toEqual([]);
    }
  });

  it('UT-AUTO-012 an object is the option object', () => {
    expect(instrumentationsFor({})).toEqual([OPENAI_INSTRUMENTATION]);
    expect(instrumentationsFor({ openai: false, awsSdk: true })).toEqual([AWS_SDK_INSTRUMENTATION]);
  });

  it('UT-AUTO-012 any other truthy value is the default and never crashes', () => {
    for (const on of [1, 'yes']) {
      expect(instrumentationsFor(on as RegisterOptions['autoInstrument'])).toEqual([OPENAI_INSTRUMENTATION]);
    }
  });

  it('UT-AUTO-012 register({ autoInstrument: null }) (a JSON config) resolves', async () => {
    provider = await register({
      exporter: new InMemorySpanExporter(),
      logs: false,
      setGlobal: false,
      autoInstrument: null as never,
    });
    expect(provider).toBeDefined();
  });
});

describe('isNotInstalled()', () => {
  const PKG = '@opentelemetry/instrumentation-openai';
  const err = (code: string, message: string) => Object.assign(new Error(message), { code });

  it('UT-AUTO-013 a module that is not found is "not installed": the package, or a module it imports (Node CJS, ESM, Yarn PnP)', () => {
    expect(isNotInstalled(err('MODULE_NOT_FOUND', `Cannot find module '${PKG}'\nRequire stack:\n- /app/x.js`))).toBe(true);
    expect(isNotInstalled(err('ERR_MODULE_NOT_FOUND', `Cannot find package '${PKG}' imported from /app/x.mjs`))).toBe(true);
    expect(isNotInstalled(err('MODULE_NOT_FOUND', `the SDK tried to access ${PKG} (a peer dependency) but it isn't provided`))).toBe(true);
    const nested = `Cannot find module '@opentelemetry/semantic-conventions' imported from /app/node_modules/${PKG}/build/src/index.js`;
    expect(isNotInstalled(err('ERR_MODULE_NOT_FOUND', nested))).toBe(true);
    expect(isNotInstalled({ code: 'MODULE_NOT_FOUND' })).toBe(true);
  });

  it('UT-AUTO-013 another load error is not "not installed"', () => {
    expect(isNotInstalled(err('ERR_REQUIRE_ESM', `require() of ES Module ${PKG} not supported`))).toBe(false);
    expect(isNotInstalled(new Error(`Cannot find module '${PKG}'`))).toBe(false);
    expect(isNotInstalled(undefined)).toBe(false);
    expect(isNotInstalled('boom')).toBe(false);
  });
});

describe('OTEL_NODE_ENABLED_INSTRUMENTATIONS / OTEL_NODE_DISABLED_INSTRUMENTATIONS', () => {
  const saved = { ...process.env };
  const names = (v?: Parameters<typeof instrumentationsFor>[0]) => instrumentationsFor(v).map((s) => s.packageName);
  const OPENAI = '@opentelemetry/instrumentation-openai';
  const AWS = '@opentelemetry/instrumentation-aws-sdk';
  const env = (enabled?: string, disabled?: string) => {
    process.env = { ...saved };
    if (enabled !== undefined) process.env.OTEL_NODE_ENABLED_INSTRUMENTATIONS = enabled;
    if (disabled !== undefined) process.env.OTEL_NODE_DISABLED_INSTRUMENTATIONS = disabled;
  };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('UT-AUTO-015 the standard disabled/enabled instrumentation env vars are honored: names without the package prefix, comma-separated, trimmed', () => {
    env(undefined, 'openai');
    expect(names()).toEqual([]);
    env(undefined, ' http , openai ');
    expect(names(true)).toEqual([]);
    // An allowlist: only the listed ones, which also turns on the AWS SDK instrumentation (off by default).
    env('aws-sdk');
    expect(names()).toEqual([AWS]);
    env('openai,aws-sdk');
    expect(names()).toEqual([OPENAI, AWS]);
    env('http');
    expect(names()).toEqual([]);
    // Empty counts as unset.
    env('', '');
    expect(names()).toEqual([OPENAI]);
    // Case-sensitive, as upstream.
    env(undefined, 'OpenAI');
    expect(names()).toEqual([OPENAI]);
  });

  it('UT-AUTO-015 disabled wins over enabled; an explicit option wins over both; false turns all off', () => {
    env('openai,aws-sdk', 'openai');
    expect(names()).toEqual([AWS]);
    env(undefined, 'openai,aws-sdk');
    expect(names({ awsSdk: true })).toEqual([AWS]);
    expect(names({ openai: true, awsSdk: true })).toEqual([OPENAI, AWS]);
    env('aws-sdk');
    expect(names({ awsSdk: false })).toEqual([]);
    expect(names({ openai: true })).toEqual([OPENAI, AWS]);
    expect(names(false)).toEqual([]);
  });
});
