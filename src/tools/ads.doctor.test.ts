// The doctor names a missing FB_ADS_BUDGET_CEILING (SEC-04) when it matters.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAdsPackage } from './ads.js';
import { makeDeps, makeSettings } from '../testing/harness/doctor.js';
import { adAccountProbeReport } from '../mcp/doctor/ads.js';

const ads = createAdsPackage();
const healthy = () => Promise.resolve({ available: true, summary: 'ad account: ok.' });

test('ads write tools without a budget ceiling raise the ad-account finding to a warning', async () => {
  const { deps } = makeDeps({ packages: [ads], adAccountProbe: healthy });
  const report = await adAccountProbeReport(deps, false);
  assert.equal(report.degraded, true);
  assert.match(report.summary, /^ad account: ok\. FB_ADS_BUDGET_CEILING is not set/);
});

test('a set ceiling, a read-only ads package or no ads package stay silent', async () => {
  const reads = {
    ...ads,
    tools: ads.tools.filter((tool) => tool.writeTier === undefined),
  };
  const quiet = [
    { packages: [ads], settings: makeSettings({ adsBudgetCeiling: 0 }) },
    { packages: [reads] },
    { packages: [] },
  ];
  for (const opts of quiet) {
    const { deps } = makeDeps({ ...opts, adAccountProbe: healthy });
    const report = await adAccountProbeReport(deps, false);
    assert.deepEqual(report, { available: true, summary: 'ad account: ok.' });
  }
});

test('a probe that threw stays "failed", with the ceiling named beside it', async () => {
  const { deps } = makeDeps({
    packages: [ads],
    adAccountProbe: () => Promise.reject(new Error('down')),
  });
  const report = await adAccountProbeReport(deps, false);
  assert.equal(report.failed, true);
  assert.equal(report.degraded, undefined);
  assert.match(report.summary, /down.*FB_ADS_BUDGET_CEILING/);
});
