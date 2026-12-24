// Boost smokes: create one PAUSED campaign → ad set → creative → ad chain per
// objective on the test ad account and read back what Meta stored.
//
// This is step D3 of the live gate (README.md, "Live gate"), plus the probes P1
// to P6 of the boost design. It has never run live.
//
// Nothing here spends money. `facebook_boost_post` creates everything PAUSED, the
// client refuses the apply unless the preview says so (ads-guard.mjs), and no
// call that could activate an object leaves the harness. The budget and the
// spend cap are small on top of that, and the start time is four weeks away.
//
// Cleanup belongs to the end sweep: sweepers/ads.sweep.mjs archives the
// campaign, sweepers/posts.sweep.mjs deletes the post.
//
// The smoke collects every read-back before it judges, and prints one verdict
// line even when it fails: a live run is rare, so one wrong field must not hide
// the others.

import { registerSmoke } from '../registry.mjs';
import { paced } from '../pace.mjs';

const OBJECTIVES = [
  ['engagement', 'OUTCOME_ENGAGEMENT'],
  ['traffic', 'OUTCOME_TRAFFIC'],
  ['awareness', 'OUTCOME_AWARENESS'],
];

/** D-META-4 allows at most one unit of the account currency: 100 minor units. */
const DEFAULT_MONEY_MINOR = 100;

const BID_STRATEGY = 'COST_CAP';
/** An EU country, so that the DSA fields are sent and can be read back. */
const COUNTRY = 'BG';
const DSA = { payor: 'facebook-mcp live smoke', beneficiary: 'facebook-mcp live smoke' };
/** Traffic needs a post with a link; the same post serves every objective. */
const LINK = 'https://example.com/';

/** The creative enhancements the boost opts out of (src/api/ads-create.ts). */
export const CREATIVE_OPT_OUTS = Object.freeze([
  'image_template',
  'image_touchups',
  'text_optimizations',
  'inline_comment',
  'video_auto_crop',
]);

const START_OFFSET_MS = 28 * 86_400_000;
/** How long to wait before asking whether a PAUSED ad went to review (P4). */
const REVIEW_DELAY_MS = paced(15_000);

/** The spend cap, daily budget and bid of the chain, in minor units. */
export function boostMoney(env = process.env) {
  const read = (name) => {
    const raw = env[name]?.trim();
    if (raw === undefined || raw === '') return DEFAULT_MONEY_MINOR;
    if (!/^[1-9]\d*$/.test(raw)) {
      throw new Error(`${name} must be a whole number of minor units above zero`);
    }
    return Number(raw);
  };
  const dailyBudget = read('FB_SMOKE_BOOST_DAILY_BUDGET_MINOR');
  return {
    spendCap: read('FB_SMOKE_BOOST_SPEND_CAP_MINOR'),
    dailyBudget,
    bid: Math.max(1, Math.floor(dailyBudget / 2)),
  };
}

/** The unit the preview gives for the bid: a record for META-04, not a check. */
function bidUnit(summary) {
  return / at [^;]*? (per [^.;]+)\./.exec(summary)?.[1] ?? 'not stated';
}

/** Say what a failed chain left, from the server's own report. */
function logFailedChain(ctx, err) {
  const outcome = err?.payload?.result;
  if (outcome?.failed_step === undefined) return;
  const list = (refs) =>
    (refs ?? []).map((ref) => `${ref.step} ${ref.id ?? '(id unknown)'}`).join(', ') ||
    'nothing';
  const { step, error } = outcome.failed_step;
  const subcode = error.subcode === undefined ? '' : `/${error.subcode}`;
  ctx.log.step(
    `the ${step} step failed (${error.code ?? 'no code'}${subcode}); ` +
      `rolled back: ${list(outcome.rolled_back)}; left behind: ${list(outcome.orphaned)}`,
  );
}

async function runBoost(ctx, name, objective) {
  const account = ctx.pages.testAdAccountId;
  const money = boostMoney();
  /** Ordered `key=value` pairs of the verdict line. */
  const verdict = { objective: name, created: 'no' };
  const problems = [];
  const expect = (condition, message) => {
    if (!condition) problems.push(message);
  };
  /** One read-back. A failed read is a finding, not the end of the smoke. */
  const readBack = async (what, tool, args) => {
    try {
      return await ctx.callTool(tool, args);
    } catch (err) {
      problems.push(`${what} could not be read: ${err.message}`);
      return undefined;
    }
  };
  const readObject = async (what, id, level, fields) => {
    const read = await readBack(what, 'facebook_get_ad_object', {
      object_id: id,
      level,
      ...(fields === undefined ? {} : { fields }),
    });
    return read === undefined ? undefined : ctx.unwrap(read.object);
  };

  try {
    const post = await ctx.applyWrite('facebook_create_post', {
      message: ctx.mark(`smoke: boost ${name}`),
      link: LINK,
    });
    const postId = post.applied.result?.postId;
    ctx.assert(typeof postId === 'string', 'facebook_create_post returned no post id');
    ctx.log.step(`created post ${postId}`);

    let boost;
    try {
      boost = await ctx.applyWrite('facebook_boost_post', {
        post_id: postId,
        objective,
        name: ctx.mark(`smoke boost ${name}`),
        spend_cap_minor: money.spendCap,
        daily_budget_minor: money.dailyBudget,
        bid_strategy: BID_STRATEGY,
        bid_amount_minor: money.bid,
        start_time: new Date(Date.now() + START_OFFSET_MS).toISOString(),
        countries: [COUNTRY],
        dsa: DSA,
        special_ad_category: 'none',
        ad_account_id: account,
      });
    } catch (err) {
      logFailedChain(ctx, err);
      throw err;
    }
    const { campaign_id, adset_id, creative_id, ad_id } = boost.applied.result ?? {};
    ctx.assert(
      [campaign_id, adset_id, creative_id, ad_id].every((id) => typeof id === 'string'),
      'the boost did not return all four ids',
    );
    ctx.log.step(
      `created campaign ${campaign_id}, ad set ${adset_id}, creative ${creative_id}, ad ${ad_id}`,
    );
    verdict.created = 'yes';
    verdict['bid-unit'] = JSON.stringify(bidUnit(boost.preview.summary));
    verdict.eligible = boost.preview.warnings.some((w) =>
      w.includes('did not say whether the post is eligible'),
    )
      ? 'unknown'
      : 'yes';

    const campaign = await readObject('the campaign', campaign_id, 'campaign');
    const adset = await readObject('the ad set', adset_id, 'adset');
    const ad = await readObject('the ad', ad_id, 'ad');
    for (const [what, object] of [
      ['campaign', campaign],
      ['ad set', adset],
      ['ad', ad],
    ]) {
      if (object === undefined) continue;
      expect(
        object.status === 'PAUSED' && object.delivering === false,
        `the ${what} ${object.id} is ${object.status}/${object.effective_status}, not PAUSED — ` +
          'pause it in Ads Manager now',
      );
    }
    verdict.status = [campaign, adset, ad].map((o) => o?.status ?? 'unread').join('/');

    expect(
      campaign === undefined || campaign.spend_cap_minor === money.spendCap,
      `the campaign spend cap reads back ${campaign?.spend_cap_minor}, not ${money.spendCap}`,
    );
    verdict['campaign-bid'] = campaign?.bid_strategy ?? 'absent';
    verdict['adset-bid'] = adset?.bid_strategy ?? 'absent';
    expect(
      adset === undefined || adset.bid_strategy === BID_STRATEGY,
      `META-03: the ad set bid strategy reads back ${verdict['adset-bid']}, not ${BID_STRATEGY}`,
    );

    const audience = await readBack('the targeting', 'facebook_get_ad_set_targeting', {
      ad_set_id: adset_id,
      ad_account_id: account,
    });
    verdict['advantage-audience'] =
      audience?.summary?.advantage_audience_state ?? 'unread';
    expect(
      audience === undefined || verdict['advantage-audience'] === 'off',
      `Advantage+ audience reads back ${verdict['advantage-audience']}, not off`,
    );

    const dsa = await readObject('the DSA fields', adset_id, 'adset', [
      'dsa_payor',
      'dsa_beneficiary',
    ]);
    const dsaMatches =
      dsa?.dsa_payor === DSA.payor && dsa?.dsa_beneficiary === DSA.beneficiary;
    verdict.dsa = dsa === undefined ? 'unread' : dsaMatches ? 'match' : 'differs';
    expect(dsa === undefined || dsaMatches, 'the DSA fields do not read back as sent');

    // Read through the ad: facebook_get_ad_object always adds `effective_status`,
    // which is a field of ads objects and not of a creative.
    const holder = await readObject('the creative', ad_id, 'ad', [
      'creative{id,degrees_of_freedom_spec}',
    ]);
    const features =
      holder?.creative?.degrees_of_freedom_spec?.creative_features_spec ?? {};
    const notOut = CREATIVE_OPT_OUTS.filter(
      (key) => features[key]?.enroll_status !== 'OPT_OUT',
    );
    verdict['creative-opt-outs'] =
      holder === undefined
        ? 'unread'
        : `${CREATIVE_OPT_OUTS.length - notOut.length}/${CREATIVE_OPT_OUTS.length}`;
    expect(
      holder === undefined || notOut.length === 0,
      `the creative does not read back OPT_OUT for ${notOut.join(', ')}`,
    );

    // Recorded, not judged: which of these Meta wants is what META-10 asks.
    const target = await readObject('the destination', adset_id, 'adset', [
      'destination_type',
      'promoted_object',
    ]);
    verdict['destination-type'] = target?.destination_type ?? 'absent';
    verdict['promoted-object'] =
      Object.keys(target?.promoted_object ?? {}).join('+') || 'absent';

    const preview = await readBack('the ad preview', 'facebook_get_ad_preview', {
      source: { kind: 'ad', id: ad_id },
      ad_account_id: account,
    });
    // The link carries a view token, so only its presence is reported.
    verdict.preview = typeof preview?.iframeSrc === 'string' ? 'yes' : 'no';

    await new Promise((resolve) => setTimeout(resolve, REVIEW_DELAY_MS));
    const later = await readObject('the ad review state', ad_id, 'ad');
    verdict['ad-review'] = later?.effective_status ?? 'unread';
    expect(later?.delivering !== true, `the ad ${ad_id} is delivering — pause it now`);
  } finally {
    const line = Object.entries(verdict).map(([key, value]) => `${key}=${value}`);
    ctx.log.info(`D3 verdict: ${line.join('; ')}`);
  }
  ctx.assert(problems.length === 0, problems.join(' | '));
}

for (const [name, objective] of OBJECTIVES) {
  registerSmoke({
    id: `boost/${name}`,
    phase: 5,
    title: `Create a PAUSED ${objective} boost and read back what Meta stored`,
    page: 'test',
    writes: true,
    budget: 'ads',
    packages: ['posts', 'ads'],
    // The server refuses every boost without the two limits, and the sweeper
    // cannot archive without the confirmation token.
    requires: [
      'FB_SMOKE_TEST_AD_ACCOUNT_ID',
      'FB_ADS_BUDGET_CEILING',
      'FB_ADS_CAMPAIGN_SPEND_CAP_MAX',
      'FB_CONFIRM_TOKEN',
    ],
    effects: {
      creates: [
        '1 published post with a link on the test Page',
        '1 PAUSED campaign, ad set, creative and ad on the test ad account',
      ],
      cleansUp: [
        'the end sweep archives the campaign with its ad set and ad, and deletes the post',
      ],
      leaves: [
        'the archived campaign, ad set and ad, visible in Ads Manager under Archived',
        'the ad creative (no tool deletes one; it cannot spend)',
      ],
    },
    run: (ctx) => runBoost(ctx, name, objective),
  });
}
