// Every tool name `core` / `api` guidance uses has to exist (C10, ARC-04).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { TOOL_NAMES } from './tool-names.js';

/** This file compiles to `build/core/`, so the root is two levels up. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('every name in TOOL_NAMES is a tool in manifest.json', () => {
  // core may not import tools/; the manifest is generated from the registry and
  // `metadata.test.ts` keeps the two equal.
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'manifest.json'), 'utf8')) as {
    readonly tools: readonly { readonly name: string }[];
  };
  const real = new Set(manifest.tools.map((tool) => tool.name));
  assert.ok(real.size > 0, 'manifest.json lists no tools');
  assert.deepEqual(
    Object.values(TOOL_NAMES).filter((name) => !real.has(name)),
    [],
  );
});

test('no tool has two keys', () => {
  const names = Object.values(TOOL_NAMES);
  assert.equal(new Set(names).size, names.length);
});
