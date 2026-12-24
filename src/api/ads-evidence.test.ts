// What bounds the spend of an ads object, and how the approval states it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeFbRequest, fbErr, fbOk } from '../core/fakes/index.js';
import { GraphApiError } from '../core/index.js';
import {
  NOT_READ,
  describeBudget,
  lifecycleEvidence,
  nameEvidence,
  readExposure,
  updateEvidence,
  worstCaseSpend,
  type Exposure,
} from './ads-evidence.js';
import { planAdObjectUpdate } from './ads-control.js';
import { planLifecycleChange, readChildCounts } from './ads-lifecycle.js';
import { formatMoney, validateBudgetMinor, withAction } from './ads-money.js';
import { fetchAdsInsights } from './ads-read.js';
import type { AdRecord } from './ads-read.js';

const record = (fields: Record<string, unknown>) => fields as unknown as AdRecord;
const NONE: Exposure = { kind: 'budgets', budgets: [] };

test('money: the major amount first, unless the currency offset is not certain', () => {
  assert.equal(formatMoney(5000, 'usd'), '50.00 USD (5000 minor units)');
  for (const [value, currency] of [
    [5000, 'JPY'],
    [5000, 'KWD'],
    [5000, undefined],
  ] as const) {
    assert.doesNotMatch(formatMoney(value, currency), /50\.00/);
    assert.match(formatMoney(value, currency), /5000/);
  }
  assert.throws(() => validateBudgetMinor('x', Number.NaN), /must be a number/);
  assert.throws(() => validateBudgetMinor('x', 2 ** 60), /too large/);
});

test('a budget and its worst case are stated for every kind of exposure', () => {
  assert.equal(describeBudget(NONE, 'USD'), 'none (no ad sets)');
  assert.equal(worstCaseSpend(NONE, 'USD'), 'nothing: there is no ad set');
  assert.equal(describeBudget(NOT_READ, 'USD'), 'could not be read');
  assert.match(worstCaseSpend(NOT_READ, 'USD'), /^UNKNOWN/);

  const capped: Exposure = { kind: 'capped', holder: 'campaign 1', spendCapMinor: 900 };
  assert.equal(
    describeBudget(capped, 'USD'),
    'spend cap 9.00 USD (900 minor units) (campaign 1)',
  );
  const mixed: Exposure = {
    kind: 'budgets',
    budgets: [
      { holder: 'ad set 1', dailyBudgetMinor: 100 },
      { holder: 'ad set 2', lifetimeBudgetMinor: 700 },
    ],
  };
  assert.match(
    describeBudget(mixed, 'USD'),
    /daily 1\.00 USD.*lifetime 7\.00 USD.*2 ad sets/,
  );
  assert.match(
    worstCaseSpend(mixed, 'USD'),
    /7\.00 USD .* a week.*; 7\.00 USD .* in total/,
  );
});

test('an abort stops the exposure read; any other failure makes it unknown', async () => {
  const fake = createFakeFbRequest();
  const abort = new AbortController();
  fake.on(() => true, fbErr(new GraphApiError('no', { code: 200, httpStatus: 403 })));
  const opts = {
    objectId: '9',
    level: 'ad' as const,
    record: record({ adset_id: '8' }),
    signal: abort.signal,
  };
  assert.equal((await readExposure(fake.fn, opts)).kind, 'unknown');
  abort.abort();
  await assert.rejects(readExposure(fake.fn, opts));
});

test('the caller signal reaches the parent reads', async () => {
  const fake = createFakeFbRequest();
  const { signal } = new AbortController();
  fake.on((r) => r.path === '/8', fbOk({ id: '8', campaign_id: '7' }));
  fake.on((r) => r.path === '/7', fbOk({ id: '7', spend_cap: '500' }));
  const exposure = await readExposure(fake.fn, {
    objectId: '9',
    level: 'ad',
    record: record({ adset_id: '8' }),
    signal,
  });
  assert.deepEqual(exposure, {
    kind: 'capped',
    holder: 'campaign 7',
    spendCapMinor: 500,
  });
  assert.ok(fake.calls.every((r) => r.signal === signal));
});

test('values that were not read are never shown as zero', () => {
  const current = record({});
  const status = updateEvidence(
    current,
    planAdObjectUpdate({ objectId: '1', status: 'ACTIVE' }, { current }),
    undefined,
  );
  assert.deepEqual(
    status.map((item) => item.value),
    ['unknown → ACTIVE', 'UNKNOWN: the budget could not be read'],
  );
  const cap = updateEvidence(
    current,
    planAdObjectUpdate(
      { objectId: '1', level: 'campaign', spendCapMinor: 500 },
      { current, spendCapMaxMinor: 900 },
    ),
    { kind: 'capped', holder: 'campaign 1', spendCapMinor: 500 },
  );
  assert.deepEqual(
    cap.map((item) => item.label),
    ['Campaign spend cap', 'Worst-case spend'],
    'the new cap is not presented as the current budget',
  );
  assert.match(cap[0]?.value ?? '', /^not read or none → /);
  assert.deepEqual(nameEvidence({ name: ' ' }), []);
  assert.equal(nameEvidence({ name: 'A' })[0]?.trusted, undefined, 'names are untrusted');
});

test('a lifecycle change without a status or a level says "unknown"', async () => {
  const plan = planLifecycleChange({
    objectId: '1',
    current: record({}),
    target: 'ARCHIVED',
  });
  assert.equal(plan.childrenAffected, 'unknown');
  const [status, children] = lifecycleEvidence(record({}), {
    fromStatus: plan.fromStatus,
    target: 'ARCHIVED',
    children: plan.childrenAffected,
    exposure: undefined,
    currency: undefined,
  });
  assert.equal(status?.value, 'unknown → ARCHIVED, permanent');
  assert.equal(children?.value, 'unknown');

  for (const answer of [null, {}, { summary: {} }, { summary: { total_count: -1 } }]) {
    const fake = createFakeFbRequest();
    fake.on(() => true, fbOk(answer));
    assert.deepEqual(await readChildCounts(fake.fn, '1', 'adset'), {});
  }
});

test('a reclassified error keeps what Graph said', () => {
  const plain = new GraphApiError('x', { code: 1, httpStatus: 500 });
  const action = {
    category: 'unsupported',
    retryable: false,
    operatorText: 'o',
  } as const;
  const out = withAction(plain, action);
  assert.deepEqual(
    [out.code, out.subcode, out.httpStatus, out.action, out.cause],
    [1, undefined, 500, action, plain],
  );
});

test('a throttled call with a breakdown keeps its own diagnosis, with the signal passed on', async () => {
  const fake = createFakeFbRequest();
  const { signal } = new AbortController();
  const throttled = new GraphApiError('too many breakdown calls', {
    code: 4,
    httpStatus: 400,
    action: { category: 'rate_limit', retryable: true, operatorText: 'wait' },
  });
  fake.on(() => true, fbErr(throttled));
  await assert.rejects(
    fetchAdsInsights(fake.fn, {
      objectId: 'act_1',
      breakdowns: ['age'],
      forceAsync: true,
      signal,
    }),
    (err: unknown) => err === throttled,
  );
  assert.equal(fake.calls[0]?.signal, signal);
  const plain = createFakeFbRequest();
  plain.on(() => true, fbErr(new TypeError('socket')));
  await assert.rejects(
    fetchAdsInsights(plain.fn, { objectId: 'act_1', breakdowns: ['age'] }),
    TypeError,
  );
});
