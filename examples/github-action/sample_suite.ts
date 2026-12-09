// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Sample evaluation suite for the GitHub Action (mock agent, no LLM calls).
 *
 * Point the action at your own suite the same way: a function with no arguments that calls
 * `evaluate()` and returns its `BenchmarkResult` (or a Promise of it). `run_suite.ts` calls
 * `register()` before it imports this module, so the agent's spans and the evaluation events go
 * to the configured endpoints.
 */

import { Op, evaluate, observe, type EvalScore } from '@opensearch-project/genai-observability-sdk-ts';

const ANSWERS: Record<string, string> = {
  'What is OpenSearch?': 'OpenSearch is an open source search and analytics suite.',
  'What does OTLP stand for?': 'OpenTelemetry Protocol.',
  'Capital of France?': 'Paris is the capital of France.',
  'Who wrote Hamlet?': 'I am not sure.',
};

export const DATA = [
  { caseId: 'opensearch', input: 'What is OpenSearch?', expected: 'search' },
  { caseId: 'otlp', input: 'What does OTLP stand for?', expected: 'OpenTelemetry' },
  { caseId: 'france', input: 'Capital of France?', expected: 'Paris' },
  { caseId: 'hamlet', input: 'Who wrote Hamlet?', expected: 'Shakespeare' },
];

/** Deterministic stand-in for a real (async) agent. */
export const mockAgent = observe({ name: 'mock_agent', op: Op.INVOKE_AGENT }, async (question: unknown): Promise<string> => {
  return ANSWERS[String(question)] ?? "I don't know.";
});

export function contains_expected(_input: unknown, output: unknown, expected: unknown): EvalScore {
  const hit = String(output).toLowerCase().includes(String(expected).toLowerCase());
  return {
    name: 'contains_expected',
    value: hit ? 1 : 0,
    label: hit ? 'pass' : 'fail',
    explanation: `expected ${JSON.stringify(expected)} ${hit ? 'found' : 'missing'} in output`,
  };
}

/** Toy quality score in [0, 1]: longer answers up to 40 characters. */
export function answer_length(_input: unknown, output: unknown): number {
  return Math.min(String(output).length / 40, 1);
}

export function suite() {
  return evaluate({
    name: process.env.EVAL_SUITE_NAME || 'sample-agent-suite',
    task: mockAgent,
    data: DATA,
    scores: [contains_expected, answer_length],
    metadata: {
      'vcs.ref.head.revision': process.env.GITHUB_SHA || 'local',
      'vcs.ref.head.name': process.env.GITHUB_REF_NAME || 'local',
    },
  });
}
