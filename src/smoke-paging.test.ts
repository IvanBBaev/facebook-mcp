// The sweepers must not take a page the server cut for the end of a listing
// (scripts/smoke/paging.mjs): the marked object behind the cut would be left on
// the test Page or ad account while the run reports it clean.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

type Json = Record<string, unknown>;

interface SweepItem {
  readonly kind: string;
  readonly id: string;
  readonly deleted: boolean;
  readonly reason?: string;
}

interface Sweeper {
  readonly id: string;
  sweep(ctx: unknown): Promise<readonly SweepItem[]>;
}

interface Listing {
  readonly rows: readonly Json[];
  readonly end: string;
}

const smokeFile = (name: string): string =>
  pathToFileURL(
    join(fileURLToPath(new URL('.', import.meta.url)), '..', 'scripts', 'smoke', name),
  ).href;

const { readListing } = (await import(smokeFile('paging.mjs'))) as {
  readListing: (
    callTool: (tool: string, args: Json) => Promise<Json>,
    request: { tool: string; args: Json; pageSize: number; maxPages: number },
    rowsOf: (result: Json) => readonly Json[],
  ) => Promise<Listing>;
};
const registry = (await import(smokeFile('registry.mjs'))) as {
  listSweepers: () => readonly Sweeper[];
};
const nonces = (await import(smokeFile('nonce.mjs'))) as {
  findMarkerNonce: (text: unknown) => string | undefined;
  isMarked: (text: unknown) => boolean;
};
for (const name of ['ads', 'comments', 'posts']) {
  await import(smokeFile(`sweepers/${name}.sweep.mjs`));
}

const NONCE = '20261225t0000z-abcdef';
const MARKED = `smoke [FBMCP-SMOKE ${NONCE}]`;

/** A list tool that keeps at most `fits` rows and withdraws the cursor on a cut. */
function listTool(key: string, all: readonly Json[], fits: number) {
  return (args: Json): Json => {
    const offset = Number(args.after ?? 0);
    const limit = Number(args.limit);
    const page = all.slice(offset, offset + limit);
    if (page.length > fits) return { [key]: page.slice(0, fits), truncated: true };
    const next = offset + limit;
    return next < all.length
      ? { [key]: page, truncated: false, nextCursor: String(next) }
      : { [key]: page, truncated: false };
  };
}

const plain = (count: number): Json[] =>
  Array.from({ length: count }, (_, i) => ({ id: String(i), name: 'x', message: 'x' }));

const read = (tool: (args: Json) => Json, maxPages = 10): Promise<Listing> =>
  readListing(
    (_name, args) => Promise.resolve(tool(args)),
    { tool: 't', args: {}, pageSize: 25, maxPages },
    (result) => result.rows as Json[],
  );

test('readListing repeats a cut page with a smaller limit and misses no row', async () => {
  const { rows, end } = await read(listTool('rows', plain(60), 9));
  assert.equal(end, 'end');
  assert.equal(new Set(rows.map((row) => row.id)).size, 60);
});

test('readListing tells a page bound and withheld rows from the end', async () => {
  assert.equal((await read(listTool('rows', plain(60), 100), 2)).end, 'bound');
  assert.equal((await read(listTool('rows', plain(50), 100), 2)).end, 'end');
  assert.equal((await read(listTool('rows', plain(5), 0))).end, 'cut');
  const always = (): Json => ({ rows: [], nextCursor: 'same' });
  assert.equal((await read(always)).end, 'bound', 'a repeating cursor ends the walk');
});

/** Run one sweeper over in-memory listings; returns what it reported. */
async function sweep(
  id: string,
  lists: Readonly<Record<string, (args: Json) => Json>>,
): Promise<{ items: readonly SweepItem[]; warnings: string[] }> {
  const sweeper = registry.listSweepers().find((entry) => entry.id === id);
  assert.ok(sweeper);
  const warnings: string[] = [];
  const items = await sweeper.sweep({
    nonce: NONCE,
    pages: { testProfile: 'test', testAdAccountId: 'act_1' },
    deleteCap: 100,
    findMarkerNonce: nonces.findMarkerNonce,
    isMarked: nonces.isMarked,
    unwrap: (value: unknown) => value,
    log: { warn: (line: string) => warnings.push(line), step: () => undefined },
    callTool: (tool: string, args: Json) =>
      Promise.resolve(lists[tool]?.(args) ?? { object: { status: 'ARCHIVED' } }),
    archiveAdObject: () => Promise.resolve(),
    applyWrite: () =>
      Promise.resolve({
        applied: { result: { deleted: true, outcomes: [{ ok: true }] } },
      }),
  });
  return { items, warnings };
}

const last = (count: number): Json[] => [
  ...plain(count),
  { id: 'marked', name: MARKED, message: MARKED },
];
const none = (): Json => ({ objects: [], posts: [], comments: [], truncated: false });

test('every sweeper finds the marked object behind a cut page', async () => {
  const ads = await sweep('ads', {
    facebook_list_campaigns: listTool('objects', last(120), 78),
    facebook_list_ad_sets: none,
    facebook_list_ads: none,
  });
  const posts = await sweep('posts', {
    facebook_list_posts: none,
    facebook_list_scheduled_posts: listTool('posts', last(24), 24),
  });
  const comments = await sweep('comments', {
    facebook_list_posts: () => ({ posts: [{ id: 'host' }], truncated: false }),
    facebook_list_comments: listTool('comments', last(24), 10),
  });
  for (const { items } of [ads, posts, comments]) {
    assert.deepEqual(
      items.map((item) => [item.id, item.deleted]),
      [['marked', true]],
    );
  }
});

test('a listing that cannot be read to its end fails the sweep', async () => {
  const cut = (key: string) => listTool(key, plain(3), 0);
  const ads = await sweep('ads', {
    facebook_list_campaigns: cut('objects'),
    facebook_list_ad_sets: none,
    facebook_list_ads: none,
  });
  const posts = await sweep('posts', {
    facebook_list_posts: cut('posts'),
    facebook_list_scheduled_posts: listTool('posts', plain(300), 100),
  });
  const comments = await sweep('comments', {
    facebook_list_posts: () => ({ posts: [{ id: 'host' }], truncated: false }),
    facebook_list_comments: cut('comments'),
  });
  assert.equal(ads.items.length, 1);
  assert.equal(posts.items.length, 2, 'published withheld, scheduled past the bound');
  assert.equal(comments.items.length, 1);
  for (const { items } of [ads, posts, comments]) {
    assert.ok(items.every((item) => !item.deleted && item.reason !== undefined));
  }
});

test('a long published history is a warning, not a failure', async () => {
  const { items, warnings } = await sweep('posts', {
    facebook_list_posts: listTool('posts', plain(300), 100),
    facebook_list_scheduled_posts: none,
  });
  assert.deepEqual(items, []);
  assert.equal(warnings.length, 1);
});
