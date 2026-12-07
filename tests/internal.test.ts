// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { context } from '@opentelemetry/api';
import {
  ensureContextManager,
  hasContextManager,
  normalizeSpanId,
  normalizeTraceId,
  spanAgent,
  spanAttributes,
  validateMetadataKeys,
  RESERVED_KEYS,
  expectedAttributes,
  resetWarnedKeys,
  truncateChars,
} from '../src/internal.js';

describe('RESERVED_KEYS', () => {
  it('UT-INT-001 contains expected keys', () => {
    expect(RESERVED_KEYS.has('test.suite.name')).toBe(true);
    expect(RESERVED_KEYS.has('test.suite.run.id')).toBe(true);
    expect(RESERVED_KEYS.has('test.case.id')).toBe(true);
    expect(RESERVED_KEYS.has('test.case.name')).toBe(true);
    expect(RESERVED_KEYS.has('test.case.error')).toBe(true);
    expect(RESERVED_KEYS.has('test.case.input')).toBe(true);
    expect(RESERVED_KEYS.has('test.case.output')).toBe(true);
    expect(RESERVED_KEYS.has('test.case.expected')).toBe(true);
    expect(RESERVED_KEYS.has('opensearch.test.case.expected')).toBe(true);
    expect(RESERVED_KEYS.has('opensearch.test.case.expected_truncated')).toBe(true);
    expect(RESERVED_KEYS.has('gen_ai.operation.name')).toBe(true);
  });

  it('UT-INT-001 does not contain arbitrary keys', () => {
    expect(RESERVED_KEYS.has('custom.key')).toBe(false);
    expect(RESERVED_KEYS.has('foo')).toBe(false);
  });
});

describe('normalizeTraceId / normalizeSpanId', () => {
  it('UT-INT-001 reads hex ids with or without 0x, left-padded and lowercased; rejects invalid and all-zero ids', () => {
    expect(normalizeTraceId('0xFF')).toBe('0'.repeat(30) + 'ff');
    expect(normalizeSpanId('ABC')).toBe('0'.repeat(13) + 'abc');
    expect([normalizeTraceId('xyz'), normalizeSpanId('0'), normalizeSpanId('1'.repeat(17))]).toEqual([null, null, null]);
  });
});

describe('validateMetadataKeys', () => {
  beforeEach(() => resetWarnedKeys());

  it('UT-INT-001 warns once per key per process', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    validateMetadataKeys({ 'test.suite.name': 'a' }, 'case:1');
    validateMetadataKeys({ 'test.suite.name': 'b' }, 'case:2');
    validateMetadataKeys({ 'test.case.id': 'c', 'test.suite.name': 'd' }, 'case:3');
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls[1][0]).toContain('test.case.id');
    warnSpy.mockRestore();
  });

  it('UT-INT-001 warns for reserved keys', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    validateMetadataKeys({ 'test.suite.name': 'foo' });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('test.suite.name');
    warnSpy.mockRestore();
  });

  it('UT-INT-001 does not warn for non-reserved keys', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    validateMetadataKeys({ 'custom.key': 'value', 'another': 42 });
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('UT-INT-001 includes context in warning message', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    validateMetadataKeys({ 'gen_ai.operation.name': 'foo' }, 'TestContext');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('TestContext');
    warnSpy.mockRestore();
  });

  it('UT-INT-001 warns for multiple reserved keys', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    validateMetadataKeys({
      'test.suite.name': 'a',
      'test.case.id': 'b',
      'custom': 'c',
    });
    expect(warnSpy).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });

  it('UT-INT-001 handles empty metadata', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    validateMetadataKeys({});
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe('expectedAttributes', () => {
  it('UT-INT-001 counts characters, not UTF-16 units, when truncating', () => {
    const out = expectedAttributes('😀'.repeat(8193));
    expect(Array.from(out['opensearch.test.case.expected'] as string)).toHaveLength(8192);
    expect(out['opensearch.test.case.expected_truncated']).toBe(true);
  });

  it('UT-INT-001 falls back to String() when JSON.stringify returns undefined', () => {
    const fn = function judge() {};
    expect(expectedAttributes(fn)['opensearch.test.case.expected']).toBe(String(fn));
  });

  it('UT-INT-001 falls back to String() when JSON.stringify fails', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(expectedAttributes(circular)['opensearch.test.case.expected']).toBe('[object Object]');
    expect(expectedAttributes(10n)['opensearch.test.case.expected']).toBe('10');
  });

  it('UT-INT-001 is empty for undefined and null', () => {
    expect(expectedAttributes(undefined)).toEqual({});
    expect(expectedAttributes(null)).toEqual({});
  });
});

describe('truncateChars', () => {
  it('UT-INT-001 keeps text within the limit', () => {
    expect(truncateChars('abc', 3)).toEqual({ text: 'abc', truncated: false });
    // 3 code points in 6 UTF-16 units.
    expect(truncateChars('😀😀😀', 3)).toEqual({ text: '😀😀😀', truncated: false });
  });

  it('UT-INT-001 cuts by code points, never splitting a surrogate pair', () => {
    expect(truncateChars('abcd', 2)).toEqual({ text: 'ab', truncated: true });
    expect(truncateChars('😀😀😀', 2)).toEqual({ text: '😀😀', truncated: true });
  });
});

describe('ensureContextManager', () => {
  beforeEach(() => context.disable());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    context.disable();
  });

  it('UT-TRC-035 installs a context manager on Node when none is set', () => {
    expect(hasContextManager()).toBe(false);
    ensureContextManager();
    expect(hasContextManager()).toBe(true);
  });

  it('UT-TRC-035 installs nothing outside Node', () => {
    const set = vi.spyOn(context, 'setGlobalContextManager');
    vi.stubGlobal('process', { versions: {} });
    ensureContextManager();
    vi.unstubAllGlobals();
    expect(set).not.toHaveBeenCalled();
    expect(hasContextManager()).toBe(false);
  });

  it('UT-TRC-035 carries on without async context when installing fails', () => {
    vi.spyOn(context, 'setGlobalContextManager').mockImplementation(() => {
      throw new Error('async_hooks unavailable');
    });
    expect(() => ensureContextManager()).not.toThrow();
    expect(hasContextManager()).toBe(false);
  });
});

describe('normalizeSpanId', () => {
  it('UT-INT-001 normalizes a valid id and rejects invalid or all-zero ids', () => {
    expect(normalizeSpanId('0xABC')).toBe('0000000000000abc');
    expect(normalizeSpanId('1234567890abcdef')).toBe('1234567890abcdef');
    expect(normalizeSpanId('xyz')).toBeNull();
    expect(normalizeSpanId('0000')).toBeNull();
  });
});

describe('spanAttributes / spanAgent', () => {
  it('UT-INT-001 reads attributes only from spans that expose an attributes object', () => {
    expect(spanAttributes({ attributes: { a: 1 } })).toEqual({ a: 1 });
    expect(spanAttributes({ attributes: 'nope' })).toBeUndefined();
    expect(spanAttributes({ attributes: null })).toBeUndefined();
    expect(spanAttributes(undefined)).toBeUndefined();
  });

  it('UT-INT-001 returns no agent for a span without attributes', () => {
    expect(spanAgent({})).toEqual([undefined, undefined]);
    expect(spanAgent({ attributes: { 'gen_ai.agent.name': 'a', 'gen_ai.agent.version': 2 } })).toEqual(['a', '2']);
  });
});
