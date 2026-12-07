// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { describe, it, expect } from 'vitest';
import * as sdk from '../src/index.js';
import { observe } from '../src/observe.js';
import { score } from '../src/score.js';
import { register } from '../src/register.js';
import { AWSSigV4OTLPExporter } from '../src/exporters.js';

describe('package entry point', () => {
  it('UT-PKG-002 re-exports the public API from its modules', () => {
    expect(sdk.observe).toBe(observe);
    expect(sdk.score).toBe(score);
    expect(sdk.register).toBe(register);
    expect(sdk.AWSSigV4OTLPExporter).toBe(AWSSigV4OTLPExporter);
    for (const name of ['withObserve', 'enrich', 'evaluate', 'Benchmark', 'TestCaseSpanProcessor', 'TraceOnlyContextProcessor']) {
      expect(typeof (sdk as Record<string, unknown>)[name], name).toBe('function');
    }
    expect(sdk.Op.INVOKE_AGENT).toBe('invoke_agent');
  });
});
