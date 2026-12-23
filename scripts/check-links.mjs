#!/usr/bin/env node
// check-links.mjs — relative links and #anchors in the docs resolve (D06, DX-21).
//
// Purpose
//   Every relative link in the Markdown files and in docs/index.html must name a
//   file or directory of the repository, and every #anchor must name a heading
//   or an explicit id in its target. `src/doc-checks.test.ts` runs this over the
//   repository, so a broken link fails `npm test`.
//
//   Offline: links with a scheme (https:, mailto:, ...) are never fetched and
//   never reported. Fenced code, code spans and comments are ignored. Paths are
//   compared case-sensitively, as GitHub does, also on macOS and Windows.
//   docs/index.html is served from docs/ by GitHub Pages, so its links may not
//   leave that directory.
//
//   Not covered: indented code blocks are read as text, and a reference link
//   whose definition is missing is not reported (it renders as plain text).
//
// Files are found by walking the tree, not by asking git: the check must work in
// a tarball and in a shallow clone. SKIP_* below stands in for .gitignore and for
// the local-only harness files.
//
// Usage
//   node scripts/check-links.mjs      print the problems; exit 1 if there are any

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The GitHub Pages site: this page, served with its directory as the root. */
export const SITE_PAGE = 'docs/index.html';

/** Change fragments are folded into CHANGELOG.md, so their links start at the root. */
const FRAGMENT = /^changes\/unreleased\/(?!README\.md$)[^/]+\.md$/;

/**
 * @typedef {object} Finding
 * @property {string} file     Repo-relative POSIX path.
 * @property {number} line     1-based.
 * @property {string} subject  The link target or variable name, as written.
 * @property {string} message
 *
 * @typedef {object} Exception
 * @property {string} file     Exact file of the finding.
 * @property {string} subject  Exact subject of the finding.
 * @property {number} max      Findings covered; one more fails.
 * @property {string} reason
 * @property {string} [until]  Task that removes the cause. Such an entry may be
 *   unused (the task has merged) without failing; any other unused entry fails.
 */

/**
 * Known broken links. Remove an entry as soon as the check calls it removable.
 * @type {readonly Exception[]}
 */
export const LINK_EXCEPTIONS = Object.freeze([
  {
    file: 'docs/analysis/v3/05-parallel-task-breakdown.md',
    subject: '../../verification.md',
    max: 1,
    reason: 'doc 05 §2 names the verification record before task D03 creates it',
    until: 'D03 (branch task/d02-d05-docs)',
  },
]);

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

const SKIP_ANYWHERE = new Set([
  '.git',
  'node_modules',
  '.claude',
  '.DS_Store',
  'CLAUDE.md',
  'CLAUDE.local.md',
  'WORKLOG.md',
]);
const SKIP_PATHS = new Set(['build', 'coverage', 'docs/ai', '.env']);

/** Every repository file as a sorted list of repo-relative POSIX paths. */
export function listFiles(root = REPO_ROOT) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = dir === '' ? entry.name : `${dir}/${entry.name}`;
      if (SKIP_ANYWHERE.has(entry.name) || SKIP_PATHS.has(path)) continue;
      if (entry.isDirectory()) walk(path);
      else files.push(path);
    }
  };
  walk('');
  return files.sort();
}

/** Read a text file with LF line ends, whatever the checkout uses. */
export function readText(root, path) {
  return readFileSync(join(root, path), 'utf8').replace(/\r\n?/g, '\n');
}

export function lineAt(text, index) {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) {
    line += 1;
  }
  return line;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/** Replace everything but line breaks with spaces, so offsets stay valid. */
const blank = (text) => text.replace(/[^\n]/g, ' ');

const FENCE_OPEN =
  /^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}(?=[^`]*$)|~{3,})/;

/** One boolean per line: inside a fenced code block, the fences included. */
export function fencedLines(text) {
  let fence;
  return text.split('\n').map((line) => {
    if (fence === undefined) {
      fence = FENCE_OPEN.exec(line)?.[1];
      return fence !== undefined;
    }
    const close = /^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
    if (close !== undefined && close[0] === fence[0] && close.length >= fence.length) {
      fence = undefined;
    }
    return true;
  });
}

/** Where a paragraph ends at the latest; a code span cannot cross it. */
const BLOCK_END = /\n(?=[ \t]*(?:\n|[-*+][ \t]|\d+[.)][ \t]|#{1,6}[ \t]|\|))/g;

/**
 * `prose` is the text without fenced code and comments (headings are read from
 * it); `links` also lacks code spans and backslash escapes.
 */
function maskMarkdown(text) {
  const fenced = fencedLines(text);
  const prose = text
    .replace(/^---\n[\s\S]*?\n---(?=\n|$)/, blank)
    .split('\n')
    .map((line, i) => (fenced[i] ? blank(line) : line))
    .join('\n');
  let outProse = '';
  let outLinks = '';
  const token = /\\[^\w\s]|`+|<!--[\s\S]*?(?:-->|$(?![\s\S]))/g;
  let at = 0;
  for (let m = token.exec(prose); m !== null; m = token.exec(prose)) {
    const before = prose.slice(at, m.index);
    let raw = m[0];
    if (raw[0] === '`') {
      BLOCK_END.lastIndex = m.index;
      const limit = BLOCK_END.exec(prose)?.index ?? prose.length;
      const rest = prose.slice(m.index + raw.length, limit);
      const close = new RegExp(`(?<!\`)\`{${raw.length}}(?!\`)`).exec(rest);
      if (close !== null) raw += rest.slice(0, close.index + raw.length);
    }
    outProse += before + (raw.startsWith('<!--') ? blank(raw) : raw);
    outLinks += before + blank(raw);
    at = m.index + raw.length;
    token.lastIndex = at;
  }
  return { prose: outProse + prose.slice(at), links: outLinks + prose.slice(at) };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

function decodeEntities(text) {
  return text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, dec, hex, name) => {
    if (name !== undefined) return ENTITIES[name] ?? all;
    const code = dec === undefined ? Number.parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** What a heading reads as once rendered: no markup, code spans verbatim. */
function renderedText(source) {
  return source
    .split(/(`+)((?:(?!\1)[\s\S])+)\1(?!`)/)
    .map((part, i) => {
      if (i % 3 === 1) return '';
      if (i % 3 === 2) return part;
      return decodeEntities(
        part
          .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
          .replace(/<\/?[a-z][^>]*>/gi, '')
          .replace(
            /(?<![\p{L}\p{N}\\])(_{1,3})(?=\S)(.+?)(?<=\S)\1(?![\p{L}\p{N}])/gu,
            '$2',
          ),
      );
    })
    .join('')
    .replace(/\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, '$1');
}

/** GitHub's heading slug, before duplicates are numbered. */
export function slugify(rendered) {
  return rendered
    .trim()
    .toLowerCase()
    .replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}

const EXPLICIT_ID =
  /<(?:[a-z][\w-]*\b[^>]*?\sid|a\b[^>]*?\sname)\s*=\s*["']([^"']+)["']/gi;
const explicitIds = (text) => [...text.matchAll(EXPLICIT_ID)].map((m) => m[1]);

/** Every anchor GitHub gives a Markdown file. */
export function markdownAnchors(text) {
  const { prose, links } = maskMarkdown(text);
  const anchors = new Set(explicitIds(links));
  const slugs = new Set();
  const add = (source) => {
    const base = slugify(renderedText(source));
    let slug = base;
    for (let n = 1; slugs.has(slug); n += 1) slug = `${base}-${n}`;
    slugs.add(slug);
    anchors.add(slug);
  };
  let paragraph = [];
  for (const raw of prose.split('\n')) {
    const line = raw.replace(/^(?: {0,3}>[ \t]?)+/, '');
    const atx = /^ {0,3}#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (atx !== null) {
      add(atx[1] ?? '');
      paragraph = [];
    } else if (paragraph.length > 0 && /^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) {
      add(paragraph.join(' '));
      paragraph = [];
    } else if (/^\s*(?:$|\||[-*+][ \t]|\d+[.)][ \t])/.test(line)) {
      paragraph = [];
    } else {
      paragraph.push(line.trim());
    }
  }
  return anchors;
}

const INLINE_LINK =
  /\]\(\s*(<[^>\n]*>|(?:[^\s()]|\([^\s()]*\))*)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const REFERENCE = /^[ \t]*(?:>[ \t]?)*\[(?!\^)[^\]\n]+\]:[ \t]*(<[^>\n]*>|\S+)/gm;
const HTML_LINK = /<[a-z][^>]*?\s(?:href|src|poster)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

/** @returns {{ target: string, index: number }[]} in document order */
export function extractLinks(path, text) {
  const isHtml = path.endsWith('.html');
  const source = isHtml ? maskHtml(text) : maskMarkdown(text).links;
  const found = [...source.matchAll(HTML_LINK)].map((m) => ({
    target: decodeEntities(m[1] ?? m[2]).trim(),
    index: m.index,
  }));
  if (!isHtml) {
    for (const m of [...source.matchAll(INLINE_LINK), ...source.matchAll(REFERENCE)]) {
      found.push({ target: m[1].replace(/^<(.*)>$/, '$1'), index: m.index });
    }
  }
  return found.sort((a, b) => a.index - b.index);
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

function maskHtml(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/(<(script|style)\b[^>]*>)([\s\S]*?)(?=<\/\2>)/gi, (_, open, _tag, body) => {
      return open + blank(body);
    });
}

// ---------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

/**
 * Check every Markdown file and the site page.
 *
 * @param {{ files: readonly string[], read: (path: string) => string }} repo
 * @returns {{ checkedFiles: number, checkedLinks: number, findings: Finding[] }}
 */
export function checkLinks({ files, read }) {
  const known = new Set(files);
  for (const file of files) {
    for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) {
      known.add(dir);
    }
  }
  known.add('.');
  const byLowerCase = new Map([...known].map((path) => [path.toLowerCase(), path]));

  const anchorCache = new Map();
  const anchorsOf = (path) => {
    if (!anchorCache.has(path)) {
      const text = read(path);
      anchorCache.set(
        path,
        path.endsWith('.html')
          ? new Set(explicitIds(maskHtml(text)))
          : markdownAnchors(text),
      );
    }
    return anchorCache.get(path);
  };

  /** @returns {string | undefined} what is wrong with the link */
  const problemWith = (from, target) => {
    const isSite = from === SITE_PAGE;
    const [, rawPath, query = '', rawAnchor] = /^([^?#]*)(\?[^#]*)?(?:#(.*))?$/s.exec(
      target,
    );
    const path = safeDecode(rawPath);
    const anchor = rawAnchor === undefined ? undefined : safeDecode(rawAnchor);
    if (path === undefined || (rawAnchor !== undefined && anchor === undefined)) {
      return 'malformed percent-encoding';
    }
    if (target === '' || (target === '#' && !isSite)) return 'the link has no target';

    let resolved = from;
    if (path !== '') {
      if (isSite && path.startsWith('/')) {
        return 'a root-absolute path leaves the project site; use a relative one';
      }
      resolved = path.startsWith('/')
        ? posix.normalize(`.${path}`)
        : posix.join(FRAGMENT.test(from) ? '.' : posix.dirname(from), path);
      resolved = resolved.replace(/(?<=.)\/$/, '');
      if (resolved === '..' || resolved.startsWith('../')) {
        return 'the target is outside the repository';
      }
      if (isSite && !`${resolved}/`.startsWith(`${posix.dirname(SITE_PAGE)}/`)) {
        return `the target is outside ${posix.dirname(SITE_PAGE)}/, which is all the site serves`;
      }
      if (!known.has(resolved)) {
        const actual = byLowerCase.get(resolved.toLowerCase());
        return actual === undefined
          ? `${resolved} does not exist`
          : `${resolved} differs in case from ${actual}`;
      }
    }
    if (anchor === undefined || anchor === '') return undefined;

    const page = [resolved, `${resolved}/README.md`, `${resolved}/index.html`].find(
      (candidate) => /\.(?:md|html)$/.test(candidate) && known.has(candidate),
    );
    const lines = /^L(\d+)(?:C\d+)?(?:-L(\d+)(?:C\d+)?)?$/.exec(anchor);
    if (lines !== null && (page === undefined || query.includes('plain=1'))) {
      if (!files.includes(resolved)) return `${resolved} has no line numbers`;
      const last = Number(lines[2] ?? lines[1]);
      const count = read(resolved).replace(/\n$/, '').split('\n').length;
      return last <= count ? undefined : `${resolved} has only ${count} lines`;
    }
    if (page === undefined) return `${resolved} has no anchors`;
    return anchorsOf(page).has(anchor) ? undefined : `no anchor #${anchor} in ${page}`;
  };

  const pages = files.filter((file) => file.endsWith('.md') || file === SITE_PAGE);
  const findings = [];
  let checkedLinks = 0;
  for (const file of pages) {
    const text = read(file);
    for (const { target, index } of extractLinks(file, text)) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) continue;
      checkedLinks += 1;
      const message = problemWith(file, target);
      if (message !== undefined) {
        findings.push({ file, line: lineAt(text, index), subject: target, message });
      }
    }
  }
  return { checkedFiles: pages.length, checkedLinks, findings };
}

/**
 * Split findings into real problems and excepted ones.
 *
 * @param {readonly Finding[]} findings
 * @param {readonly Exception[]} exceptions
 * @returns {{ problems: string[], notices: string[] }}
 */
export function applyExceptions(findings, exceptions) {
  const used = exceptions.map(() => 0);
  const problems = [];
  for (const { file, line, subject, message } of findings) {
    const i = exceptions.findIndex((e) => e.file === file && e.subject === subject);
    if (i !== -1) used[i] += 1;
    if (i === -1 || used[i] > exceptions[i].max) {
      problems.push(`${file}:${line}  ${subject}  ${message}`);
    }
  }
  const notices = [];
  exceptions.forEach(({ file, subject, max, until }, i) => {
    if (used[i] >= max) return;
    const fix = used[i] === 0 ? 'remove it' : `lower max to ${used[i]}`;
    const text = `exception ${file} ${subject} covers ${used[i]} of ${max}: ${fix}`;
    if (until === undefined) problems.push(text);
    else notices.push(`${text} (was waiting for ${until})`);
  });
  return { problems, notices };
}

/** Print the outcome of a check; the return value is the exit code. */
export function report(name, summary, { problems, notices }) {
  for (const notice of notices) process.stdout.write(`${name}: note: ${notice}\n`);
  for (const problem of problems) process.stderr.write(`${name}: ${problem}\n`);
  if (problems.length > 0) {
    process.stderr.write(`${name}: ${problems.length} problem(s) in ${summary}\n`);
    return 1;
  }
  process.stdout.write(`${name}: ok, ${summary}\n`);
  return 0;
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = checkLinks({
    files: listFiles(),
    read: (path) => readText(REPO_ROOT, path),
  });
  process.exitCode = report(
    'check-links',
    `${result.checkedLinks} relative links in ${result.checkedFiles} files`,
    applyExceptions(result.findings, LINK_EXCEPTIONS),
  );
}
