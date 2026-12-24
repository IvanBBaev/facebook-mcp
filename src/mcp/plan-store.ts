// The in-memory plan store of the write gate (D-ARC-5). The contract, and why a
// deployment is a single process, are in `core/types/plan-store.ts`.

import type { PlanId } from '../core/index.js';
import type { PlanStore, StoredPlan } from '../core/types.js';

/** Create an empty store. Its plans live as long as this process at most. */
export function createMemoryPlanStore(): PlanStore {
  const available = new Map<PlanId, StoredPlan>();
  const claimed = new Map<PlanId, StoredPlan>();

  // No method awaits, so each runs in one synchronous turn: that makes `claim`
  // atomic within the process.
  return {
    add(plan) {
      for (const [id, other] of available) {
        if (other.expiresAt <= plan.createdAt) available.delete(id);
      }
      available.set(plan.planId, plan);
      return Promise.resolve();
    },
    get(planId) {
      return Promise.resolve(
        available.get(planId) ?? (claimed.has(planId) ? 'claimed' : undefined),
      );
    },
    claim(planId) {
      const plan = available.get(planId);
      if (plan === undefined) return Promise.resolve(false);
      available.delete(planId);
      claimed.set(planId, plan);
      return Promise.resolve(true);
    },
    release(planId) {
      const plan = claimed.get(planId);
      if (plan !== undefined) {
        claimed.delete(planId);
        available.set(planId, plan);
      }
      return Promise.resolve();
    },
    finish(planId) {
      claimed.delete(planId);
      return Promise.resolve();
    },
  };
}
