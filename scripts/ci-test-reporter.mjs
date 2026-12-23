// ci-test-reporter.mjs — the test reporter of `npm run test:coverage`.
//
// Outside GitHub Actions it prints exactly what Node prints without a reporter: spec
// on a terminal and on Node 23+, TAP on an older Node without a terminal.
//
// Inside GitHub Actions it also turns every failed test into an `::error::`
// annotation (see `github-annotations.mjs`). It reads the runner's structured events,
// not its text, so the TAP and spec formats and the operating system do not matter. A
// reporter only observes: Node decides the exit code.
//
// Test names, messages and output are untrusted here: a line such as
// `::error::...` or `::add-path::...` inside them would be executed by the Actions
// runner. The whole report is therefore printed between `::stop-commands::<token>`
// and `::<token>::`, and the annotations follow after it.

import { randomUUID } from 'node:crypto';
import { relative, resolve, sep } from 'node:path';
import { Readable, pipeline } from 'node:stream';
import { spec, tap } from 'node:test/reporters';

import { annotationLines, inGitHubActions } from './github-annotations.mjs';

/** The reporter Node itself would choose. */
export function defaultFormat(
  isTTY = process.stdout.isTTY === true,
  nodeVersion = process.versions.node,
) {
  return isTTY || Number.parseInt(nodeVersion, 10) >= 23 ? 'spec' : 'tap';
}

/**
 * The first line of an error. Assertion messages often end it with a colon and put
 * the values on the next line ("Expected values to be strictly equal:"), so that line
 * is added.
 */
function firstLine(text) {
  const [first = '', next] = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  return first.endsWith(':') && next !== undefined ? `${first} ${next.trim()}` : first;
}

/**
 * Collects the failures of a run from its events. `record` sees every event;
 * `messages` is one line per failed test, in order.
 */
export function createFailureCollector(cwd = process.cwd()) {
  const failures = [];
  /** First `...Error...` line per file on stderr: why a test file crashed. */
  const crashes = new Map();
  // `test:stderr` names a file relative to the working directory, `test:fail` by its
  // absolute path.
  const display = (file) => relative(cwd, resolve(cwd, file)).split(sep).join('/');
  return {
    record({ type, data }) {
      if (type === 'test:stderr' && data.file !== undefined) {
        const file = display(data.file);
        const line = data.message.split(/\r?\n/).find((l) => /^\s*\w*Error\b/.test(l));
        if (line !== undefined && !crashes.has(file)) crashes.set(file, line.trim());
      }
      if (type !== 'test:fail') return;
      // A failing `todo` test does not fail the run, and a parent that failed only
      // through its subtests would repeat them.
      if (data.todo !== undefined && data.todo !== false) return;
      const error = data.details?.error;
      if (error?.failureType === 'subtestsFailed') return;
      failures.push({ file: data.file, name: data.name, error });
    },
    messages() {
      return failures.map(({ file, name, error }) => {
        const where = file === undefined ? '' : display(file);
        const reason = firstLine(
          String(error?.cause?.message ?? error?.message ?? error),
        );
        // Only a test file that died as a process has an exit code; its test is named
        // after the file.
        const code = error?.exitCode;
        if (code !== undefined && code !== null) {
          return [`${where || name}: ${reason}`, `exit code ${code}`, crashes.get(where)]
            .filter((part) => part !== undefined)
            .join(', ');
        }
        return where === '' ? `${name}: ${reason}` : `${where}: ${name}: ${reason}`;
      });
    },
  };
}

/** The runner's events as report text in the given format. */
function render(events, format) {
  if (format === 'tap') return tap(events);
  // The callback only marks an error as handled; iterating the result rethrows it.
  return pipeline(Readable.from(events), new spec(), () => undefined);
}

/** The report of a run, with annotations when `actions` is set. */
export async function* report(source, { actions, format, token = randomUUID() }) {
  if (!actions) {
    yield* render(source, format);
    return;
  }
  const failures = createFailureCollector();
  async function* observed() {
    for await (const event of source) {
      failures.record(event);
      yield event;
    }
  }
  yield `::stop-commands::${token}\n`;
  try {
    yield* render(observed(), format);
  } finally {
    // The leading newline keeps the token at the start of a line.
    yield `\n::${token}::\n`;
  }
  for (const line of annotationLines('error', failures.messages())) yield `${line}\n`;
}

// An async generator function on purpose: Node calls `new` on a plain function.
export default async function* reporter(source) {
  yield* report(source, { actions: inGitHubActions(), format: defaultFormat() });
}
