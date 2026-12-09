// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/** Suites that log to a Benchmark instead of calling evaluate() (tests/github_action_example.test.ts). */

import { Benchmark, evaluate } from '../../../src/index.js';

export function suite() {
  const bench = new Benchmark('bench-run');
  bench.log({ caseId: 'a', scores: [{ name: 'exact', value: 1, label: 'pass' }] });
  bench.log({ caseId: 'b', scores: [{ name: 'exact', value: 0, label: 'fail' }] });
  bench.log({ caseId: 'c', scores: { exact: 0.4 } });
  bench.log({ caseId: 'd', scores: { exact: 0.9 }, status: 'fail' });
  return bench; // not closed: the runner closes it
}

export function mixed() {
  const bench = new Benchmark('bench-errored');
  bench.log({ caseId: 'x', error: 'judge down', errorType: 'TimeoutError', scores: [{ name: 'exact' }] });
  bench.close();
  const run = evaluate({ name: 'eval-run', task: (x: unknown) => x, data: [{ input: 'q' }], scores: [() => 1] });
  return [bench, run];
}

/** A Benchmark of an SDK without `cases`, and an object with cases but no close(). */
export function withoutCases() {
  return { close: () => undefined };
}
export function notClosable() {
  return { cases: [] };
}
