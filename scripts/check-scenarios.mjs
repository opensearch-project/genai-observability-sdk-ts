#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Checks that every scenario id listed in tests/SCENARIOS.md and integration/SCENARIOS.md has a
 * test whose name carries it, and that tests name only listed ids. Exits 1 otherwise. Ids this
 * SDK does not implement are listed, with the reason, in scripts/scenario-exemptions.json.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const ID = /\b(?:UT|IT)-[A-Z]+-\d{3}\b/g;
const SUITES = [
  { list: 'tests/SCENARIOS.md', dir: 'tests', prefix: 'UT-' },
  { list: 'integration/SCENARIOS.md', dir: 'integration', prefix: 'IT-' },
];

function testFiles(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? testFiles(join(dir, e.name)) : e.name.endsWith('.test.ts') ? [join(dir, e.name)] : [],
  );
}

/** Ids in test names: the first string argument of it / test / describe (and their .each forms). */
function idsInTests(file) {
  const text = readFileSync(join(root, file), 'utf8');
  const titles = text.matchAll(/\b(?:it|test|describe)(?:\.each\([\s\S]*?\))?\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g);
  return [...titles].flatMap((m) => m[2].match(ID) ?? []);
}

/** This SDK in scripts/scenario-exemptions.json. */
const LANGUAGE = 'ts';

/**
 * Ids this SDK does not implement: those whose `languages` (in scripts/scenario-exemptions.json,
 * shared with the Python SDK) do not name this SDK.
 */
const exempt = new Map(
  Object.entries(JSON.parse(readFileSync(join(root, 'scripts/scenario-exemptions.json'), 'utf8')))
    .filter(([id, entry]) => !id.startsWith('_') && !entry.languages.includes(LANGUAGE))
    .map(([id, entry]) => [id, entry.reason]),
);

let failed = false;
const fail = (message) => {
  failed = true;
  console.error(message);
};

for (const suite of SUITES) {
  const listed = new Set(
    readFileSync(join(root, suite.list), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('|'))
      .flatMap((line) => line.match(ID) ?? []),
  );
  const tested = new Map();
  for (const file of testFiles(suite.dir)) {
    for (const id of idsInTests(file)) tested.set(id, [...(tested.get(id) ?? []), file]);
  }
  for (const id of listed) {
    if (!id.startsWith(suite.prefix)) fail(`${suite.list}: ${id} does not belong in this list`);
    if (exempt.has(id)) {
      if (tested.has(id)) fail(`${id} has a test now: remove it from scripts/scenario-exemptions.json`);
      continue;
    }
    if (!tested.has(id)) fail(`${suite.list}: ${id} has no test`);
  }
  for (const [id, files] of tested) {
    if (!listed.has(id)) fail(`${files.join(', ')}: ${id} is not listed in ${suite.list}`);
  }
  const skipped = [...listed].filter((id) => exempt.has(id)).length;
  console.log(`${suite.list}: ${listed.size} scenarios, ${tested.size} with tests, ${skipped} not implemented here (see exemptions)`);
}

process.exit(failed ? 1 : 0);
