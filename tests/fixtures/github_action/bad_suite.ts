// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/** Suites run_suite.ts must reject (tests/github_action_example.test.ts). */

export const not_callable = 1;

export function not_a_result(): unknown {
  return { cases: [] };
}

export function empty_list(): unknown {
  return [];
}

export function throws(): never {
  throw new Error('suite blew up');
}
