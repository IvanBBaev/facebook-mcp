// The public surface of the npm package (I31, finding OPS-05, decision D-OPS-1).
//
// The package is a command and a server, not a library. Without an `exports` map
// every file under `build/` can be imported, and a stable release would freeze
// all of them. These tests pin the map and the packed file list, so a library
// surface cannot come back by accident.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** This file compiles to `build/packaging.test.js`, so the root is one level up. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as Record<
  string,
  unknown
> & { name: string };

test('the exports map offers package.json and nothing else', () => {
  assert.deepEqual(pkg['exports'], { './package.json': './package.json' });
  for (const field of ['main', 'module', 'types', 'typings']) {
    assert.ok(!(field in pkg), `package.json declares "${field}", a library entry point`);
  }
  assert.deepEqual(pkg['bin'], { 'facebook-mcp': 'bin/facebook-mcp.mjs' });
});

test('Node refuses to resolve the package as a library', () => {
  // A package may import itself by name, through the same `exports` map an
  // installed copy uses.
  const { resolve } = createRequire(import.meta.url);
  const refused = { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' };
  assert.throws(() => resolve(pkg.name), refused);
  assert.throws(() => resolve(`${pkg.name}/build/index.js`), refused);
  assert.equal(resolve(`${pkg.name}/package.json`), join(REPO_ROOT, 'package.json'));
});

test('the packed files hold the command and the server, and no type declarations', () => {
  const windows = process.platform === 'win32';
  const stdout = execFileSync(
    windows ? 'npm.cmd' : 'npm',
    ['pack', '--dry-run', '--json', '--ignore-scripts'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      shell: windows,
    },
  );
  const report = JSON.parse(
    stdout.slice(stdout.indexOf('['), stdout.lastIndexOf(']') + 1),
  ) as { files: { path: string }[] }[];
  const files = (report[0]?.files ?? []).map((f) => f.path.replaceAll('\\', '/'));

  for (const needed of ['package.json', 'bin/facebook-mcp.mjs', 'build/index.js']) {
    assert.ok(files.includes(needed), `${needed} is not packed`);
  }
  assert.deepEqual(
    files.filter((f) => /\.d\.[cm]?ts$|\.map$|\.test\.js$/.test(f)),
    [],
  );
});
