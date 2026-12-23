#!/usr/bin/env node
// release-rail.mjs — the release.yml checks that are more than a shell line (R15).
//
// They live here, not inline in the workflow, so `src/release-rail.test.ts` can
// run them against fixtures, failure cases included. A release is the worst
// place to find out that a gate does not fire.
//
// Usage
//   node scripts/release-rail.mjs fragments [--root <dir>]
//       Refuses while changes/unreleased/ still holds fragments, or while the
//       `## [Unreleased]` block of CHANGELOG.md still has text (OPS-13): both
//       mean a change would ship without being in the release's own section.
//   node scripts/release-rail.mjs ci-status --sha <commit> --runs <file.json>
//       Reads a saved `GET /repos/{repo}/actions/workflows/ci.yml/runs` response
//       and requires the newest push-to-main run of that commit to have
//       succeeded (OPS-04).
//   node scripts/release-rail.mjs notes --version <v> --repo <owner/name>
//                                       --out <file> [--root <dir>]
//       Writes the `## [<v>]` section of CHANGELOG.md as the GitHub Release body
//       (D-OPS-7). GitHub appends its generated contributor list to it.
//
// Exit status: 0 passed, 1 refused, 2 usage or input error.

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { listFragments } from './fold-changes.mjs';

/**
 * GitHub rejects a release body over 125,000 characters, and the 0.8.0 section
 * alone is twice that. The margin is for the generated notes GitHub appends.
 */
export const NOTES_LIMIT = 100_000;

/** The gate says no; the CLI prints the message as an annotation and exits 1. */
export class Refusal extends Error {}

/** Bad arguments or unreadable input; exits 2. */
export class InputError extends Error {}

/** The body of the `## [<name>]` section, or undefined when there is none. */
export function changelogSection(changelog, name) {
  const lines = changelog.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((line) => line.startsWith(`## [${name}]`));
  if (start === -1) return undefined;
  let end = lines.findIndex((line, i) => i > start && line.startsWith('## '));
  if (end === -1) end = lines.length;
  return lines
    .slice(start + 1, end)
    .join('\n')
    .trim();
}

/** Throws a Refusal when anything unreleased would ship undocumented. */
export function assertFolded(fragments, changelog) {
  if (fragments.length > 0) {
    throw new Refusal(
      `changes/unreleased/ still holds ${fragments.length} fragment(s): ${fragments.join(', ')}. ` +
        'Run `npm run changelog:fold`, move the text into the release section and merge before tagging.',
    );
  }
  if (changelogSection(changelog, 'Unreleased')) {
    throw new Refusal(
      'the "## [Unreleased]" block of CHANGELOG.md is not empty. Everything on the tagged ' +
        'commit ships, so move that text into the release section before tagging.',
    );
  }
}

/** Throws a Refusal unless CI succeeded on `sha`; returns the run it relied on. */
export function assertCiGreen(response, sha) {
  if (!Array.isArray(response?.workflow_runs)) {
    throw new InputError('the runs file has no "workflow_runs" array');
  }
  // The query already filters; repeated here so that a changed or ignored query
  // parameter cannot make some other commit's green run count for this one.
  const [run] = response.workflow_runs
    .filter(
      (r) =>
        r.path === '.github/workflows/ci.yml' &&
        r.head_sha === sha &&
        r.event === 'push' &&
        r.head_branch === 'main',
    )
    .sort((a, b) => b.run_number - a.run_number);
  if (!run) {
    throw new Refusal(
      `CI never ran on ${sha} as a push to main. Tag the exact commit that was pushed to main ` +
        '(only the last commit of a push gets a run).',
    );
  }
  if (run.status !== 'completed') {
    throw new Refusal(
      `CI is still ${run.status} on ${sha}: ${run.html_url}. Wait for it, then re-run this job.`,
    );
  }
  if (run.conclusion !== 'success') {
    throw new Refusal(
      `CI concluded "${run.conclusion}" on ${sha}: ${run.html_url}. A red commit is not released.`,
    );
  }
  return run;
}

/** A section heading, or an opened `<details>` with its summary, that ends the text. */
const EMPTY_TAIL =
  /(?:^|\n)(?:### [^\n]*|(<details\b[^>]*>)\s*(?:<summary\b[^>]*>(?:(?!<\/summary>)[\s\S])*<\/summary>)?)$/;

/**
 * The longest prefix within `limit` that ends before a top-level bullet or heading.
 * A `<details>` block the cut leaves open is closed; otherwise it would hide
 * everything that follows it on the releases page.
 */
function cutAtEntry(text, limit) {
  let offset = 0;
  let cut = 0;
  let open = 0;
  let openAtCut = 0;
  let fenced = false;
  for (const line of text.split('\n')) {
    if (offset > limit) break;
    if (/^\s*```/.test(line)) fenced = !fenced;
    else if (!fenced) {
      if (/^(?:- |### )/.test(line)) {
        cut = offset;
        openAtCut = open;
      }
      // A tag inside inline code is text, not markup.
      for (const [, slash] of line
        .replace(/`[^`]*`/g, '')
        .matchAll(/<(\/?)details\b[^>]*>/gi)) {
        open += slash ? -1 : 1;
      }
    }
    offset += line.length + 1;
  }
  // A heading or a block whose entries were all cut says nothing; drop it too.
  let kept = text.slice(0, cut).trimEnd();
  for (let tail = EMPTY_TAIL.exec(kept); tail; tail = EMPTY_TAIL.exec(kept)) {
    if (tail[1]) openAtCut -= 1;
    kept = kept.slice(0, tail.index).trimEnd();
  }
  return kept + '\n\n</details>'.repeat(openAtCut);
}

/** Builds the GitHub Release body from the CHANGELOG section of `version`. */
export function releaseNotes({ changelog, version, repo, limit = NOTES_LIMIT }) {
  const section = changelogSection(changelog, version);
  if (section === undefined) {
    throw new Refusal(`CHANGELOG.md has no "## [${version}]" section`);
  }
  if (section === '') {
    throw new Refusal(`the "## [${version}]" section of CHANGELOG.md is empty`);
  }
  // Repository-relative links do not resolve on the releases page.
  const blob = `https://github.com/${repo}/blob/v${version}`;
  const body = section.replace(
    /\]\((?![a-z][a-z0-9+.-]*:|#|\/)(?:\.\/)?([^)\s]+)\)/gi,
    `](${blob}/$1)`,
  );
  if (body.length <= limit) return `${body}\n`;
  return (
    `${cutAtEntry(body, limit)}\n\n` +
    `**These notes are shortened.** The complete list is in [CHANGELOG.md](${blob}/CHANGELOG.md).\n`
  );
}

const COMMANDS = {
  fragments: [],
  'ci-status': ['sha', 'runs'],
  notes: ['version', 'repo', 'out'],
};

function parseArgs([command, ...rest]) {
  const required = Object.hasOwn(COMMANDS, command ?? '') ? COMMANDS[command] : undefined;
  if (!required) {
    throw new InputError(`expected one of: ${Object.keys(COMMANDS).join(', ')}`);
  }
  const opts = { root: resolve(dirname(fileURLToPath(import.meta.url)), '..') };
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i].replace(/^--/, '');
    if (!rest[i].startsWith('--') || ![...required, 'root'].includes(name)) {
      throw new InputError(`unknown argument for ${command}: ${rest[i]}`);
    }
    if (!rest[i + 1]) throw new InputError(`--${name} needs a value`);
    opts[name] = rest[i + 1];
  }
  for (const name of required) {
    if (!opts[name]) throw new InputError(`${command} needs --${name}`);
  }
  return { command, opts };
}

async function main(argv) {
  const { command, opts } = parseArgs(argv);
  const readChangelog = () => readFile(join(opts.root, 'CHANGELOG.md'), 'utf8');

  if (command === 'fragments') {
    assertFolded(await listFragments(opts.root), await readChangelog());
    console.log('No unreleased fragments or changelog text are left behind.');
  } else if (command === 'ci-status') {
    const run = assertCiGreen(JSON.parse(await readFile(opts.runs, 'utf8')), opts.sha);
    console.log(`CI succeeded on ${opts.sha}: ${run.html_url}`);
  } else {
    const notes = releaseNotes({ changelog: await readChangelog(), ...opts });
    await writeFile(opts.out, notes, 'utf8');
    console.log(`Release notes for ${opts.version}: ${notes.length} characters.`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::release-rail: ${error.message}`);
    process.exit(error instanceof Refusal ? 1 : 2);
  });
}
