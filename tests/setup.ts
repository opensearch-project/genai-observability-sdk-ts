// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BasicTracerProvider } from '../src/provider.js';
import { SimpleSpanProcessor, InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { logs } from '@opentelemetry/api-logs';
import { TraceOnlyContextProcessor } from '../src/logs.js';
import {
  LoggerProvider,
  SimpleLogRecordProcessor,
  InMemoryLogRecordExporter,
} from '@opentelemetry/sdk-logs';

export const exporter = new InMemorySpanExporter();

const contextManager = new AsyncLocalStorageContextManager();
context.setGlobalContextManager(contextManager);

const provider = new BasicTracerProvider({
  resource: resourceFromAttributes({ "service.name": "test-service" }),
});
provider.addSpanProcessor(new SimpleSpanProcessor({ exporter: exporter }));
provider.register();

export const logExporter = new InMemoryLogRecordExporter();
export const loggerProvider = new LoggerProvider({
  processors: [new TraceOnlyContextProcessor(), new SimpleLogRecordProcessor({ exporter: logExporter })],
});
logs.setGlobalLoggerProvider(loggerProvider);

export function getFinishedLogRecords() {
  return logExporter.getFinishedLogRecords();
}

export function getFinishedSpans() {
  return exporter.getFinishedSpans();
}

export function clearSpans() {
  exporter.reset();
  logExporter.reset();
}
