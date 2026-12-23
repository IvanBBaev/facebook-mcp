// Release rail (R15): `scripts/release-rail.mjs` and the shape of the workflows.
//
//   1. fragments — unfolded fragments or leftover [Unreleased] text refuse a tag;
//   2. ci-status — only a successful push-to-main CI run of the tagged commit
//      counts;
//   3. notes — the release body is the CHANGELOG section, within GitHub's limit;
//   4. workflows — no stored secret in release.yml, every action pinned by SHA,
//      no expression interpolated into a shell script.
//
// The script lives outside `rootDir`, so it is loaded the way Node loads it.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** This file compiles to `build/release-rail.test.js`, so the root is one level up. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'release-rail.mjs');
const WORKFLOWS = join(REPO_ROOT, '.github', 'workflows');

interface RailModule {
  assertCiGreen(response: unknown, sha: string): { html_url: string };
  releaseNotes(input: {
    changelog: string;
    version: string;
    repo: string;
    limit?: number;
  }): string;
}

const rail = (await import(pathToFileURL(SCRIPT).href)) as RailModule;

function run(...args: readonly string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { status: result.status, output: result.stdout + result.stderr };
}

async function tempRoot(t: TestContext, changelog: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'release-rail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'changes', 'unreleased'), { recursive: true });
  await writeFile(join(root, 'changes', 'unreleased', 'README.md'), '# Fragments\n');
  await writeFile(join(root, 'CHANGELOG.md'), changelog);
  return root;
}

const CHANGELOG = [
  '# Changelog',
  '',
  '## [Unreleased]',
  '',
  '## [1.1.0] - 2027-01-01',
  '',
  '### Added',
  '',
  '- New thing, see [runbook](docs/runbooks/release.md) and [site](https://example.com).',
  '',
  '## [1.0.0] - 2026-12-01',
  '',
  '### Fixed',
  '',
  '- Old thing.',
  '',
].join('\n');

// ---------------------------------------------------------------------------
// 1. fragments
// ---------------------------------------------------------------------------

test('fragments: a fully folded tree passes; the fragment README does not count', async (t) => {
  const root = await tempRoot(t, CHANGELOG);
  assert.equal(run('fragments', '--root', root).status, 0);
});

test('fragments: a leftover fragment refuses the release and is named', async (t) => {
  const root = await tempRoot(t, CHANGELOG);
  await writeFile(join(root, 'changes', 'unreleased', 'c01.md'), '### Added\n\n- X.\n');
  const result = run('fragments', '--root', root);
  assert.equal(result.status, 1);
  assert.match(result.output, /::error::.*1 fragment\(s\): c01\.md/);
});

test('fragments: text folded into [Unreleased] but never released is refused', async (t) => {
  const root = await tempRoot(
    t,
    CHANGELOG.replace('## [Unreleased]\n', '## [Unreleased]\n\n### Added\n\n- Y.\n'),
  );
  const result = run('fragments', '--root', root);
  assert.equal(result.status, 1);
  assert.match(result.output, /\[Unreleased\].* is not empty/);
});

// ---------------------------------------------------------------------------
// 2. ci-status
// ---------------------------------------------------------------------------

const SHA = 'a'.repeat(40);
const ciRun = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  path: '.github/workflows/ci.yml',
  head_sha: SHA,
  event: 'push',
  head_branch: 'main',
  run_number: 10,
  status: 'completed',
  conclusion: 'success',
  html_url: 'https://example.invalid/run',
  ...over,
});

test('ci-status: a successful push-to-main run of the commit passes', () => {
  const response = { workflow_runs: [ciRun()] };
  assert.equal(rail.assertCiGreen(response, SHA).html_url, 'https://example.invalid/run');
});

test('ci-status: the newest run decides, whatever the order of the response', () => {
  const red = ciRun({ run_number: 11, conclusion: 'failure' });
  for (const runs of [
    [ciRun(), red],
    [red, ciRun()],
  ]) {
    assert.throws(
      () => rail.assertCiGreen({ workflow_runs: runs }, SHA),
      /concluded "failure"/,
    );
  }
});

for (const [name, over] of [
  ['another commit', { head_sha: 'b'.repeat(40) }],
  ['a pull request', { event: 'pull_request' }],
  ['another branch', { head_branch: 'feature' }],
  ['another workflow', { path: '.github/workflows/codeql.yml' }],
] as const) {
  test(`ci-status: a green run of ${name} does not count`, () => {
    assert.throws(
      () => rail.assertCiGreen({ workflow_runs: [ciRun(over)] }, SHA),
      /CI never ran/,
    );
  });
}

test('ci-status: a run in progress, cancelled or absent is refused', () => {
  const check = (runs: readonly unknown[]) => () =>
    rail.assertCiGreen({ workflow_runs: runs }, SHA);
  assert.throws(
    check([ciRun({ status: 'in_progress', conclusion: null })]),
    /still in_progress/,
  );
  assert.throws(check([ciRun({ conclusion: 'cancelled' })]), /concluded "cancelled"/);
  assert.throws(check([]), /CI never ran/);
});

test('ci-status: an API error body is an input error, never a pass', async (t) => {
  const root = await tempRoot(t, CHANGELOG);
  const file = join(root, 'runs.json');
  await writeFile(file, '{"message":"Not Found"}');
  assert.equal(run('ci-status', '--sha', SHA, '--runs', file).status, 2);
  await writeFile(file, 'not json');
  assert.equal(run('ci-status', '--sha', SHA, '--runs', file).status, 2);
  assert.equal(run('ci-status', '--runs', file).status, 2);
});

// ---------------------------------------------------------------------------
// 3. notes
// ---------------------------------------------------------------------------

test('notes: exactly the section of the version, with repository links made absolute', async (t) => {
  const root = await tempRoot(t, CHANGELOG);
  const out = join(root, 'notes.md');
  const result = run(
    ...['notes', '--root', root, '--version', '1.1.0', '--repo', 'o/r', '--out', out],
  );
  assert.equal(result.status, 0, result.output);
  assert.equal(
    await readFile(out, 'utf8'),
    '### Added\n\n- New thing, see [runbook](https://github.com/o/r/blob/v1.1.0/docs/runbooks/release.md)' +
      ' and [site](https://example.com).\n',
  );
});

test('notes: a missing or empty section is refused', () => {
  const notes = (changelog: string, version: string) => () =>
    rail.releaseNotes({ changelog, version, repo: 'o/r' });
  assert.throws(notes(CHANGELOG, '1.2.0'), /no "## \[1\.2\.0\]" section/);
  assert.throws(notes('## [1.2.0]\n\n## [1.1.0]\n\n- X.\n', '1.2.0'), /is empty/);
});

test('notes: an oversized section is cut between entries and links to the full text', () => {
  const changelog = [
    '## [2.0.0] - 2027-01-01',
    '',
    '### Changed',
    '',
    '- First.',
    '  ```',
    '- not an entry',
    '  ```',
    '- Second.',
    '',
    '### Fixed',
    '',
    `- ${'x'.repeat(200)}`,
  ].join('\n');
  const shortened =
    '\n\n**These notes are shortened.** The complete list is in ' +
    '[CHANGELOG.md](https://github.com/o/r/blob/v2.0.0/CHANGELOG.md).\n';
  const notes = (limit: number): string =>
    rail.releaseNotes({ changelog, version: '2.0.0', repo: 'o/r', limit });

  // The oversized entry goes, and with it the heading that would stand empty.
  assert.equal(
    notes(100),
    `### Changed\n\n- First.\n  \`\`\`\n- not an entry\n  \`\`\`\n- Second.${shortened}`,
  );
  assert.doesNotMatch(notes(1000), /shortened/);
});

test('notes: a cut inside <details> closes the block, and drops a block it empties', () => {
  const block = (heading: string, ...entries: readonly string[]): string =>
    `### ${heading}\n\n<details>\n<summary>${entries.length} entries</summary>\n\n` +
    `${entries.join('\n')}\n\n</details>`;
  const long = `- ${'x'.repeat(400)}`;
  const kept = (...blocks: readonly string[]): string => {
    const changelog = `## [2.0.0] - 2027-01-01\n\n${blocks.join('\n\n')}\n`;
    const notes = rail.releaseNotes({
      changelog,
      version: '2.0.0',
      repo: 'o/r',
      limit: 300,
    });
    const [body, rest] = notes.split('\n\n**These notes are shortened.**');
    assert.ok(rest !== undefined, 'the notes were not shortened');
    return String(body);
  };
  const added = block('Added', '- First.');

  // Cut inside the second block: only that one is still open.
  assert.equal(
    kept(added, block('Fixed', '- Second.', long)),
    `${added}\n\n### Fixed\n\n<details>\n<summary>2 entries</summary>\n\n- Second.\n\n</details>`,
  );
  // Every entry of the second block is cut: its heading and its tags go as well.
  assert.equal(kept(added, block('Fixed', long)), added);
  // Nested blocks are closed one by one.
  const nested =
    '### Fixed\n\n<details>\n\n<details open>\n<summary>a</summary>\n\n- Second.';
  assert.equal(kept(`${nested}\n${long}`), `${nested}\n\n</details>\n\n</details>`);
  // A tag shown as code opens nothing.
  const code = '### Fixed\n\n- Prints `<details>`.\n  ```\n  <details>\n  ```';
  assert.equal(kept(`${code}\n${long}`), code);
});

test('notes: the largest section of the real CHANGELOG fits a GitHub release body', async () => {
  const changelog = await readFile(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
  const notes = rail.releaseNotes({ changelog, version: '0.8.0', repo: 'o/r' });
  assert.ok(notes.length > 50_000 && notes.length < 125_000, String(notes.length));
  const count = (tag: RegExp): number => notes.match(tag)?.length ?? 0;
  assert.equal(count(/^<details>$/gm), count(/^<\/details>$/gm));
});

// ---------------------------------------------------------------------------
// 4. workflows
// ---------------------------------------------------------------------------

/** The text of every `run:` step (block or single line) of a workflow. */
function runScripts(yaml: string): readonly string[] {
  const scripts: string[] = [];
  const lines = yaml.split(/\r?\n/);
  lines.forEach((line, i) => {
    const step = /^(\s*(?:- )?)run:\s*(.*)$/.exec(line);
    if (!step) return;
    const body = [String(step[2])];
    for (const next of lines.slice(i + 1)) {
      if (next.trim() !== '' && next.search(/\S/) <= String(step[1]).length) break;
      body.push(next);
    }
    scripts.push(body.join('\n'));
  });
  return scripts;
}

test('release.yml reads no stored secret and no npm token', async () => {
  const release = await readFile(join(WORKFLOWS, 'release.yml'), 'utf8');
  assert.doesNotMatch(release, /\bsecrets\s*[.[]|NODE_AUTH_TOKEN|NPM_TOKEN|_authToken=/);
  assert.doesNotMatch(release, /^\s*registry-url:/m);
});

test('every workflow pins actions by commit SHA and keeps expressions out of scripts', async () => {
  const files = (await readdir(WORKFLOWS)).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(files.includes('release.yml'));
  for (const file of files) {
    const yaml = await readFile(join(WORKFLOWS, file), 'utf8');
    const uses = [...yaml.matchAll(/^\s*(?:- )?uses:\s*(.+)$/gm)].map((m) =>
      String(m[1]),
    );
    assert.ok(uses.length > 0, `${file}: no actions found`);
    for (const ref of uses) {
      assert.match(ref, /^[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/, `${file}: ${ref}`);
    }
    const scripts = runScripts(yaml);
    assert.ok(scripts.length > 0 || file === 'codeql.yml', `${file}: no scripts found`);
    for (const script of scripts) {
      assert.ok(!script.includes('${{'), `${file}: expression in a script:\n${script}`);
    }
  }
});
