// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/** A suite whose every case errors (tests/github_action_example.test.ts). */

import { evaluate } from '../../../src/index.js';

export async function suite() {
  return evaluate({
    name: 'all-errored',
    task: async (): Promise<string> => {
      throw new Error('down');
    },
    data: [{ input: 'a' }, { input: 'b' }],
    scores: [() => 1],
  });
}
