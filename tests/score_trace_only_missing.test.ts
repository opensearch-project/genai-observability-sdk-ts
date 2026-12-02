// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// No tests/setup.ts here: the global LoggerProvider lacks TraceOnlyContextProcessor.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { logs } from '@opentelemetry/api-logs';
import { LoggerProvider, SimpleLogRecordProcessor, InMemoryLogRecordExporter } from '@opentelemetry/sdk-logs';
import { score } from '../src/score.js';

const exporter = new InMemoryLogRecordExporter();
logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));

describe('score() without TraceOnlyContextProcessor', () => {
  afterEach(() => vi.restoreAllMocks());

  it('UT-SCO-030 warns once that trace-level results lose their trace id', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const traceId = 'abcdef1234567890abcdef1234567890';
    score({ name: 'task_success', value: 1, traceId });
    score({ name: 'task_success', value: 0, traceId });
    expect(exporter.getFinishedLogRecords()).toHaveLength(2);
    expect(exporter.getFinishedLogRecords()[0].spanContext).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('add TraceOnlyContextProcessor');
  });
});
