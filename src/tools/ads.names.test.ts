// The `ads` package over a real MCP session: old names keep working (AUX-07), and
// list results follow the list contract (C02) and echo the window (OD-3, AUX-06).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { fbErr, fbOk } from '../core/fakes/index.js';
import { GraphApiError, loadSettings } from '../core/index.js';
import {
  ACCESS_TOKEN,
  connect,
  makeHarness as makeServer,
  probePages,
  parseResult,
  recordingLogger,
} from '../testing/harness/server.js';
import {
  ACCOUNT_ID,
  ADSET_ID,
  CAMPAIGN_ID,
  arr,
  body,
  campaignNode,
  isJson,
  makeHarness,
  obj,
  str,
  tool,
} from '../testing/harness/ads.js';
import { createAdsPackage } from './ads.js';
import { createCorePackage } from './core.js';
import { FIELDS_CSV_DEPRECATED_NOTE } from './shared.js';

async function session() {
  const { logger, records } = recordingLogger();
  const { deps, fb } = makeServer({
    logger,
    settings: loadSettings({
      env: {
        FB_ACCESS_TOKEN: ACCESS_TOKEN,
        FB_TOOL_PACKAGES: 'ads',
        FB_AD_ACCOUNT_ID: ACCOUNT_ID,
        FB_ADS_BUDGET_CEILING: '10000',
        FB_ADS_CAMPAIGN_SPEND_CAP_MAX: '500000',
      },
      loadEnvFile: false,
    }).settings,
    packages: [
      createCorePackage({ serverVersion: '1.2.3-test', sdkVersion: '1.29.0-test' }),
      createAdsPackage(),
    ],
  });
  const { client, close } = await connect({ ...deps, pages: probePages() });
  const call = async (name: string, args: Record<string, unknown>) => {
    const raw = (await client.callTool({ name, arguments: args })) as CallToolResult;
    return { isError: raw.isError === true, record: obj(parseResult(raw)) };
  };
  return { fb, records, close, call };
}

test('the old tool names answer like the new ones', async () => {
  const s = await session();
  try {
    s.fb.on((r) => r.path === `/${ACCOUNT_ID}/adsets`, fbOk({ data: [] }));
    s.fb.on((r) => r.path === `/${ACCOUNT_ID}/insights`, fbOk({ data: [] }));
    s.fb.on((r) => r.path === '/6123', fbOk({ async_status: 'Job Running' }));
    for (const [old, args] of [
      ['facebook_list_adsets', {}],
      ['facebook_ads_insights', {}],
      ['facebook_ads_report_status', { report_run_id: '6123' }],
    ] as const) {
      const answer = await s.call(old, args);
      assert.equal(answer.isError, false, `${old}: ${JSON.stringify(answer.record)}`);
    }
  } finally {
    await s.close();
  }
});

test('adset_id still names the ad set', async () => {
  const s = await session();
  try {
    s.fb.on(
      (r) => r.path === `/${ADSET_ID}`,
      fbOk({ id: ADSET_ID, targeting: { geo_locations: { countries: ['US'] } } }),
    );
    const answer = await s.call('facebook_get_ad_set_targeting', { adset_id: ADSET_ID });
    assert.equal(answer.isError, false, JSON.stringify(answer.record));
    assert.equal(answer.record.adsetId, ADSET_ID);
  } finally {
    await s.close();
  }
});

test('boost_post takes the old page_id, and its log line shows the Page as `profile`', async () => {
  const s = await session();
  try {
    s.fb.on(
      (r) => r.path === `/${ACCOUNT_ID}`,
      fbOk({ id: ACCOUNT_ID, account_status: 1, currency: 'USD' }),
    );
    s.fb.on((r) => r.method === 'GET' && /_444$/.test(r.path), fbOk({ message: 'Menu' }));
    const boost = async (page: Record<string, string>) =>
      s.call('facebook_boost_post', {
        ...page,
        post_id: '444',
        daily_budget_minor: 1000,
        spend_cap_minor: 10_000,
        countries: ['US'],
        special_ad_category: 'none',
      });
    const viaNew = await boost({ profile: '1010' });
    const viaOld = await boost({ page_id: '1010' });
    assert.equal(viaNew.record.status, 'preview', JSON.stringify(viaNew.record));
    assert.equal(viaOld.record.status, 'preview', JSON.stringify(viaOld.record));
    assert.equal(viaOld.record.summary, viaNew.record.summary);

    const lines = s.records
      .map((r) => JSON.stringify(r))
      .filter(
        (line) => line.includes('facebook_boost_post') && line.includes('tool call'),
      );
    assert.equal(lines.length, 2, lines.join('\n'));
    for (const line of lines) {
      assert.match(line, /"profile":"1010"/);
      assert.doesNotMatch(line, /page_id/);
    }
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// The list contract and the insights window
// ---------------------------------------------------------------------------

test('fields take an array; the comma string still works and says it is deprecated', async () => {
  const { fb, ctx } = makeHarness();
  fb.on((r) => r.path === `/${ACCOUNT_ID}/campaigns`, fbOk({ data: [campaignNode()] }));
  fb.on((r) => r.path === `/${CAMPAIGN_ID}`, fbOk(campaignNode()));
  const list = tool('facebook_list_campaigns');
  const get = tool('facebook_get_ad_object');

  const viaArray = body(await list.handler({ fields: ['id', 'name'] }, ctx));
  const viaCsv = body(await list.handler({ fields: 'id,name' }, ctx));
  const sent = fb.calls.map((r) => (isJson(r) ? r.params?.fields : undefined));
  assert.equal(sent[0], sent[1]);
  assert.ok(!arr(viaArray.notes).includes(FIELDS_CSV_DEPRECATED_NOTE));
  assert.ok(arr(viaCsv.notes).includes(FIELDS_CSV_DEPRECATED_NOTE));
  assert.equal(viaCsv.note, arr(viaCsv.notes).join('; '));
  assert.ok(!('nextCursor' in viaCsv));

  const one = body(await get.handler({ object_id: CAMPAIGN_ID, fields: 'id' }, ctx));
  assert.ok(arr(one.notes).includes(FIELDS_CSV_DEPRECATED_NOTE));
});

test('insights echo the window they read, with the end inclusive', async () => {
  const { fb, ctx } = makeHarness();
  fb.on(
    (r) => r.method === 'GET',
    fbOk({ data: [{ spend: '1', date_start: '2026-07-01', date_stop: '2026-07-07' }] }),
  );
  fb.on((r) => r.method === 'POST', fbOk({ report_run_id: '6123' }));
  const insights = tool('facebook_get_ads_insights');
  const windowOf = async (args: Record<string, unknown>) =>
    obj(body(await insights.handler(args, ctx)).window);
  const tail = { timezone: 'ad account timezone', until_inclusive: true };

  const range = { since: '2026-07-01', until: '2026-07-01' };
  assert.deepEqual(await windowOf(range), { ...range, ...tail });
  assert.deepEqual(await windowOf({ ...range, force_async: true }), {
    ...range,
    ...tail,
  });
  const fromRows = { since: '2026-07-01', until: '2026-07-07', ...tail };
  assert.deepEqual(await windowOf({ date_preset: 'last_7d' }), {
    date_preset: 'last_7d',
    ...fromRows,
  });
  assert.deepEqual(await windowOf({}), fromRows);
  assert.deepEqual(body(await insights.handler({}, ctx)).notes, [], 'always an array');
  // One row of a daily series is a day, not the window.
  assert.deepEqual(await windowOf({ date_preset: 'last_7d', time_increment: '1' }), {
    date_preset: 'last_7d',
    ...tail,
  });
});

test('a refused breakdown is `unsupported` on both paths; other errors are left alone', async () => {
  const refuse = async (err: GraphApiError, args: Record<string, unknown>) => {
    const { fb, ctx } = makeHarness();
    fb.on(() => true, fbErr(err));
    try {
      await tool('facebook_get_ads_insights').handler(args, ctx);
    } catch (thrown) {
      assert.ok(thrown instanceof GraphApiError);
      return thrown;
    }
    return assert.fail('expected a refusal');
  };
  const breakdown = new GraphApiError('(#100) This breakdown is not enabled', {
    code: 100,
    subcode: 7,
    type: 'OAuthException',
    fbtraceId: 'T',
    userTitle: 'Title',
    userMessage: 'Message',
    httpStatus: 400,
  });
  for (const force_async of [false, true]) {
    const mapped = await refuse(breakdown, { breakdowns: ['age'], force_async });
    assert.equal(mapped.action?.category, 'unsupported');
    assert.equal(mapped.action.retryable, false);
    assert.match(mapped.action.operatorText, /breakdowns age/);
    assert.deepEqual(
      [mapped.code, mapped.subcode, mapped.type, mapped.fbtraceId, mapped.userTitle],
      [100, 7, 'OAuthException', 'T', 'Title'],
    );
  }
  assert.equal(await refuse(breakdown, {}), breakdown, 'no breakdown was asked for');
  const other = new GraphApiError('Invalid field', { code: 100, httpStatus: 400 });
  assert.equal(await refuse(other, { breakdowns: ['age'] }), other);
});

test('a Graph refusal about an Advantage+ campaign is `unsupported`', async () => {
  const { fb, ctx } = makeHarness();
  fb.on(
    (r) => r.path === `/${ACCOUNT_ID}`,
    fbOk({ id: ACCOUNT_ID, account_status: 1, currency: 'EUR' }),
  );
  fb.on((r) => r.method === 'GET', fbOk(campaignNode()));
  fb.on(
    (r) => r.method === 'POST',
    fbErr(
      new GraphApiError('Not allowed for Advantage+ shopping campaigns', {
        code: 100,
        httpStatus: 400,
      }),
    ),
  );
  const update = tool('facebook_update_ad_object');
  const args = { object_id: CAMPAIGN_ID, level: 'campaign', status: 'PAUSED' };
  const preview = body(await update.handler(args, ctx));
  await assert.rejects(
    update.handler({ ...args, apply: true, plan_id: str(preview.planId) }, ctx),
    (err: unknown) =>
      err instanceof GraphApiError &&
      err.code === 100 &&
      err.action?.category === 'unsupported' &&
      /Ads Manager/.test(err.action.operatorText),
  );
});
