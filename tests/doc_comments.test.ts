// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// A doc comment belongs to the declaration right after it (editors and the generated docs show it there).

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** The doc comment right before `declaration` in `file` (only whitespace between them), or undefined. */
function docOf(file: string, declaration: string): string | undefined {
  const text = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
  const at = text.indexOf(declaration);
  expect(at, declaration).toBeGreaterThan(0);
  const before = text.slice(0, at).trimEnd();
  if (!before.endsWith('*/')) return undefined;
  return before.slice(before.lastIndexOf('/**'));
}

describe('doc comments', () => {
  it('UT-DOC-001 each documented helper carries its own doc comment', () => {
    expect(docOf('exporters.ts', 'export function sharedConfigRegion(')).toContain('shared config file');
    expect(docOf('exporters.ts', 'function homeDirectory(')).toContain('home directory');
    expect(docOf('retrieval.ts', 'async function credentialsFunction(')).toContain('credentials function');
    expect(docOf('retrieval.ts', 'function isNoCredentialsError(')).toContain('no provider found credentials');
  });
});
