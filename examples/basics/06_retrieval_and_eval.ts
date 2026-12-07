// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Example 06: Retrieval and Evaluation
 *
 * Demonstrates using the OpenSearchTraceRetriever to fetch traces
 * from OpenSearch and the evaluate() function for benchmarking.
 *
 * Prerequisites for part 2:
 * - @opensearch-project/opensearch (an optional dependency of this package)
 * - A running OpenSearch cluster with the trace data (OPENSEARCH_PASSWORD, OPENSEARCH_URL)
 */

import { OpenSearchTraceRetriever, Op, evaluate, register, score, withObserve } from '../../src/index.js';
import type { EvalScore } from '../../src/index.js';

const provider = await register({
  serviceName: 'eval-example',
  batch: false,
  autoInstrument: false,
});

// 1. Using evaluate() with a simple task and scorer
function exactMatch(input: unknown, output: unknown, expected: unknown): EvalScore {
  return {
    name: 'exact_match',
    value: output === expected ? 1.0 : 0.0,
  };
}

function containsKeyword(input: unknown, output: unknown, _expected: unknown): EvalScore {
  const outputStr = String(output).toLowerCase();
  const inputStr = String(input).toLowerCase();
  return {
    name: 'contains_keyword',
    value: outputStr.includes(inputStr) ? 1.0 : 0.0,
  };
}

const result = evaluate({
  name: 'qa-evaluation',
  // Trace the task: its root span gets the test.* ids and the scores are
  // parented to it. An untraced task records scores without a trace.
  task: (input) =>
    withObserve('qa-agent', { op: Op.INVOKE_AGENT }, () => {
      // Simple echo task for demonstration
      const query = (input as { query: string }).query;
      return `The answer to "${query}" is 42.`;
    }),
  data: [
    { input: { query: 'meaning of life' }, expected: 'The answer to "meaning of life" is 42.' },
    { input: { query: 'universe' }, expected: 'The answer to "universe" is 42.' },
    { input: { query: 'everything' }, expected: 'The answer to "everything" is 42.' },
  ],
  scores: [exactMatch, containsKeyword],
});

console.log('\nEvaluation Results:');
console.log(`Total cases: ${result.summary.totalCases}`);
console.log(`Errors: ${result.summary.errorCount}`);
for (const [name, scoreSummary] of Object.entries(result.summary.scores)) {
  console.log(`  ${name}: avg=${scoreSummary.avg.toFixed(2)}, min=${scoreSummary.min.toFixed(2)}, max=${scoreSummary.max.toFixed(2)}`);
}

// 2. Read traces back with OpenSearchTraceRetriever and score them (online evaluation).
//    Needs an OpenSearch cluster with the trace data: set OPENSEARCH_PASSWORD (and
//    OPENSEARCH_URL, OPENSEARCH_USER, OPENSEARCH_VERIFY_CERTS=true for a real certificate).
// A production run to read back: the evaluate() cases above are offline runs (their root
// spans carry test.suite.run.id), which listRootSpans() leaves out by default.
withObserve('qa-agent', { op: Op.INVOKE_AGENT }, () => 'The answer to "production question" is 42.');
await provider.forceFlush();

const password = process.env.OPENSEARCH_PASSWORD;
if (!password) {
  console.log('\nSet OPENSEARCH_PASSWORD to read the traces back and score them.');
} else {
  const retriever = new OpenSearchTraceRetriever({
    host: process.env.OPENSEARCH_URL ?? 'https://localhost:9200',
    auth: { username: process.env.OPENSEARCH_USER ?? 'admin', password },
    // Off for the local stack's self-signed certificate
    verifyCerts: ['1', 'true', 'yes'].includes((process.env.OPENSEARCH_VERIFY_CERTS ?? '').toLowerCase()),
    // Reads go through PPL by default; queryLanguage: 'dsl' for a cluster without the SQL plugin.
  });

  // The agent roots of the last hour, one per trace, newest first (span ingestion can take a
  // few seconds: run the example again if this one is not there yet).
  const roots = await retriever.listRootSpans({
    services: ['eval-example'],
    fromTime: new Date(Date.now() - 60 * 60 * 1000),
    maxResults: 5,
  });
  console.log(`\nFound ${roots.length} recent agent traces`);

  // Skip traces this evaluator already scored. This throws on auth or connection errors
  // (only a missing evaluation index means "none evaluated"), so a failed lookup never
  // re-runs the judges and writes duplicate results.
  const evaluated = await retriever.findEvaluatedTraceIds(
    roots.map((r) => r.traceId),
    { evaluator: 'manual_review' },
  );
  for (const root of roots.filter((r) => !evaluated.has(r.traceId))) {
    // The whole trace, earliest span first (getSession(id) reads a conversation's traces).
    const trace = await retriever.getTrace(root.traceId);
    console.log(`  trace ${root.traceId}: ${trace?.spans.length ?? 0} spans`);
    // One gen_ai.evaluation.result event, parented to the agent's root span
    score({
      name: 'helpfulness',
      value: 0.8,
      label: 'pass',
      traceId: root.traceId,
      spanId: root.spanId,
      agentName: root.agentName || undefined,
      agentVersion: root.agentVersion || undefined,
      evaluator: 'manual_review',
      evaluatorType: 'human',
    });
  }
}

// Flush spans and evaluation events
await provider.shutdown();
