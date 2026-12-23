// Tests for the CI diagnostics: `scripts/github-annotations.mjs` and
// `scripts/ci-test-reporter.mjs`. A failed test must become an annotation, while the
// report, the exit code and the runner's command parser stay unaffected.
//
// Same import convention as `src/coverage-ratchet.test.ts`: the scripts live outside
// `rootDir`, so they are loaded the way Node loads them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** This file compiles to `build/ci-test-reporter.test.js`, so the root is one level up. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPORTER_URL = pathToFileURL(
  join(REPO_ROOT, 'scripts', 'ci-test-reporter.mjs'),
).href;

interface TestEvent {
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>>;
}

type Format = 'spec' | 'tap';

interface ReporterModule {
  defaultFormat(isTTY: boolean, nodeVersion: string): Format;
  createFailureCollector(cwd: string): {
    record(event: TestEvent): void;
    messages(): string[];
  };
}

interface AnnotationsModule {
  readonly MAX_ANNOTATIONS: number;
  escapeData(text: string): string;
  annotationLines(level: 'error' | 'warning', messages: readonly string[]): string[];
}

const reporter = (await import(REPORTER_URL)) as ReporterModule;
const annotations = (await import(
  pathToFileURL(join(REPO_ROOT, 'scripts', 'github-annotations.mjs')).href
)) as AnnotationsModule;

const CWD = resolve('work');

function fail(name: string, error: unknown, extra: object = {}): TestEvent {
  const file = join(CWD, 'build', 'a.test.js');
  return { type: 'test:fail', data: { name, file, details: { error }, ...extra } };
}

function messagesOf(...events: TestEvent[]): string[] {
  const collector = reporter.createFailureCollector(CWD);
  for (const event of events) collector.record(event);
  return collector.messages();
}

test('annotations: data is escaped, so a message cannot open a command of its own', () => {
  assert.equal(annotations.escapeData('50%\r\n::error::x'), '50%25%0D%0A::error::x');
  assert.deepEqual(annotations.annotationLines('error', ['\u001b[31mred\u001b[0m\nx']), [
    '::error::red%0Ax',
  ]);
});

test('annotations: past the GitHub cap the last one lists all the rest', () => {
  const max = annotations.MAX_ANNOTATIONS;
  assert.ok(max < 10, 'the runner needs a slot for its own annotation');
  const names = Array.from({ length: max + 3 }, (_, i) => `m${String(i)}`);
  assert.equal(annotations.annotationLines('error', names.slice(0, max)).length, max);
  const lines = annotations.annotationLines('error', names);
  assert.equal(lines.length, max);
  assert.equal(lines.at(-1), `::error::4 more:%0A${names.slice(max - 1).join('%0A')}`);
});

test('reporter: a failure is its file, its name and the first line of the error', () => {
  assert.deepEqual(
    messagesOf(
      { type: 'test:pass', data: { name: 'fine' } },
      fail('plain', { cause: new Error('boom\nsecond line') }),
      fail('values', { cause: new Error('Expected strictly equal:\n\n1 !== 2\n') }),
      fail('string', { message: 'thrown text', cause: 'thrown text' }),
      fail('no file', { message: 'm' }, { file: undefined }),
    ),
    [
      'build/a.test.js: plain: boom',
      'build/a.test.js: values: Expected strictly equal: 1 !== 2',
      'build/a.test.js: string: thrown text',
      'no file: m',
    ],
  );
});

test('reporter: a todo and a parent of failed subtests are not failures of their own', () => {
  assert.deepEqual(
    messagesOf(
      fail('todo', { message: 'm' }, { todo: true }),
      fail('parent', { message: '1 subtest failed', failureType: 'subtestsFailed' }),
    ),
    [],
  );
});

test('reporter: a crashed test file reports its exit code and the error on stderr', () => {
  const file = join('build', 'a.test.js');
  assert.deepEqual(
    messagesOf(
      { type: 'test:stderr', data: { file, message: 'throw new Error("x");\n' } },
      { type: 'test:stderr', data: { file, message: 'TypeError: load crash\n' } },
      { type: 'test:stderr', data: { file, message: 'Error: later\n' } },
      fail(file, { message: 'test failed', exitCode: 1 }),
    ),
    ['build/a.test.js: test failed, exit code 1, TypeError: load crash'],
  );
});

test('reporter: outside Actions the format is the one Node would choose', () => {
  assert.equal(reporter.defaultFormat(true, '22.22.2'), 'spec');
  assert.equal(reporter.defaultFormat(false, '22.22.2'), 'tap');
  assert.equal(reporter.defaultFormat(false, '24.15.0'), 'spec');
});

const HOSTILE = `import { test } from 'node:test';
test('hostile', () => {
  console.log('::error::from stdout');
  throw new Error('first\\n::error::from message');
});
`;

for (const format of ['tap', 'spec'] as const) {
  test(`reporter: end to end over ${format}, the exit code and the report survive`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-test-reporter-'));
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    writeFileSync(join(dir, 'bad.test.mjs'), HOSTILE);
    writeFileSync(join(dir, 'good.test.mjs'), "import 'node:test';\n");
    // Pins the format, which otherwise follows the Node version running this test.
    writeFileSync(
      join(dir, 'reporter.mjs'),
      `import { report } from ${JSON.stringify(REPORTER_URL)};
export default async function* (source) {
  const actions = process.env.GITHUB_ACTIONS === 'true';
  yield* report(source, { actions, format: '${format}', token: 'TOKEN' });
}
`,
    );
    const run = (file: string, actions: boolean) => {
      const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_ACTIONS: String(actions) };
      // Set by the runner of this very test; a nested runner would report to it.
      delete env['NODE_TEST_CONTEXT'];
      const args = ['--test', '--test-reporter=./reporter.mjs', file];
      const child = spawnSync(process.execPath, args, {
        cwd: dir,
        encoding: 'utf8',
        env,
        timeout: 60_000,
      });
      return { status: child.status, lines: child.stdout.split(/\r?\n/) };
    };

    const bad = run('bad.test.mjs', true);
    assert.equal(bad.status, 1);
    assert.equal(bad.lines[0], '::stop-commands::TOKEN');
    const resumed = bad.lines.indexOf('::TOKEN::');
    // Everything a test wrote is printed while the runner ignores commands.
    assert.match(bad.lines.slice(1, resumed).join('\n'), /::error::from stdout/);
    assert.deepEqual(bad.lines.slice(resumed + 1), [
      '::error::bad.test.mjs: hostile: first',
      '',
    ]);

    const good = run('good.test.mjs', true);
    assert.equal(good.status, 0);
    assert.deepEqual(good.lines.slice(good.lines.indexOf('::TOKEN::') + 1), ['']);

    const local = run('bad.test.mjs', false);
    assert.equal(local.status, 1);
    assert.doesNotMatch(local.lines.join('\n'), /TOKEN|hostile: first/);
  });
}
