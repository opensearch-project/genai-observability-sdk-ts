// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Example 03: AWS SigV4
 *
 * Sends traces and evaluation events to AWS OpenSearch Ingestion (OSIS)
 * pipelines with SigV4 authentication. OSIS has one pipeline per signal, so
 * pass the traces and the logs pipeline URL; `sigv4` makes register() build a
 * signed exporter for each.
 *
 * Prerequisites:
 * - AWS credentials configured (via env vars, profile, or IAM role)
 * - An OSIS traces pipeline and an OSIS logs pipeline: set OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
 *   and OTEL_EXPORTER_OTLP_LOGS_ENDPOINT to their URLs (and AWS_REGION to their region)
 * - `@aws-sdk/credential-providers` and `aws4` (optional dependencies of this
 *   package, installed by default unless you omit optional dependencies)
 */

import { register, observe, Op, enrich } from '../../src/index.js';

const region = process.env.AWS_REGION ?? 'us-east-1';
const provider = await register({
  serviceName: 'my-llm-app',
  tracesEndpoint:
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? `https://your-traces-pipeline.${region}.osis.amazonaws.com/v1/traces`,
  logsEndpoint: process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ?? `https://your-logs-pipeline.${region}.osis.amazonaws.com/v1/logs`,
  sigv4: { service: 'osis', region },
  autoInstrument: false,
});

// Now all traced functions will send spans to AWS OSIS
const chat = observe({ name: 'bedrock-chat', op: Op.CHAT }, function (prompt: string) {
  enrich({
    model: 'anthropic.claude-v2',
    provider: 'aws-bedrock',
    inputTokens: 50,
    outputTokens: 100,
  });
  return `Response to: ${prompt}`;
});

console.log(chat('Tell me about OpenSearch'));
// Send the spans before the process exits.
await provider.shutdown();
console.log('Trace sent to AWS OSIS pipeline with SigV4 auth!');
