// The money rules of the `ads` package (SEC-03, SEC-04): no spend-tier write without
// FB_ADS_BUDGET_CEILING, what a resume is held to, and what the approval shows.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fbErr, fbOk, type FakeFbRequest } from '../core/fakes/index.js';
import { GraphApiError } from '../core/index.js';
import { createWriteGate } from '../mcp/index.js';
import {
  ACCOUNT_ID,
  ADSET_ID,
  ALWAYS_CONFIRMS,
  BARE_ACCOUNT_ID,
  CAMPAIGN_ID,
  PACKAGE,
  arr,
  body,
  campaignNode,
  isJson,
  makeHarness,
  obj,
  str,
  stubWriteReads,
  tool,
  withoutCeiling,
  writes,
  type Harness,
} from '../testing/harness/ads.js';

const AD_ID = '23850000000000001';
const PAGE = '111222333';

/** Answer a GET on one path; the last body repeats. */
function onGet(fb: FakeFbRequest, path: string, data: unknown): void {
  fb.on((r) => r.method === 'GET' && r.path === path, fbOk(data));
}

function stubPosts(fb: FakeFbRequest): void {
  fb.on((r) => r.method === 'POST', fbOk({ success: true }));
}

const run = async (h: Harness, name: string, args: Record<string, unknown>) =>
  body(await tool(name).handler(args, h.ctx));

/** The evidence of a preview as `label: value` lines. */
function evidence(preview: Record<string, unknown>): Record<string, string> {
  const raw = JSON.stringify(preview.evidence);
  const out: Record<string, string> = {};
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (typeof value === 'object' && value !== null) {
      const item = value as Record<string, unknown>;
      if (typeof item.label === 'string') {
        out[item.label] =
          typeof item.value === 'string' ? item.value : JSON.stringify(item.value);
      } else Object.values(item).forEach(visit);
    }
  };
  visit(JSON.parse(raw ?? '[]'));
  return out;
}

const refusedForCeiling = (err: unknown): boolean => {
  assert.ok(err instanceof GraphApiError, String(err));
  assert.match(err.message, /FB_ADS_BUDGET_CEILING is not set/);
  assert.equal(err.code, 0, 'a refusal by this server, not by Graph');
  assert.equal(err.action?.category, 'unsupported');
  assert.match(err.action?.operatorText ?? '', /set FB_ADS_BUDGET_CEILING/);
  return true;
};

const CAPPED = campaignNode({
  status: 'ACTIVE',
  daily_budget: '5000',
  spend_cap: '100000',
  special_ad_categories: [],
  account_id: BARE_ACCOUNT_ID,
});
const BOOST = {
  profile: PAGE,
  post_id: '444',
  daily_budget_minor: 1000,
  spend_cap_minor: 10_000,
  countries: ['US'],
  special_ad_category: 'none',
};

// ---------------------------------------------------------------------------
// No ceiling
// ---------------------------------------------------------------------------

/** Every way to spend, by tool. A new spend-tier tool has to add its row. */
const SPENDS: readonly (readonly [string, Record<string, unknown>])[] = [
  [
    'facebook_update_ad_object',
    { object_id: CAMPAIGN_ID, level: 'campaign', status: 'ACTIVE' },
  ],
  [
    'facebook_update_ad_object',
    { object_id: CAMPAIGN_ID, level: 'campaign', daily_budget_minor: 6000 },
  ],
  [
    'facebook_update_ad_object',
    { object_id: CAMPAIGN_ID, level: 'campaign', lifetime_budget_minor: 6000 },
  ],
  [
    'facebook_update_ad_object',
    { object_id: CAMPAIGN_ID, level: 'campaign', spend_cap_minor: 200_000 },
  ],
  ['facebook_update_ad_set_targeting', { ad_set_id: ADSET_ID, age_max: 65 }],
  ['facebook_duplicate_ad_object', { object_id: CAMPAIGN_ID, level: 'campaign' }],
  ['facebook_boost_post', BOOST],
];

test('the table of spends covers every spend-tier tool of the package', () => {
  const covered = new Set(SPENDS.map(([name]) => name));
  for (const spec of PACKAGE.tools) {
    if (spec.writeTier === 'spend') assert.ok(covered.has(spec.name), spec.name);
  }
});

for (const [name, args] of SPENDS) {
  test(`without a ceiling ${name} ${JSON.stringify(args).slice(0, 90)} sends nothing`, async () => {
    for (const gate of [{}, { apply: true, plan_id: 'plan-1' }]) {
      const h = withoutCeiling({ adsCampaignSpendCapMax: 500_000 });
      stubWriteReads(h.fb, { object: CAPPED });
      stubPosts(h.fb);
      await assert.rejects(tool(name).handler({ ...args, ...gate }, h.ctx), (err) =>
        refusedForCeiling(err),
      );
      assert.equal(writes(h.fb).length, 0);
      assert.equal(h.journal.entries.length, 0);
    }
  });
}

test('a targeting edit without a ceiling is refused before the ad set is even read', async () => {
  // The case guard M17 no longer sets up: with a ceiling its edit previews.
  const h = withoutCeiling();
  stubPosts(h.fb);
  await assert.rejects(
    tool('facebook_update_ad_set_targeting').handler(
      { ad_set_id: ADSET_ID, age_max: 65 },
      h.ctx,
    ),
    refusedForCeiling,
  );
  assert.equal(h.fb.calls.length, 0);
});

const STOPS: readonly (readonly [string, string, Record<string, unknown>])[] = [
  ['pausing', 'facebook_update_ad_object', { status: 'PAUSED' }],
  [
    'pausing without a level',
    'facebook_update_ad_object',
    { status: 'PAUSED', level: undefined },
  ],
  ['lowering a budget', 'facebook_update_ad_object', { daily_budget_minor: 4000 }],
  ['lowering a spend cap', 'facebook_update_ad_object', { spend_cap_minor: 50_000 }],
  ['archiving', 'facebook_archive_ad_object', {}],
  ['deleting', 'facebook_delete_ad_object', {}],
];

for (const [what, name, extra] of STOPS) {
  test(`without a ceiling ${what} still previews and applies`, async () => {
    const h = withoutCeiling();
    stubWriteReads(h.fb, { object: CAPPED });
    stubPosts(h.fb);
    h.fb.on((r) => r.method === 'DELETE', fbOk({ success: true }));
    h.fb.on(
      (r) => r.method === 'GET',
      fbErr(new GraphApiError('no', { code: 100, httpStatus: 400 })),
    );
    const args = { object_id: CAMPAIGN_ID, level: 'campaign', ...extra };
    const preview = await run(h, name, args);
    assert.equal(preview.status, 'preview');
    assert.equal(preview.tier, 'irreversible');
    assert.equal(writes(h.fb).length, 0);
    const applied = await run(h, name, {
      ...args,
      apply: true,
      plan_id: str(preview.planId),
    });
    assert.equal(applied.status, 'applied');
    assert.equal(writes(h.fb).length, 1);
  });
}

test('lowering a budget without a level is refused with the way out, not guessed', async () => {
  const h = withoutCeiling();
  stubWriteReads(h.fb, { object: campaignNode({ daily_budget: undefined }) });
  await assert.rejects(
    tool('facebook_update_ad_object').handler(
      { object_id: CAMPAIGN_ID, daily_budget_minor: 100 },
      h.ctx,
    ),
    (err: unknown) =>
      refusedForCeiling(err) &&
      err instanceof GraphApiError &&
      /pass `level`/.test(err.action?.operatorText ?? ''),
  );
});

test('a copy that carries no budget needs no ceiling', async () => {
  const h = withoutCeiling({ adsCampaignSpendCapMax: 500_000 });
  stubWriteReads(h.fb, { object: { ...CAPPED, daily_budget: undefined } });
  const preview = await run(h, 'facebook_duplicate_ad_object', {
    object_id: CAMPAIGN_ID,
    level: 'campaign',
  });
  assert.equal(preview.status, 'preview');
});

test('reads work without a ceiling', async () => {
  const h = withoutCeiling();
  onGet(h.fb, `/${ACCOUNT_ID}/campaigns`, { data: [campaignNode()] });
  assert.equal((await run(h, 'facebook_list_campaigns', {})).count, 1);
});

// ---------------------------------------------------------------------------
// Resuming under a ceiling
// ---------------------------------------------------------------------------

const resume = (h: Harness, objectId: string, level?: string) =>
  tool('facebook_update_ad_object').handler(
    { object_id: objectId, ...(level !== undefined ? { level } : {}), status: 'ACTIVE' },
    h.ctx,
  );

const refusal = (pattern: RegExp) => (err: unknown) => {
  assert.ok(err instanceof GraphApiError, String(err));
  assert.match(err.message, pattern);
  assert.equal(err.action?.category, 'validation');
  return true;
};

test('resuming a campaign is held to the ceiling on its current budget', async () => {
  const over = makeHarness({ adsBudgetCeiling: 4999 });
  stubWriteReads(over.fb);
  await assert.rejects(
    resume(over, CAMPAIGN_ID, 'campaign'),
    refusal(/daily budget of campaign .* exceeds FB_ADS_BUDGET_CEILING/),
  );
  assert.equal(writes(over.fb).length, 0);

  const at = makeHarness({ adsBudgetCeiling: 5000 });
  stubWriteReads(at.fb);
  assert.equal(body(await resume(at, CAMPAIGN_ID, 'campaign')).status, 'preview');

  const capped = makeHarness({ adsBudgetCeiling: 4999 });
  stubWriteReads(capped.fb, { object: campaignNode({ spend_cap: '90000' }) });
  assert.equal(body(await resume(capped, CAMPAIGN_ID, 'campaign')).status, 'preview');
});

test('a budget lowered in the same call as the resume is the one that counts', async () => {
  const args = { object_id: CAMPAIGN_ID, level: 'campaign', status: 'ACTIVE' };
  const ok = makeHarness({ adsBudgetCeiling: 3000 });
  stubWriteReads(ok.fb);
  const preview = await run(ok, 'facebook_update_ad_object', {
    ...args,
    daily_budget_minor: 3000,
  });
  assert.equal(preview.status, 'preview');

  // Lowering to a value still above the ceiling is allowed alone, not with a resume.
  const over = makeHarness({ adsBudgetCeiling: 3000 });
  stubWriteReads(over.fb);
  await assert.rejects(
    run(over, 'facebook_update_ad_object', { ...args, daily_budget_minor: 4000 }),
    refusal(/exceeds FB_ADS_BUDGET_CEILING/),
  );
});

test('resuming a campaign without a budget checks the budgets of its ad sets', async () => {
  const bare = campaignNode({ daily_budget: undefined });
  const adSets = (...budgets: (string | undefined)[]) => ({
    data: budgets.map((daily_budget, i) => ({ id: String(i + 1), daily_budget })),
    summary: { total_count: budgets.length },
  });
  const over = makeHarness({ adsBudgetCeiling: 1000 });
  stubWriteReads(over.fb, { object: bare });
  onGet(over.fb, `/${CAMPAIGN_ID}/adsets`, adSets('900', '1100'));
  await assert.rejects(
    resume(over, CAMPAIGN_ID, 'campaign'),
    refusal(/daily budget of ad set 2/),
  );

  const unread = makeHarness({ adsBudgetCeiling: 1000 });
  stubWriteReads(unread.fb, { object: bare });
  onGet(unread.fb, `/${CAMPAIGN_ID}/adsets`, adSets('900', undefined));
  await assert.rejects(
    resume(unread, CAMPAIGN_ID, 'campaign'),
    refusal(/could not all be read/),
  );

  const fine = makeHarness({ adsBudgetCeiling: 1000 });
  stubWriteReads(fine.fb, { object: bare });
  onGet(fine.fb, `/${CAMPAIGN_ID}/adsets`, adSets('900', '1000'));
  const lines = evidence(body(await resume(fine, CAMPAIGN_ID, 'campaign')));
  assert.match(lines['Current budget'] ?? '', /19\.00 EUR .*2 ad sets together/);
});

test('resuming an ad follows its ad set and campaign; an unread parent is refused', async () => {
  const ad = { id: AD_ID, name: 'Ad', status: 'PAUSED', adset_id: ADSET_ID };
  const viaCampaign = makeHarness({ adsBudgetCeiling: 4000 });
  stubWriteReads(viaCampaign.fb);
  onGet(viaCampaign.fb, `/${AD_ID}`, ad);
  onGet(viaCampaign.fb, `/${ADSET_ID}`, { id: ADSET_ID, campaign_id: CAMPAIGN_ID });
  await assert.rejects(
    resume(viaCampaign, AD_ID, 'ad'),
    refusal(/daily budget of campaign/),
  );

  const lost = makeHarness();
  stubWriteReads(lost.fb);
  onGet(lost.fb, `/${AD_ID}`, ad);
  lost.fb.on(
    (r) => r.path === `/${ADSET_ID}`,
    fbErr(new GraphApiError('no', { code: 200, httpStatus: 403 })),
  );
  await assert.rejects(resume(lost, AD_ID, 'ad'), refusal(/neither it nor its parent/));

  const noLevel = makeHarness();
  stubWriteReads(noLevel.fb, { object: campaignNode({ daily_budget: undefined }) });
  await assert.rejects(resume(noLevel, CAMPAIGN_ID), refusal(/pass `level`/));
});

test('a budget raised after the preview is caught when the resume is applied', async () => {
  const h = makeHarness({ adsBudgetCeiling: 5000 });
  onGet(h.fb, `/${ACCOUNT_ID}`, { id: ACCOUNT_ID, account_status: 1, currency: 'EUR' });
  h.fb.on((r) => r.path === `/${CAMPAIGN_ID}`, fbOk(campaignNode()), 1);
  h.fb.on(
    (r) => r.path === `/${CAMPAIGN_ID}`,
    fbOk(campaignNode({ daily_budget: '9000' })),
  );
  const preview = body(await resume(h, CAMPAIGN_ID, 'campaign'));
  await assert.rejects(
    run(h, 'facebook_update_ad_object', {
      object_id: CAMPAIGN_ID,
      level: 'campaign',
      status: 'ACTIVE',
      apply: true,
      plan_id: str(preview.planId),
    }),
    refusal(/exceeds FB_ADS_BUDGET_CEILING/),
  );
  assert.equal(writes(h.fb).length, 0);
});

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

test('a budget raise shows the name, both budgets in account currency and the worst case', async () => {
  const h = makeHarness();
  stubWriteReads(h.fb);
  const lines = evidence(
    await run(h, 'facebook_update_ad_object', {
      object_id: CAMPAIGN_ID,
      level: 'campaign',
      daily_budget_minor: 8000,
    }),
  );
  assert.match(lines['Object name'] ?? '', /Summer sale/);
  assert.equal(
    lines['Daily budget'],
    '50.00 EUR (5000 minor units) → 80.00 EUR (8000 minor units)',
  );
  assert.match(lines['Worst-case spend'] ?? '', /140\.00 EUR .* in one day, 560\.00 EUR/);
  assert.match(lines['Worst-case spend'] ?? '', /NO total limit/);
});

test('a first spend cap is not shown as the current budget', async () => {
  const h = makeHarness({ adsCampaignSpendCapMax: 500_000 });
  stubWriteReads(h.fb);
  const lines = evidence(
    await run(h, 'facebook_update_ad_object', {
      object_id: CAMPAIGN_ID,
      level: 'campaign',
      spend_cap_minor: 90_000,
    }),
  );
  assert.match(lines['Current budget'] ?? '', /^daily 50\.00 EUR/);
  assert.doesNotMatch(lines['Current budget'] ?? '', /spend cap/);
  assert.match(lines['Worst-case spend'] ?? '', /900\.00 EUR .*in total/);
});

test('pausing makes no extra read and says nothing is spent', async () => {
  const h = makeHarness();
  stubWriteReads(h.fb, { object: campaignNode({ daily_budget: undefined }) });
  const lines = evidence(
    await run(h, 'facebook_update_ad_object', {
      object_id: CAMPAIGN_ID,
      level: 'campaign',
      status: 'PAUSED',
    }),
  );
  assert.equal(h.fb.calls.length, 2, 'the account and the object, nothing else');
  assert.equal(lines['Worst-case spend'], 'nothing while it is paused');
});

test('a targeting edit shows the audience and the budget; a failed budget read only says so', async () => {
  const targeting = {
    age_min: 25,
    age_max: 54,
    geo_locations: { countries: ['US'], location_types: ['home'] },
    targeting_automation: { advantage_audience: 0 },
  };
  const setup = (budgetOk: boolean) => {
    const h = makeHarness();
    onGet(h.fb, `/${ACCOUNT_ID}`, { id: ACCOUNT_ID, account_status: 1, currency: 'USD' });
    const isTargeting = (fields: unknown) => fields === 'id,name,account_id,targeting';
    h.fb.on(
      (r) =>
        r.method === 'GET' &&
        r.path === `/${ADSET_ID}` &&
        isJson(r) &&
        isTargeting(r.params?.fields),
      fbOk({ id: ADSET_ID, name: 'Set', account_id: BARE_ACCOUNT_ID, targeting }),
    );
    h.fb.on(
      (r) => r.method === 'GET' && r.path === `/${ADSET_ID}`,
      budgetOk
        ? fbOk({ id: ADSET_ID, daily_budget: '700' })
        : fbErr(new GraphApiError('no', { code: 200, httpStatus: 403 })),
    );
    stubPosts(h.fb);
    return h;
  };
  const args = { ad_set_id: ADSET_ID, age_max: 65 };

  const good = evidence(await run(setup(true), 'facebook_update_ad_set_targeting', args));
  assert.equal(good['Audience now'], 'US; age 25–54');
  assert.equal(good['Audience after'], 'US; age 25–65');
  assert.match(good['Current budget'] ?? '', /7\.00 USD/);

  const h = setup(false);
  const preview = await run(h, 'facebook_update_ad_set_targeting', args);
  assert.equal(evidence(preview)['Current budget'], 'could not be read');
  assert.match(evidence(preview)['Worst-case spend'] ?? '', /^UNKNOWN/);
  // The failed read neither blocked the preview nor opened the gate.
  assert.equal(writes(h.fb).length, 0);
  const reads = h.fb.calls.length;
  const applied = await run(h, 'facebook_update_ad_set_targeting', {
    ...args,
    apply: true,
    plan_id: str(preview.planId),
  });
  assert.equal(applied.status, 'applied');
  assert.ok(reads > 0 && writes(h.fb).length === 1);
});

test('archiving, copying and boosting show what is at stake', async () => {
  const h = makeHarness({ adsCampaignSpendCapMax: 500_000 });
  stubWriteReads(h.fb, { object: CAPPED });
  onGet(h.fb, `/${PAGE}_444`, { id: `${PAGE}_444`, message: 'Autumn menu' });
  h.fb.on(
    (r) => r.method === 'GET',
    fbErr(new GraphApiError('no', { code: 100, httpStatus: 400 })),
  );

  const target = { object_id: CAMPAIGN_ID, level: 'campaign' };
  const archive = evidence(await run(h, 'facebook_archive_ad_object', target));
  assert.equal(archive.Status, 'ACTIVE → ARCHIVED, permanent');
  assert.equal(archive['Worst-case spend'], 'nothing: delivery stops');
  assert.match(archive['Current budget'] ?? '', /50\.00 EUR .*spend cap 1000\.00 EUR/);

  const copy = evidence(await run(h, 'facebook_duplicate_ad_object', target));
  assert.match(copy['Budget copied'] ?? '', /5000/);
  assert.match(copy['Worst-case spend'] ?? '', /at most 1000\.00 EUR/);

  const boost = evidence(await run(h, 'facebook_boost_post', BOOST));
  assert.match(boost['Post text'] ?? '', /Autumn menu/);
  assert.equal(boost['New budget'], 'daily 10.00 EUR (1000 minor units)');
  assert.match(boost['Worst-case spend'] ?? '', /at most 100\.00 EUR/);
});

// ---------------------------------------------------------------------------
// Image upload: one call never uploads
// ---------------------------------------------------------------------------

test('FB_WRITE_MODE=apply does not upload an ad image on the first call', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fbmcp-ads-gate-')));
  try {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1];
    await writeFile(join(dir, 'a.png'), new Uint8Array(png));
    const h = makeHarness({ mediaDir: dir, writeMode: 'apply' });
    stubWriteReads(h.fb);
    const ctx = {
      ...h.ctx,
      writeGate: createWriteGate({
        confirmer: ALWAYS_CONFIRMS,
        clock: h.ctx.clock,
        journal: h.journal,
        defaultWriteMode: 'apply',
      }),
    };
    for (const args of [{}, { apply: true }]) {
      const result = body(
        await tool('facebook_upload_ad_image').handler(
          { file_path: 'a.png', ...args },
          ctx,
        ),
      );
      assert.equal(result.status, 'preview');
    }
    assert.equal(writes(h.fb).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('no evidence line is cut away by the preview', async () => {
  const h = makeHarness();
  stubWriteReads(h.fb);
  const preview = await run(h, 'facebook_update_ad_object', {
    object_id: CAMPAIGN_ID,
    level: 'campaign',
    status: 'ACTIVE',
    daily_budget_minor: 8000,
  });
  assert.ok(arr(preview.warnings).length > 0);
  assert.equal(obj(preview).status, 'preview');
  assert.ok('Worst-case spend' in evidence(preview));
});
