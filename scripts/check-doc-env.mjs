#!/usr/bin/env node
// check-doc-env.mjs — FB_* names in the user docs match the code (D06, DX-12).
//
// Purpose
//   The generated tables follow a renamed setting by themselves; prose does not.
//   This check fails when a user-facing doc names an FB_* variable that nothing
//   reads, or uses a deprecated spelling without saying so.
//   `src/doc-checks.test.ts` runs it over the repository, so it gates `npm test`.
//
// Where the names come from (there is no list in this file)
//   settings, FB_PROFILE_<NAME>_*   scripts/metadata.config.mjs, which
//                                   src/metadata.test.ts keeps in lockstep with
//                                   src/core/settings.ts
//   deprecated aliases              SETTING_ALIASES in src/core/settings.ts
//   smoke variables                 scripts/smoke/plan.mjs
//   the fixture recorder's gate     scripts/record-fixture.mjs
//
// What a doc may write
//   FB_PAGE_ID                      a known name
//   FB_PROFILE_ACME_PAGE_ID         an instance of a documented pattern
//   FB_SMOKE_*                      a family that has at least one member
//   FB_HTTP_TOKEN                   a deprecated alias, only where the same
//                                   paragraph, list item or table row (with its
//                                   header) says so and names the replacement
//
// Usage
//   node scripts/check-doc-env.mjs    print the problems; exit 1 if there are any

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyExceptions,
  fencedLines,
  lineAt,
  listFiles,
  readText,
  REPO_ROOT,
  report,
} from './check-links.mjs';
import { dynamicEnv, env } from './metadata.config.mjs';
import { RECORD_GATE_VAR } from './record-fixture.mjs';
import { closestName, knownSmokeVars } from './smoke/plan.mjs';

/** The user-facing docs. The analysis and review corpus is history, not a manual. */
export const ENV_DOCS = Object.freeze([
  'README.md',
  'SECURITY.md',
  'PRIVACY.md',
  'SUPPORT.md',
  'CONTRIBUTING.md',
  'docs/README.md',
  'docs/index.html',
  'docs/verification.md',
  'scripts/smoke/README.md',
]);
const ENV_DOC_DIR = 'docs/runbooks/';

/**
 * Names a doc may use although the check rejects them; see `Exception` in
 * check-links.mjs. An entry without `until` fails once it is unused.
 * @type {readonly import('./check-links.mjs').Exception[]}
 */
export const ENV_EXCEPTIONS = Object.freeze([
  {
    file: 'scripts/smoke/README.md',
    subject: 'FB_SMOKE_TEST_PAGEID',
    max: 1,
    reason: 'the example of a misspelt name that the smoke preflight corrects',
  },
]);

/**
 * @typedef {object} Names
 * @property {ReadonlySet<string>} known              Current names.
 * @property {ReadonlyMap<string, string>} deprecated Old name -> replacement.
 * @property {readonly string[]} patterns             `FB_PROFILE_<NAME>_PAGE_ID` ...
 */

/** `SETTING_ALIASES`, read from the source so that no build is needed. */
export function parseAliases(settingsSource) {
  const entry = /\{\s*name:\s*'(FB_\w+)',\s*deprecated:\s*'(FB_\w+)',?\s*\}/g;
  return new Map([...settingsSource.matchAll(entry)].map((m) => [m[2], m[1]]));
}

/** @returns {Names} */
export function namesFromCode(root = REPO_ROOT) {
  const deprecated = parseAliases(readText(root, 'src/core/settings.ts'));
  const names = [...env.map((v) => v.name), ...knownSmokeVars(), RECORD_GATE_VAR];
  return {
    known: new Set(names.filter((name) => !deprecated.has(name))),
    deprecated,
    patterns: dynamicEnv.map((v) => v.pattern),
  };
}

/** The docs to check. A listed file that is gone is an error, not a pass. */
export function envDocs(files) {
  const missing = ENV_DOCS.filter((doc) => !files.includes(doc));
  if (missing.length > 0) {
    throw new Error(`ENV_DOCS lists files that do not exist: ${missing.join(', ')}`);
  }
  return files.filter(
    (file) =>
      ENV_DOCS.includes(file) || (file.startsWith(ENV_DOC_DIR) && file.endsWith('.md')),
  );
}

// ---------------------------------------------------------------------------
// Names in a text
// ---------------------------------------------------------------------------

const NAME = /(?<![A-Za-z0-9_])FB_(?:[A-Za-z0-9_]|<[A-Za-z_]+>)*(?:\*(?!\*))?/g;

/** @returns {{ name: string, index: number }[]} */
export function findNames(text) {
  return [...text.matchAll(NAME)].map((m) => ({
    // In `*FB_X*` the final star is emphasis, not a wildcard.
    name: text[m.index - 1] === '*' ? m[0].replace(/\*$/, '') : m[0],
    index: m.index,
  }));
}

/** @returns {'ok' | 'deprecated' | 'unknown'} */
function classify(written, { known, deprecated, patterns }) {
  const name = written.replace(/<\w+>/g, '<NAME>');
  const shapes = patterns.map((pattern) => pattern.split('<NAME>'));
  if (/[_*]$/.test(name)) {
    const prefix = name.replace(/\*$/, '');
    const isFamily =
      [...known, ...patterns].some((candidate) => candidate.startsWith(prefix)) ||
      shapes.some(([head]) => prefix.startsWith(head) && !prefix.includes('<'));
    if (isFamily) return 'ok';
    return [...deprecated.keys()].some((old) => old.startsWith(prefix))
      ? 'deprecated'
      : 'unknown';
  }
  if (known.has(name) || patterns.includes(name)) return 'ok';
  if (deprecated.has(name)) return 'deprecated';
  const isInstance = shapes.some(([head, tail]) => {
    if (name.includes('<') || !name.startsWith(head) || !name.endsWith(tail))
      return false;
    const profile = name.slice(head.length, -tail.length);
    // FB_PROFILE_ACME_PAGE_TOKEN parses as the token of a profile "acme_page";
    // settings.ts calls that the natural misspelling of FB_PROFILE_ACME_TOKEN.
    return profile !== '' && !(tail === '_TOKEN' && profile.endsWith('_PAGE'));
  });
  return isInstance ? 'ok' : 'unknown';
}

// ---------------------------------------------------------------------------
// The block around a name
// ---------------------------------------------------------------------------

const HTML_BLOCK =
  /<\/?(?:tr|li|p|h[1-6]|div|section|table|thead|tbody|ul|ol|dl|dt|dd|pre|details|summary|blockquote|script|main|header|footer|nav|article|aside)\b[^>]*>/gi;

function htmlBlock(text, index) {
  let start = 0;
  for (const m of text.matchAll(HTML_BLOCK)) {
    if (m.index > index) return text.slice(start, m.index);
    start = m.index + m[0].length;
  }
  return text.slice(start);
}

const isRow = (line) => /^\s*\|/.test(line);
const isItem = (line) => /^\s*(?:[-*+]|\d+[.)])\s/.test(line);

/** Table row plus header, list item or paragraph; one line inside a fence. */
function markdownBlock(lines, fenced, at) {
  if (fenced[at]) return lines[at];
  let start = at;
  if (isRow(lines[at])) {
    while (start > 0 && isRow(lines[start - 1])) start -= 1;
    return `${lines[start]}\n${lines[at]}`;
  }
  const breaks = (i) =>
    lines[i] === undefined ||
    fenced[i] ||
    /^\s*(?:$|#{1,6}\s)/.test(lines[i]) ||
    isRow(lines[i]);
  while (!isItem(lines[start]) && !breaks(start - 1)) start -= 1;
  let end = at + 1;
  while (!breaks(end) && !isItem(lines[end])) end += 1;
  return lines.slice(start, end).join('\n');
}

const MARKS_DEPRECATION = /\b(?:deprecated|formerly|renamed|old name)\b/i;

/**
 * Check one document.
 *
 * @param {string} file
 * @param {string} source
 * @param {Names} names
 * @returns {import('./check-links.mjs').Finding[]}
 */
export function checkEnvNames(file, source, names) {
  const isHtml = file.endsWith('.html');
  const text = isHtml ? source.replace(/&lt;(\w+)&gt;/g, '<$1>') : source;
  const lines = text.split('\n');
  const fenced = isHtml ? [] : fencedLines(text);
  const findings = [];
  for (const { name, index } of findNames(text)) {
    const kind = classify(name, names);
    if (kind === 'ok') continue;
    const line = lineAt(text, index);
    let message;
    if (kind === 'unknown') {
      const guess = closestName(name, names.known);
      message = `nothing reads this variable${guess === undefined ? '' : `; did you mean ${guess}?`}`;
    } else {
      const block = isHtml
        ? htmlBlock(text, index).replace(/<\/?[a-z][^>]*>/gi, '')
        : markdownBlock(lines, fenced, line - 1);
      const replacement = names.deprecated.get(name);
      const inBlock = new Set(findNames(block).map((found) => found.name));
      if (MARKS_DEPRECATION.test(block) && inBlock.has(replacement)) continue;
      message =
        replacement === undefined
          ? 'this family has only deprecated names'
          : `deprecated alias; write ${replacement}, or say here that it is deprecated and name ${replacement}`;
    }
    findings.push({ file, line, subject: name, message });
  }
  return findings;
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const names = namesFromCode();
  const docs = envDocs(listFiles());
  const findings = docs.flatMap((doc) =>
    checkEnvNames(doc, readText(REPO_ROOT, doc), names),
  );
  process.exitCode = report(
    'check-doc-env',
    `${docs.length} docs against ${names.known.size} known names`,
    applyExceptions(findings, ENV_EXCEPTIONS),
  );
}
