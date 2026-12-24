// The in-memory plan store against the port contract, and the write gate over a
// store that is slow or broken, as one in another process could be.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeClock } from '../core/fakes/fakeClock.js';
import { createMemoryJournal } from '../core/fakes/memoryJournal.js';
import type { PlanStore } from '../core/types.js';
import { makeStoredPlan, testPlanStoreContract } from '../testing/harness/plan-store.js';
import { createMemoryPlanStore } from './plan-store.js';
import {
  createWriteGate,
  PLAN_IN_PROGRESS_MESSAGE,
  PLAN_TTL_MS,
  WriteGateError,
  type WriteAction,
  type WriteGate,
} from './write-mode.js';

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Every call takes a turn of the event loop before and after the real work. */
function slowStore(): PlanStore {
  const inner = createMemoryPlanStore();
  const slow = async <T>(work: () => Promise<T>): Promise<T> => {
    await tick();
    const value = await work();
    await tick();
    return value;
  };
  return {
    add: (plan) => slow(() => inner.add(plan)),
    get: (id) => slow(() => inner.get(id)),
    claim: (id) => slow(() => inner.claim(id)),
    release: (id) => slow(() => inner.release(id)),
    finish: (id) => slow(() => inner.finish(id)),
  };
}

testPlanStoreContract('memory store', createMemoryPlanStore);
testPlanStoreContract('slow store', slowStore);

test('memory store: adding a plan sweeps the expired ones', async () => {
  const store = createMemoryPlanStore();
  await store.add(makeStoredPlan({ expiresAt: 5000 }));
  await store.add(makeStoredPlan({ planId: 'new', createdAt: 5000, expiresAt: 6000 }));
  assert.equal(await store.get('plan-1'), undefined);
});

function makeGate(
  planStore: PlanStore,
  confirmed: () => boolean = () => true,
): { gate: WriteGate; clock: ReturnType<typeof createFakeClock> } {
  const clock = createFakeClock(1000);
  const gate = createWriteGate({
    clock,
    journal: createMemoryJournal(clock),
    defaultWriteMode: 'plan',
    planStore,
    confirmer: {
      confirm: () =>
        Promise.resolve({ confirmed: confirmed(), method: 'operator_token' as const }),
    },
  });
  return { gate, clock };
}

function deletePost(perform: () => Promise<string>): WriteAction<string> {
  return {
    tool: 'facebook_delete_post',
    tier: 'irreversible',
    params: { postId: '123' },
    summary: 'Delete post 123',
    perform,
  };
}

async function planIdOf(gate: WriteGate, action: WriteAction<string>): Promise<string> {
  const outcome = await gate.execute(action);
  assert.ok(outcome.kind === 'preview');
  return outcome.preview.planId;
}

function gateError(code: string, message?: string): (err: unknown) => boolean {
  return (err) =>
    err instanceof WriteGateError &&
    err.code === code &&
    (message === undefined || err.message === message);
}

test('gate over a slow store: concurrent applies of one plan perform once', async () => {
  const { gate } = makeGate(slowStore());
  let performed = 0;
  const action = deletePost(async () => {
    performed += 1;
    await tick();
    return 'done';
  });
  const planId = await planIdOf(gate, action);
  const results = await Promise.allSettled(
    [1, 2, 3].map(() => gate.execute({ ...action, apply: true, planId })),
  );
  assert.equal(performed, 1);
  const losers = results.filter((r) => r.status === 'rejected');
  assert.equal(losers.length, 2);
  for (const loser of losers) {
    assert.ok(gateError('plan_not_found', PLAN_IN_PROGRESS_MESSAGE)(loser.reason));
  }
});

test('gate: an expired plan is reported once as expired, then as unknown', async () => {
  const { gate, clock } = makeGate(createMemoryPlanStore());
  const action = deletePost(() => Promise.resolve('done'));
  const planId = await planIdOf(gate, action);
  clock.advance(PLAN_TTL_MS);
  const apply = { ...action, apply: true, planId };
  await assert.rejects(gate.execute(apply), gateError('plan_expired'));
  await assert.rejects(gate.execute(apply), gateError('plan_not_found'));
});

test('gate: concurrent applies of an expired plan never perform', async () => {
  const { gate, clock } = makeGate(slowStore());
  const action = deletePost(() => assert.fail('must not perform'));
  const planId = await planIdOf(gate, action);
  clock.advance(PLAN_TTL_MS);
  const apply = { ...action, apply: true, planId };
  const results = await Promise.allSettled([gate.execute(apply), gate.execute(apply)]);
  const codes = results.map((r) =>
    r.status === 'rejected' && r.reason instanceof WriteGateError
      ? r.reason.code
      : r.status,
  );
  assert.deepEqual(codes.sort(), ['plan_expired', 'plan_not_found']);
});

test('gate: a store that cannot finish a plan does not turn a landed write into an error', async () => {
  const store: PlanStore = {
    ...createMemoryPlanStore(),
    finish: () => Promise.reject(new Error('store down')),
  };
  const { gate } = makeGate(store);
  let performed = 0;
  const action = deletePost(() => Promise.resolve(`done ${(performed += 1)}`));
  const apply = { ...action, apply: true, planId: await planIdOf(gate, action) };
  const outcome = await gate.execute(apply);
  assert.ok(outcome.kind === 'result' && outcome.result.applied);
  await assert.rejects(gate.execute(apply), gateError('plan_not_found'));
  assert.equal(performed, 1);
});

test('gate: a store that cannot release a plan keeps the real refusal and spends the plan', async () => {
  const store: PlanStore = {
    ...createMemoryPlanStore(),
    release: () => Promise.reject(new Error('store down')),
  };
  const { gate } = makeGate(store, () => false);
  const action = deletePost(() => assert.fail('must not perform'));
  const apply = { ...action, apply: true, planId: await planIdOf(gate, action) };
  await assert.rejects(gate.execute(apply), gateError('confirmation_denied'));
  await assert.rejects(gate.execute(apply), gateError('plan_not_found'));
});

test('gate: a refused apply does not end the claim of the apply that follows it', async () => {
  const inner = createMemoryPlanStore();
  const store: PlanStore = {
    ...inner,
    // Another apply claims the plan the moment it is available again.
    release: async (id) => {
      await inner.release(id);
      assert.equal(await inner.claim(id), true);
    },
  };
  const { gate } = makeGate(store, () => false);
  const action = deletePost(() => assert.fail('must not perform'));
  const planId = await planIdOf(gate, action);
  await assert.rejects(
    gate.execute({ ...action, apply: true, planId }),
    gateError('confirmation_denied'),
  );
  assert.equal(await inner.get(planId), 'claimed');
});

test('gate: a store that cannot claim a plan stops the write', async () => {
  const store: PlanStore = {
    ...createMemoryPlanStore(),
    claim: () => Promise.reject(new Error('store down')),
  };
  const { gate } = makeGate(store);
  const action = deletePost(() => assert.fail('must not perform'));
  const planId = await planIdOf(gate, action);
  await assert.rejects(gate.execute({ ...action, apply: true, planId }), /store down/);
});
