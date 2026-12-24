// The money rules of the live smoke harness (`scripts/smoke/ads-guard.mjs`,
// `client.mjs`, `sweepers/ads.sweep.mjs`): it may create a PAUSED boost on the
// test ad account and archive it again, and it can never activate anything.
//
// The client tests talk to a stub MCP server instead of the real one, because
// what they need is a server that answers badly: a preview that would create an
// ACTIVE campaign, a spend-tier plan, an object of somebody else. The stub logs
// every call it receives, so "refused before the server" is checked on the log.
// The whole chain against the real server is in `src/smoke-rehearsal.test.ts`.
//
// No network: the stub speaks stdio.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const smokeFile = (name: string): string =>
  pathToFileURL(join(REPO_ROOT, 'scripts', 'smoke', name)).href;

type Json = Record<string, unknown>;

interface Session {
  callTool(tool: string, args?: Json): Promise<Json>;
  callToolRaw(tool: string, args?: Json): Promise<unknown>;
  applyWrite(tool: string, args?: Json): Promise<{ applied: Json }>;
  archiveAdObject(target: { objectId: string; level: string }): Promise<void>;
  close(): Promise<void>;
}

interface SweepItem {
  readonly kind: string;
  readonly id: string;
  readonly deleted: boolean;
  readonly reason?: string;
}

interface Sweeper {
  readonly id: string;
  readonly requires: readonly string[];
  sweep(ctx: unknown): Promise<readonly SweepItem[]>;
}

const guard = (await import(smokeFile('ads-guard.mjs'))) as {
  readonly FORBIDDEN_ADS_TOOLS: readonly string[];
  activationProblem(tool: string, args?: unknown): string | undefined;
};
const client = (await import(smokeFile('client.mjs'))) as {
  readonly SmokeSafetyError: new (message: string) => Error;
  startSmokeClient(opts: Json): Promise<Session>;
};
const registry = (await import(smokeFile('registry.mjs'))) as {
  listSweepers(): readonly Sweeper[];
  activeSweepers(env: Json): readonly Sweeper[];
};
const nonces = (await import(smokeFile('nonce.mjs'))) as {
  readonly findMarkerNonce: (value: unknown) => string | undefined;
};
const boost = (await import(smokeFile('smokes/boost.smoke.mjs'))) as {
  readonly CREATIVE_OPT_OUTS: readonly string[];
  boostMoney(env: Json): { spendCap: number; dailyBudget: number; bid: number };
};
await import(smokeFile('sweepers/ads.sweep.mjs'));

const ACCOUNT = 'act_700';
const PAGE = '100';
const NONCE = '20261224t1000z-abcdef';
const CONFIRM = 'stub-confirm-token-0000';
const NAME = `boost [FBMCP-SMOKE ${NONCE}]`;

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

test('every tool that accepts ACTIVE is on the forbidden list', () => {
  const golden = JSON.parse(
    readFileSync(join(REPO_ROOT, 'test', 'contract', 'tools-list.all.json'), 'utf8'),
  ) as unknown;
  const tools: { name: string; inputSchema: unknown }[] = [];
  const collect = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    const record = value as Json;
    if (typeof record.name === 'string' && record.inputSchema !== undefined) {
      tools.push({ name: record.name, inputSchema: record.inputSchema });
      return;
    }
    Object.values(record).forEach(collect);
  };
  collect(golden);
  assert.ok(tools.length > 50, `the golden lists ${String(tools.length)} tools`);

  const acceptsActive = (schema: unknown): boolean => {
    if (schema === null || typeof schema !== 'object') return false;
    const record = schema as Json;
    if (Array.isArray(record.enum) && record.enum.includes('ACTIVE')) return true;
    if (record.const === 'ACTIVE') return true;
    return Object.values(record).some(acceptsActive);
  };
  const found = tools.filter((tool) => acceptsActive(tool.inputSchema));
  assert.ok(found.length > 0, 'the scan sees facebook_update_ad_object');
  for (const tool of found) {
    assert.ok(guard.FORBIDDEN_ADS_TOOLS.includes(tool.name), tool.name);
  }
  for (const name of guard.FORBIDDEN_ADS_TOOLS) {
    assert.ok(
      tools.some((tool) => tool.name === name),
      `${name} is not a tool any more`,
    );
  }
});

test('a status of ACTIVE is refused on any tool; a read filter is not', () => {
  for (const args of [
    { status: 'ACTIVE' },
    { status: ' active ' },
    { status_option: 'ACTIVE' },
    { nested: [{ configured_status: 'ACTIVE' }] },
  ]) {
    assert.ok(guard.activationProblem('facebook_some_tool', args), JSON.stringify(args));
  }
  assert.equal(
    guard.activationProblem('facebook_list_campaigns', { effective_status: ['ACTIVE'] }),
    undefined,
  );
  assert.equal(
    guard.activationProblem('facebook_boost_post', { name: 'ACTIVE' }),
    undefined,
  );
});

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

/** Answers a dry run with STUB_PREVIEW and an apply with "applied"; logs every call. */
const STUB_SERVER = `
import { appendFileSync } from 'node:fs';
const { Server } = await import(process.env.STUB_SDK + 'server/index.js');
const { StdioServerTransport } = await import(process.env.STUB_SDK + 'server/stdio.js');
const { CallToolRequestSchema } = await import(process.env.STUB_SDK + 'types.js');
const server = new Server({ name: 'stub', version: '0' }, { capabilities: { tools: {} } });
server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
  appendFileSync(process.env.STUB_LOG, JSON.stringify(params) + '\\n');
  const payload = params.arguments.apply === true
    ? { status: 'applied', applied: true, result: {} }
    : JSON.parse(process.env.STUB_PREVIEW);
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
});
await server.connect(new StdioServerTransport());
`;

interface Call {
  readonly name: string;
  readonly arguments: Json;
}

async function withStub(
  preview: Json,
  run: (session: Session, calls: () => readonly Call[]) => Promise<void>,
): Promise<void> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'smoke-boost-')));
  const log = join(dir, 'calls.ndjson');
  const serverPath = join(dir, 'stub.mjs');
  writeFileSync(serverPath, STUB_SERVER);
  const quiet = () => undefined;
  const sdk = import.meta.resolve('@modelcontextprotocol/sdk/client/index.js');
  try {
    const session = await client.startSmokeClient({
      serverPath,
      env: {
        PATH: process.env.PATH ?? '',
        FB_CONFIRM_TOKEN: CONFIRM,
        STUB_SDK: new URL('../', sdk).href,
        STUB_LOG: log,
        STUB_PREVIEW: JSON.stringify({
          status: 'preview',
          applied: false,
          planId: 'plan-1',
          pageId: PAGE,
          tier: 'irreversible',
          ...preview,
        }),
      },
      cwd: dir,
      timeoutMs: 20_000,
      nonce: NONCE,
      writeTarget: { profile: 'smoketest', pageId: PAGE, adAccountId: ACCOUNT },
      log: { debug: quiet, warn: quiet },
    });
    try {
      await run(session, () =>
        existsSync(log)
          ? readFileSync(log, 'utf8')
              .trimEnd()
              .split('\n')
              .map((line) => JSON.parse(line) as Call)
          : [],
      );
    } finally {
      await session.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function boostSummary(status = 'PAUSED', account = ACCOUNT): string {
  return [
    'Boost post 100_1.',
    `Step 1: POST /${account}/campaigns (campaign, ${status}).`,
    `Step 2: POST /${account}/adsets (adset, PAUSED).`,
    `Step 3: POST /${account}/adcreatives (creative).`,
    `Step 4: POST /${account}/ads (ad, PAUSED).`,
  ].join('\n');
}

const refusedWith = (pattern: RegExp) => (err: unknown) =>
  err instanceof client.SmokeSafetyError && pattern.test(err.message);

test('a call that could activate an ad never reaches the server', async () => {
  await withStub({}, async (session, calls) => {
    for (const tool of guard.FORBIDDEN_ADS_TOOLS) {
      await assert.rejects(session.callToolRaw(tool, {}), refusedWith(/never calls it/));
      await assert.rejects(session.callTool(tool, {}), refusedWith(/never calls it/));
      await assert.rejects(
        session.applyWrite(tool, { name: NAME }),
        refusedWith(/never calls it/),
      );
    }
    await assert.rejects(
      session.callToolRaw('facebook_get_page', { status: 'ACTIVE' }),
      refusedWith(/never activates/),
    );
    assert.deepEqual(calls(), []);
  });
});

test('a boost outside the test ad account is refused before the preview', async () => {
  await withStub({ summary: boostSummary() }, async (session, calls) => {
    for (const ad_account_id of [undefined, 'act_1', '700']) {
      await assert.rejects(
        session.applyWrite('facebook_boost_post', { name: NAME, ad_account_id }),
        refusedWith(/only allowed on act_700/),
      );
    }
    assert.deepEqual(calls(), []);
  });
});

test('a boost preview that is not PAUSED, complete and on the account is not applied', async () => {
  for (const summary of [
    boostSummary('ACTIVE'),
    boostSummary('PAUSED', 'act_1'),
    boostSummary().split('\n').slice(0, -1).join('\n'),
    '',
  ]) {
    await withStub({ summary }, async (session, calls) => {
      await assert.rejects(
        session.applyWrite('facebook_boost_post', { name: NAME, ad_account_id: ACCOUNT }),
        refusedWith(/nothing was applied/),
      );
      assert.equal(calls().length, 1, 'only the dry run was sent');
      assert.equal(calls()[0]?.arguments.apply, undefined);
    });
  }
});

test('the operator token goes with a checked boost, and never with a spend write', async () => {
  const args = { name: NAME, ad_account_id: ACCOUNT };
  await withStub({ summary: boostSummary() }, async (session, calls) => {
    await session.applyWrite('facebook_boost_post', args);
    assert.equal(calls().at(-1)?.arguments.apply, true);
    assert.equal(calls().at(-1)?.arguments.confirm_token, CONFIRM);
  });
  for (const tool of ['facebook_boost_post', 'facebook_some_spend_tool']) {
    await withStub({ summary: boostSummary(), tier: 'spend' }, async (session, calls) => {
      await session.applyWrite(tool, args);
      assert.equal(calls().at(-1)?.arguments.apply, true);
      assert.equal(calls().at(-1)?.arguments.confirm_token, undefined, tool);
    });
  }
});

test('archiving needs the run marker in the name the server read back', async () => {
  const target = { objectId: '42', level: 'campaign' };
  const summary = (name: string, id = '42') =>
    `Archive campaign ${id} "${name}" — status: PAUSED -> ARCHIVED.`;
  for (const bad of [
    summary('Real campaign'),
    summary('boost [FBMCP-SMOKE 20260101t0000z-000000]'),
    summary(NAME, '43'),
  ]) {
    await withStub({ summary: bad }, async (session, calls) => {
      await assert.rejects(
        session.archiveAdObject(target),
        refusedWith(/nothing was archived/),
      );
      assert.equal(calls().length, 1);
    });
  }
  await withStub({ summary: summary(NAME) }, async (session, calls) => {
    await session.archiveAdObject(target);
    assert.deepEqual(calls().at(-1), {
      name: 'facebook_archive_ad_object',
      arguments: {
        object_id: '42',
        level: 'campaign',
        ad_account_id: ACCOUNT,
        apply: true,
        plan_id: 'plan-1',
        confirm_token: CONFIRM,
      },
    });
  });
});

// ---------------------------------------------------------------------------
// The sweeper
// ---------------------------------------------------------------------------

const LIST_TOOLS: Readonly<Record<string, string>> = {
  facebook_list_campaigns: 'campaign',
  facebook_list_ad_sets: 'adset',
  facebook_list_ads: 'ad',
};

/** Run the ads sweeper over plain objects; `stuck` ids refuse the archive. */
async function sweepAds(
  objects: readonly Json[],
  stuck: readonly string[] = [],
): Promise<{ items: readonly SweepItem[]; archived: string[]; warnings: string[] }> {
  const sweeper = registry.listSweepers().find((entry) => entry.id === 'ads');
  assert.ok(sweeper);
  const archived: string[] = [];
  const warnings: string[] = [];
  const items = await sweeper.sweep({
    nonce: NONCE,
    pages: { testAdAccountId: ACCOUNT },
    deleteCap: 100,
    findMarkerNonce: nonces.findMarkerNonce,
    unwrap: (value: unknown) => value,
    log: { warn: (line: string) => warnings.push(line) },
    callTool: (tool: string, args: Json) => {
      const level = LIST_TOOLS[tool];
      if (level === undefined) {
        const status = archived.includes(String(args.object_id)) ? 'ARCHIVED' : 'PAUSED';
        return Promise.resolve({ object: { status } });
      }
      assert.equal(args.ad_account_id, ACCOUNT);
      return Promise.resolve({ objects: objects.filter((o) => o.level === level) });
    },
    archiveAdObject: ({ objectId }: { objectId: string }) => {
      if (stuck.includes(objectId)) return Promise.reject(new Error('Graph said no'));
      archived.push(objectId);
      return Promise.resolve();
    },
  });
  return { items, archived, warnings };
}

test('the ads sweeper archives parents once, orphans on their own, and nothing unmarked', async () => {
  const { items, archived, warnings } = await sweepAds([
    { level: 'campaign', id: '1', name: NAME },
    { level: 'campaign', id: '2', name: 'Real campaign', delivering: true },
    { level: 'adset', id: '3', name: NAME, campaign_id: '1' },
    { level: 'adset', id: '4', name: NAME, campaign_id: '99' },
    { level: 'ad', id: '5', name: NAME, campaign_id: '1', adset_id: '3' },
    { level: 'ad', id: '6', name: NAME, campaign_id: '98', adset_id: '97' },
  ]);
  assert.deepEqual(archived, ['1', '4', '6']);
  assert.ok(items.every((item) => item.deleted));
  assert.deepEqual(warnings, []);
});

test('a campaign that cannot be archived is a leak, and its children are still tried', async () => {
  const { items, archived } = await sweepAds(
    [
      { level: 'campaign', id: '1', name: NAME },
      { level: 'adset', id: '3', name: NAME, campaign_id: '1' },
      { level: 'ad', id: '5', name: NAME, campaign_id: '1', adset_id: '3' },
    ],
    ['1'],
  );
  assert.deepEqual(archived, ['3']);
  const leak = items.find((item) => !item.deleted);
  assert.equal(leak?.id, '1');
  assert.match(leak?.reason ?? '', /Graph said no.*by hand/);
});

test('objects of another run are named, not archived; a delivering one fails the run', async () => {
  const other = 'boost [FBMCP-SMOKE 20260101t0000z-000000]';
  const quiet = await sweepAds([
    { level: 'campaign', id: '1', name: other, delivering: false },
    { level: 'adset', id: '2', name: other, campaign_id: '1', delivering: false },
  ]);
  assert.deepEqual(quiet.archived, []);
  assert.deepEqual(quiet.items, []);
  assert.equal(quiet.warnings.length, 1, 'one line per leftover tree');

  const loud = await sweepAds([
    { level: 'campaign', id: '1', name: other, delivering: true },
  ]);
  assert.deepEqual(loud.archived, []);
  assert.match(loud.items[0]?.reason ?? '', /DELIVERING/);
  assert.equal(loud.items[0]?.deleted, false);
});

test('the ads sweeper is left out when no test ad account is set', () => {
  const ids = (env: Json) => registry.activeSweepers(env).map((sweeper) => sweeper.id);
  assert.ok(!ids({}).includes('ads'));
  assert.ok(!ids({ FB_AD_ACCOUNT_ID: ACCOUNT }).includes('ads'));
  assert.ok(ids({ FB_SMOKE_TEST_AD_ACCOUNT_ID: ACCOUNT }).includes('ads'));
});

// ---------------------------------------------------------------------------
// The smoke's own constants
// ---------------------------------------------------------------------------

test('the boost asks for one currency unit unless the operator says otherwise', () => {
  assert.deepEqual(boost.boostMoney({}), { spendCap: 100, dailyBudget: 100, bid: 50 });
  assert.deepEqual(
    boost.boostMoney({
      FB_SMOKE_BOOST_SPEND_CAP_MINOR: '10000',
      FB_SMOKE_BOOST_DAILY_BUDGET_MINOR: '1',
    }),
    { spendCap: 10_000, dailyBudget: 1, bid: 1 },
  );
  for (const bad of ['0', '-1', '1.5', '1e3', 'ten']) {
    assert.throws(() => boost.boostMoney({ FB_SMOKE_BOOST_SPEND_CAP_MINOR: bad }), bad);
  }
});

test('the smoke checks every creative enhancement the boost opts out of', () => {
  const source = readFileSync(join(REPO_ROOT, 'src', 'api', 'ads-create.ts'), 'utf8');
  const sent = [...source.matchAll(/(\w+): \{ enroll_status: 'OPT_OUT' \}/g)].map(
    (match) => match[1],
  );
  assert.deepEqual([...boost.CREATIVE_OPT_OUTS].sort(), sent.sort());
});
