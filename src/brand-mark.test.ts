// The project mark (D09, finding LEG-03).
//
// The favicon, the header mark and the social banner once redrew the Facebook
// "f". They now share one original mark. These tests keep the three copies the
// same and keep Meta's blue out of the site and the banner.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** This file compiles to `build/brand-mark.test.js`, so the root is one level up. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts: string[]): string =>
  readFileSync(join(REPO_ROOT, ...parts), 'utf8');

const site = read('docs', 'index.html');
const banner = read('docs', 'assets', 'og-banner.svg');

/** The page with a socket, and the tool waiting in front of it. */
const PAGE_PATH = 'M12 8h16l12 12v4a12 12 0 0 0 0 24v8H12z';
const TOOL_DOT = /<circle cx=["']44["'] cy=["']36["'] r=["']8["']/;

test('the favicon, the header mark and the banner draw the same mark', () => {
  const favicon = /rel="icon"\s+href="data:image\/svg\+xml,([^"]+)"/.exec(site)?.[1];
  const header = /<span class="mark"[^>]*>([\s\S]*?)<\/span>/.exec(site)?.[1];
  assert.ok(favicon, 'no inline favicon in docs/index.html');
  assert.ok(header, 'no header mark in docs/index.html');
  for (const [name, svg] of [
    ['favicon', decodeURIComponent(favicon)],
    ['header mark', header],
    ['og-banner.svg', banner],
  ] as const) {
    assert.ok(svg.includes(PAGE_PATH), `${name}: the page shape differs`);
    assert.match(svg, TOOL_DOT, `${name}: the tool dot differs`);
  }
});

test("the site and the banner do not use Meta's blue", () => {
  for (const text of [site, banner]) {
    assert.doesNotMatch(text, /(?:#|%23)(?:1877f2|0866ff)|rgba\(24, 119, 242/i);
  }
});
