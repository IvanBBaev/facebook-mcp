// Documentation gates (D06; review findings DX-12, DX-21).
//
//   scripts/check-doc-env.mjs   every FB_* name in the user docs is one the code
//                               reads, and a deprecated alias is marked as such;
//   scripts/check-links.mjs     every relative link and #anchor resolves.
//
// Both run over the repository here, so they gate `npm test`. The other tests
// run them over small in-memory documents. Same import convention as
// `src/fitness.test.ts`: the scripts live outside `rootDir`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { SETTING_ALIASES } from './core/settings.js';

/** This file compiles to `build/doc-checks.test.js`, so the root is one level up. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly subject: string;
  readonly message: string;
}

interface Exception {
  readonly file: string;
  readonly subject: string;
  readonly max: number;
  readonly reason: string;
  readonly until?: string;
}

interface LinksModule {
  readonly LINK_EXCEPTIONS: readonly Exception[];
  listFiles(root?: string): string[];
  readText(root: string, path: string): string;
  markdownAnchors(text: string): Set<string>;
  checkLinks(repo: { files: readonly string[]; read: (path: string) => string }): {
    checkedFiles: number;
    checkedLinks: number;
    findings: Finding[];
  };
  applyExceptions(
    findings: readonly Finding[],
    exceptions: readonly Exception[],
  ): { problems: string[]; notices: string[] };
}

interface Names {
  readonly known: ReadonlySet<string>;
  readonly deprecated: ReadonlyMap<string, string>;
  readonly patterns: readonly string[];
}

interface EnvModule {
  readonly ENV_EXCEPTIONS: readonly Exception[];
  parseAliases(source: string): Map<string, string>;
  namesFromCode(root?: string): Names;
  envDocs(files: readonly string[]): string[];
  checkEnvNames(file: string, source: string, names: Names): Finding[];
}

const load = (script: string): Promise<unknown> =>
  import(pathToFileURL(join(REPO_ROOT, 'scripts', script)).href);
const links = (await load('check-links.mjs')) as LinksModule;
const docEnv = (await load('check-doc-env.mjs')) as EnvModule;

const names = docEnv.namesFromCode();

/** Findings for an in-memory repository, as `file:line subject`. */
function broken(repo: Readonly<Record<string, string>>): string[] {
  return links
    .checkLinks({ files: Object.keys(repo).sort(), read: (path) => repo[path] ?? '' })
    .findings.map((f) => `${f.file}:${f.line} ${f.subject}`);
}

/** Rejected names of one document, as `line name`. */
function rejected(source: string, file = 'README.md'): string[] {
  return docEnv
    .checkEnvNames(file, source, names)
    .map((f) => `${String(f.line)} ${f.subject}`);
}

// ---------------------------------------------------------------------------
// The repository
// ---------------------------------------------------------------------------

test('every relative link and anchor in the repository docs resolves', () => {
  const files = links.listFiles();
  const result = links.checkLinks({
    files,
    read: (path) => links.readText(REPO_ROOT, path),
  });
  // A walk or a pattern that silently finds nothing would pass everything.
  assert.ok(files.includes('README.md') && files.includes('docs/index.html'));
  assert.ok(result.checkedLinks > 200, `only ${result.checkedLinks} links found`);
  const { problems } = links.applyExceptions(result.findings, links.LINK_EXCEPTIONS);
  assert.deepEqual(problems, []);
});

test('every FB_* name in the user docs is one the code reads', () => {
  const docs = docEnv.envDocs(links.listFiles());
  assert.ok(docs.includes('docs/runbooks/onboarding.md'));
  assert.ok(!docs.some((doc) => /^docs\/(?:analysis|reviews)\//.test(doc)));
  const findings = docs.flatMap((doc) =>
    docEnv.checkEnvNames(doc, links.readText(REPO_ROOT, doc), names),
  );
  const { problems } = links.applyExceptions(findings, docEnv.ENV_EXCEPTIONS);
  assert.deepEqual(problems, []);
});

test('the names come from the code: settings, aliases, smoke and recorder', () => {
  assert.deepEqual(
    [...names.deprecated],
    SETTING_ALIASES.map((alias) => [alias.deprecated, alias.name]),
  );
  for (const name of [
    'FB_PAGE_ID',
    'FB_SETUP_TOKEN',
    'FB_HTTP_BEARER',
    'FB_SMOKE',
    'FB_SMOKE_TEST_PAGE_ID',
    'FB_RECORD_FIXTURE',
  ]) {
    assert.ok(names.known.has(name), name);
  }
  assert.ok(!names.known.has('FB_HTTP_TOKEN'));
});

// ---------------------------------------------------------------------------
// Env names
// ---------------------------------------------------------------------------

test('an unknown name is reported with its line and a suggestion', () => {
  const [finding] = docEnv.checkEnvNames('README.md', 'a\n\nSet `FB_PAGE_IDS`.\n', names);
  assert.equal(finding?.line, 3);
  assert.match(finding?.message ?? '', /did you mean FB_PAGE_ID\?/);
  // Code blocks count: people copy them.
  assert.deepEqual(rejected('```sh\nFB_NOPE=1 npx x\n```\n'), ['2 FB_NOPE']);
  assert.deepEqual(rejected('**FB_NOPE** and **FB_PAGE** and *FB_PAGE*'), [
    '1 FB_NOPE',
    '1 FB_PAGE',
    '1 FB_PAGE',
  ]);
});

test('profile patterns and families are accepted, near misses are not', () => {
  assert.deepEqual(
    rejected(
      'FB_PROFILE_<NAME>_PAGE_ID FB_PROFILE_ACME_PAGE_ID FB_PROFILE_ACME_TOKEN ' +
        'FB_PROFILE_* FB_PROFILE_ACME_* FB_SMOKE* FB_SMOKE_* FB_* **FB_PAGE_ID**',
    ),
    [],
  );
  assert.deepEqual(
    rejected(
      'FB_PROFILE_ACME FB_PROFILE_<NAME>_ID FB_PROFILE_ACME_PAGE_TOKEN FB_SMOKING_*',
    ),
    [
      '1 FB_PROFILE_ACME',
      '1 FB_PROFILE_<NAME>_ID',
      '1 FB_PROFILE_ACME_PAGE_TOKEN',
      '1 FB_SMOKING_*',
    ],
  );
});

test('a deprecated alias needs the mark and the replacement in the same block', () => {
  assert.deepEqual(rejected('Set `FB_HTTP_TOKEN`.'), ['1 FB_HTTP_TOKEN']);
  assert.deepEqual(
    rejected('`FB_HTTP_BEARER` (formerly\n`FB_HTTP_TOKEN`) is required.'),
    [],
  );
  assert.deepEqual(rejected('`FB_HTTP_TOKEN` is deprecated.'), ['1 FB_HTTP_TOKEN']);
  assert.deepEqual(
    rejected('- deprecated alias of FB_HTTP_BEARER\n- set FB_HTTP_TOKEN\n'),
    ['2 FB_HTTP_TOKEN'],
  );
  assert.deepEqual(rejected('FB_HTTP_BEARER, deprecated:\n\nFB_HTTP_TOKEN'), [
    '3 FB_HTTP_TOKEN',
  ]);
  assert.deepEqual(rejected('FB_PACKAGES_*'), ['1 FB_PACKAGES_*']);
});

test('a table row is read with its header, a fenced line alone', () => {
  const row = '| FB_HTTP_TOKEN | FB_HTTP_BEARER |\n';
  assert.deepEqual(rejected(`| Old name | New name |\n| --- | --- |\n${row}`), []);
  assert.deepEqual(rejected(`| A | B |\n| --- | --- |\n${row}`), ['3 FB_HTTP_TOKEN']);
  assert.deepEqual(
    rejected('```sh\n# deprecated, use FB_HTTP_BEARER\nFB_HTTP_TOKEN=x\n```\n'),
    ['3 FB_HTTP_TOKEN'],
  );
});

test('HTML: placeholders are decoded and the block is the enclosing element', () => {
  const html =
    '<p><code>FB_PROFILE_&lt;NAME&gt;_TOKEN</code></p>\n' +
    '<tr><td>FB_HTTP_TOKEN</td>\n<td>Deprecated alias of <code>FB_HTTP_BEARER</code></td></tr>\n' +
    '<p>Set <code>FB_HTTP_TOKEN</code></p>\n';
  assert.deepEqual(rejected(html, 'docs/index.html'), ['4 FB_HTTP_TOKEN']);
});

test('a user doc that disappears is an error, not a pass', () => {
  assert.throws(() => docEnv.envDocs(['README.md']), /do not exist: SECURITY\.md/);
});

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

test('missing files, wrong case and missing anchors are reported', () => {
  assert.deepEqual(
    broken({
      'README.md':
        '# Top\n[ok](docs/a.md#one) [dir](docs/) [self](#top) [web](https://example.com/x)\n' +
        '[gone](docs/b.md)\n[case](docs/A.md)\n[anchor](docs/a.md#two)\n[self](#nope)\n' +
        '[ref]: docs/c.md\n<img src="logo.png">\n[![i](i.png)](docs/a.md "title")\n' +
        '[out](../x.md) [none](#)\n',
      'docs/a.md': '## One\n[up](../README.md) [root](/README.md)\n',
    }),
    [
      'README.md:3 docs/b.md',
      'README.md:4 docs/A.md',
      'README.md:5 docs/a.md#two',
      'README.md:6 #nope',
      'README.md:7 docs/c.md',
      'README.md:8 logo.png',
      'README.md:9 i.png',
      'README.md:10 ../x.md',
      'README.md:10 #',
    ],
  );
});

test('code and comments are ignored, and masking ends where the code ends', () => {
  assert.deepEqual(
    broken({
      'a.md':
        '```md\n[x](no1.md)\n```\n~~~\n```\n[x](no2.md)\n~~~\n`[x](no3.md)` ``a ` [x](no4.md)``\n' +
        '<!-- [x](no5.md)\n[x](no6.md) -->\n\\[x](no7.md\\)\n' +
        '- a stray ` tick\n- [x](yes1.md) and ` another\n\n[`code`](yes2.md)\n' +
        '1. ```sh\n   [x](no8.md)\n   ```\n   [x](yes3.md)\n',
    }).map((f) => f.replace(/^\S+ /, '')),
    ['yes1.md', 'yes2.md', 'yes3.md'],
  );
});

test('anchors follow the GitHub heading slugs', () => {
  const anchors = links.markdownAnchors(
    [
      '# 7. Hello, *World* & `FB_X`!',
      '## Dup',
      '## Dup ##',
      '## A — B',
      '## [Link](x.md) text',
      '## _Under_ snake_case',
      '## `<NAME>` &amp; more',
      '## Проверка',
      'Setext title',
      '---',
      '> ### Quoted',
      '```',
      '# not a heading',
      '```',
      '<a id="explicit"></a>',
      '| a |',
      '---',
    ].join('\n'),
  );
  assert.deepEqual([...anchors].sort(), [
    '7-hello-world--fb_x',
    'a--b',
    'dup',
    'dup-1',
    'explicit',
    'link-text',
    'name--more',
    'quoted',
    'setext-title',
    'under-snake_case',
    'проверка',
  ]);
});

test('line anchors are checked against the file length', () => {
  assert.deepEqual(
    broken({ 'a.md': '[ok](x.ts#L2) [ok](x.ts#L1-L2) [no](x.ts#L3)', 'x.ts': 'a\nb\n' }),
    ['a.md:1 x.ts#L3'],
  );
});

test('the site page may only link inside docs/', () => {
  assert.deepEqual(
    broken({
      'docs/index.html':
        '<!-- <a href="no.png"> -->\n<script>x = \'<a href="no.png">\'</script>\n' +
        '<main id="m"><a href="#m">a</a><a href="#">top</a><img src="a.png"></main>\n' +
        '<a href="../README.md">b</a>\n<a href="/a.png">c</a>\n<a href="#gone">d</a>\n',
      'docs/a.png': '',
      'README.md': '',
    }),
    [
      'docs/index.html:4 ../README.md',
      'docs/index.html:5 /a.png',
      'docs/index.html:6 #gone',
    ],
  );
});

test('a change fragment links from the root, where it is folded', () => {
  const repo = {
    'changes/unreleased/README.md': '[x](docs/a.md)',
    'changes/unreleased/c01.md': '[x](docs/a.md)',
    'docs/a.md': '',
  };
  assert.deepEqual(broken(repo), ['changes/unreleased/README.md:1 docs/a.md']);
});

test('files are read with CRLF and listed with forward slashes', () => {
  const root = mkdtempSync(join(tmpdir(), 'doc-checks-'));
  try {
    mkdirSync(join(root, 'docs', 'ai'), { recursive: true });
    mkdirSync(join(root, 'node_modules'));
    writeFileSync(
      join(root, 'docs', 'a.md'),
      '# One\r\n\r\nTwo\r\n===\r\n\r\n```\r\n[x](no.md)\r\n```\r\n\r\n[x](#one) [x](#two) [x](no.md)\r\n',
    );
    writeFileSync(join(root, 'docs', 'ai', 'local.md'), '');
    writeFileSync(join(root, 'node_modules', 'x.md'), '');
    writeFileSync(join(root, 'WORKLOG.md'), '');
    const files = links.listFiles(root);
    assert.deepEqual(files, ['docs/a.md']);
    const text = links.readText(root, 'docs/a.md');
    assert.deepEqual(broken({ 'docs/a.md': text }), ['docs/a.md:10 no.md']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Exceptions
// ---------------------------------------------------------------------------

test('exceptions only shrink; one that waits for a task may already be unused', () => {
  const finding = { file: 'a.md', line: 1, subject: 'x', message: 'bad' };
  const exception = { file: 'a.md', subject: 'x', max: 1, reason: 'test' };
  const outcome = (findings: Finding[], exceptions: Exception[]): number[] => {
    const { problems, notices } = links.applyExceptions(findings, exceptions);
    return [problems.length, notices.length];
  };
  assert.deepEqual(outcome([finding], [exception]), [0, 0]);
  assert.deepEqual(outcome([finding, finding], [exception]), [1, 0]);
  assert.deepEqual(outcome([{ ...finding, file: 'b.md' }], [exception]), [2, 0]);
  assert.deepEqual(outcome([], [exception]), [1, 0]);
  assert.deepEqual(outcome([], [{ ...exception, until: 'D03' }]), [0, 1]);
});
