// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

/**
 * Pin every runtime and optional dependency in package.json to the lowest version its range
 * allows (`^1.30.0` -> `1.30.0`), so CI can run the unit suite against the minimum versions the
 * package declares. Dev dependencies keep their ranges. Run on a CI checkout only: it rewrites
 * package.json in place.
 */

import { readFileSync, writeFileSync } from 'node:fs';

const path = new URL('../package.json', import.meta.url);
const pkg = JSON.parse(readFileSync(path, 'utf8'));

/** The lowest version a simple range allows: ^x, ~x, >=x, x (and the first part of `>=x <y`). */
export function lowest(range) {
  const match = /^\s*(?:\^|~|>=)?\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s+<\S+)?\s*$/.exec(range);
  if (!match) throw new Error(`cannot take the lowest version of the range ${JSON.stringify(range)}`);
  return match[1];
}

for (const section of ['dependencies', 'optionalDependencies']) {
  for (const [name, range] of Object.entries(pkg[section] ?? {})) {
    pkg[section][name] = lowest(range);
    console.log(`${section}: ${name} ${range} -> ${pkg[section][name]}`);
  }
}
writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
