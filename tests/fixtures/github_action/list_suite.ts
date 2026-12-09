// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/** A suite that returns two runs (tests/github_action_example.test.ts). */

import { evaluate } from '../../../src/index.js';

export function suite() {
  const task = (x: unknown) => x;
  return [
    evaluate({ name: 'list-a', task, data: [{ input: 'a' }], scores: [() => 1] }),
    evaluate({ name: 'list-b', task, data: [{ input: 'b' }], scores: [() => 1] }),
  ];
}
