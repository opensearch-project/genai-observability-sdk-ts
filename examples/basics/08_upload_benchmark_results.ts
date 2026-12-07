// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Example 08: Upload evaluation results from other eval pipelines
 *
 * Most teams already have eval pipelines (a test runner, a notebook, an eval library).
 * Benchmark uploads their results, so they show and compare in OpenSearch Dashboards
 * (Evaluations).
 *
 * Each log() emits one `gen_ai.evaluation.result` log event per score, with the test.* ids,
 * the agent and the run and case metadata. close() returns the local summary and sends
 * nothing. With traceId / spanId the results are parented to that agent span; without them
 * they carry no trace context. Benchmark itself creates no spans.
 *
 *   A. Upload results computed elsewhere (any eval framework)
 *   B. Upload with trace links (click through from a failed case to the agent trace)
 *   C. Run the agent inside Benchmark.case(): its root span gets the test.* ids and the
 *      results are parented to it
 *
 * Run: npx tsx examples/basics/08_upload_benchmark_results.ts
 */

import { Benchmark, Op, register, withObserve } from '../../src/index.js';

// OTLP endpoint: OTEL_EXPORTER_OTLP_ENDPOINT, else http://localhost:4318.
const provider = await register({ serviceName: 'my-rag-agent', autoInstrument: false });

// A. Results from your own eval pipeline: scores without a threshold or label carry no
//    verdict, so each case is "scored" (not counted in the pass rate).
const results = [
  { question: 'What is Python?', answer: 'A high-level programming language', truth: 'programming language', accuracy: 1, relevance: 0.95 },
  { question: 'Capital of France?', answer: 'Paris', truth: 'Paris', accuracy: 1, relevance: 1 },
  { question: 'How does DNA replicate?', answer: 'Through cell division', truth: 'semiconservative replication', accuracy: 0.3, relevance: 0.5 },
];
const custom = new Benchmark('custom-eval', { metadata: { framework: 'custom', model: 'gpt-4o-mini' } });
for (const r of results) {
  custom.log({ input: r.question, output: r.answer, expected: r.truth, scores: { accuracy: r.accuracy, relevance: r.relevance } });
}
const a = custom.close();
console.log(`A. ${a.benchmarkName}: ${a.totalCases} cases, ${a.scoredCount} scored (no verdict)`);

// B. Results linked to the agent traces your CI run captured. `status` sets the verdict.
const ci = [
  { question: 'Why is checkout slow?', answer: 'Payment service connection pool exhaustion', accuracy: 1, traceId: '6ebb9835f43af1552f2cebb9f5165e39', spanId: '89829115c2128845' },
  { question: 'Why are orders failing?', answer: 'Database timeout in order-service', accuracy: 0.8, traceId: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', spanId: '1234567890abcdef' },
];
const nightly = new Benchmark('ci-nightly', { metadata: { framework: 'vitest', commit: 'abc123', branch: 'main' } });
for (const r of ci) {
  nightly.log({
    caseId: r.question.slice(0, 20).replaceAll(' ', '_').toLowerCase(),
    input: r.question,
    output: r.answer,
    scores: { accuracy: r.accuracy },
    status: r.accuracy >= 0.9 ? 'pass' : 'fail',
    traceId: r.traceId, // the original agent trace
    spanId: r.spanId, // the results are parented to this span
  });
}
const b = nightly.close();
console.log(`B. ${b.benchmarkName}: ${b.passCount} pass, ${b.failCount} fail, pass rate ${b.passRate}`);

// C. Run each case inside bench.case(): the agent's root span gets test.suite.name,
//    test.suite.run.id, test.case.id and test.case.name, and listRootSpans() leaves these
//    offline runs out of production traffic.
const faqAgent = (question: string) =>
  withObserve('faq_agent', { op: Op.INVOKE_AGENT }, () =>
    question === 'What is OpenSearch?' ? 'A search and analytics suite.' : "I don't know.",
  );
const cases = [
  { id: 'opensearch', question: 'What is OpenSearch?', expected: 'search' },
  { id: 'unknown', question: 'What is Atlantis?', expected: "don't know" },
];
const faq = new Benchmark('faq-agent', { agentVersion: 'v1' });
for (const row of cases) {
  faq.case({ caseId: row.id }, (c) => {
    const answer = faqAgent(row.question);
    c.log({
      input: row.question,
      output: answer,
      expected: row.expected,
      // threshold makes the score a verdict: pass or fail
      scores: [{ name: 'contains_expected', value: Number(answer.toLowerCase().includes(row.expected)), threshold: 1 }],
    });
  });
}
const c = faq.close();
console.log(`C. ${c.benchmarkName}: ${c.passCount} pass, ${c.failCount} fail`);

// Send the spans and evaluation events before the process exits.
await provider.shutdown();
