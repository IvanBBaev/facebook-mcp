// Contract tests of the `PlanStore` port. Any implementation runs them by
// calling `testPlanStoreContract` from its own test file.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { PlanStore, StoredPlan } from '../../core/types.js';

/** A complete stored plan: created at 1000, expires at 2000. */
export function makeStoredPlan(over: Partial<StoredPlan> = {}): StoredPlan {
  return {
    planId: 'plan-1',
    tool: 'facebook_delete_post',
    tier: 'irreversible',
    pageId: 'page-1',
    params: { postId: '123', nested: { list: [1, 'two', null] } },
    summary: 'Delete post 123',
    evidence: [{ label: 'Post', value: 'hello' }],
    beforeState: { message: 'hello' },
    createdAt: 1000,
    expiresAt: 2000,
    ...over,
  };
}

/** Register the contract tests for one implementation; `create` returns an empty store. */
export function testPlanStoreContract(
  name: string,
  create: () => PlanStore | Promise<PlanStore>,
): void {
  void test(`${name}: a stored plan is read back unchanged, and reading does not claim it`, async () => {
    const store = await create();
    await store.add(makeStoredPlan());
    assert.deepEqual(await store.get('plan-1'), makeStoredPlan());
    assert.deepEqual(await store.get('plan-1'), makeStoredPlan());
    assert.equal(await store.claim('plan-1'), true);
  });

  void test(`${name}: an unknown plan is absent and cannot be claimed`, async () => {
    const store = await create();
    assert.equal(await store.get('nope'), undefined);
    assert.equal(await store.claim('nope'), false);
    await store.release('nope');
    await store.finish('nope');
    assert.equal(await store.get('nope'), undefined);
  });

  void test(`${name}: exactly one of many concurrent claims wins`, async () => {
    const store = await create();
    await store.add(makeStoredPlan());
    const claims = await Promise.all(
      Array.from({ length: 20 }, () => store.claim('plan-1')),
    );
    assert.equal(claims.filter((won) => won).length, 1);
    assert.equal(await store.get('plan-1'), 'claimed');
  });

  void test(`${name}: a released plan is available again, unchanged, for one more claim`, async () => {
    const store = await create();
    await store.add(makeStoredPlan());
    await store.claim('plan-1');
    await store.release('plan-1');
    assert.deepEqual(await store.get('plan-1'), makeStoredPlan());
    assert.equal(await store.claim('plan-1'), true);
    assert.equal(await store.claim('plan-1'), false);
  });

  void test(`${name}: a finished plan is gone, and a late release does not bring it back`, async () => {
    const store = await create();
    await store.add(makeStoredPlan());
    await store.claim('plan-1');
    await store.finish('plan-1');
    await store.release('plan-1');
    assert.equal(await store.get('plan-1'), undefined);
    assert.equal(await store.claim('plan-1'), false);
  });

  void test(`${name}: finish does not remove a plan nobody has claimed`, async () => {
    const store = await create();
    await store.add(makeStoredPlan());
    await store.finish('plan-1');
    assert.deepEqual(await store.get('plan-1'), makeStoredPlan());
  });

  void test(`${name}: plans are independent of each other`, async () => {
    const store = await create();
    const second = makeStoredPlan({ planId: 'plan-2', summary: 'Delete post 456' });
    await store.add(makeStoredPlan());
    await store.add(second);
    await store.claim('plan-1');
    assert.deepEqual(await store.get('plan-2'), second);
    await store.finish('plan-1');
    assert.equal(await store.claim('plan-2'), true);
  });

  void test(`${name}: adding a plan never drops a live or a claimed one`, async () => {
    const store = await create();
    const live = makeStoredPlan({ planId: 'live', expiresAt: 5001 });
    await store.add(makeStoredPlan());
    await store.add(live);
    await store.claim('plan-1');
    await store.add(makeStoredPlan({ planId: 'new', createdAt: 5000, expiresAt: 6000 }));
    assert.equal(await store.get('plan-1'), 'claimed');
    assert.deepEqual(await store.get('live'), live);
    await store.release('plan-1');
    assert.deepEqual(await store.get('plan-1'), makeStoredPlan());
  });
}
