// github-annotations.mjs — GitHub Actions workflow commands for the CI scripts.
//
// The job logs of a public repository need a GitHub login; check-run annotations do
// not. A script that prints its verdict as `::error::` lines makes a red run
// diagnosable from the outside. Used by `coverage-ratchet.mjs` and
// `ci-test-reporter.mjs`.

import { stripVTControlCharacters } from 'node:util';

/**
 * GitHub keeps 10 annotations per type per step and drops the rest. The runner may
 * add its own "Process completed with exit code 1", so one slot stays free.
 */
export const MAX_ANNOTATIONS = 9;

/** Longest annotation message, well under the runner's own limit. */
const MAX_MESSAGE_CHARS = 4000;

/** True inside a GitHub Actions job. */
export function inGitHubActions(env = process.env) {
  return env.GITHUB_ACTIONS === 'true';
}

/**
 * Text as workflow-command data. With CR and LF escaped it cannot start a new line,
 * and so cannot start a command of its own.
 */
export function escapeData(text) {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

/** Drop colours and cut to the message limit. */
function clean(text) {
  const plain = stripVTControlCharacters(text);
  return plain.length > MAX_MESSAGE_CHARS
    ? `${plain.slice(0, MAX_MESSAGE_CHARS)}...`
    : plain;
}

/**
 * One workflow command per message, at most {@link MAX_ANNOTATIONS}. When there are
 * more, the last annotation lists all the remaining ones, so none disappears.
 *
 * @param {'error' | 'warning'} level
 * @param {readonly string[]} messages
 * @returns {string[]} lines without a trailing newline
 */
export function annotationLines(level, messages) {
  const shown =
    messages.length <= MAX_ANNOTATIONS
      ? messages
      : [
          ...messages.slice(0, MAX_ANNOTATIONS - 1),
          [
            `${messages.length - MAX_ANNOTATIONS + 1} more:`,
            ...messages.slice(MAX_ANNOTATIONS - 1),
          ].join('\n'),
        ];
  return shown.map((message) => `::${level}::${escapeData(clean(message))}`);
}
