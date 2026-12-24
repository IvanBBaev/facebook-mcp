// The plan-store port (D-ARC-5): where the write gate keeps the plans that wait
// for an apply. Types only; the one implementation is `createMemoryPlanStore`
// in `mcp/plan-store.ts`. That store lives in one process, so a deployment,
// HTTP included, is a single process: a `plan_id` is known only to the process
// that issued it, and a restart forgets it.

import type { Plan, PlanId, WriteEvidence } from './write.js';

/**
 * The stored plan, plus what the shared {@link Plan} record does not carry: the
 * human-readable `summary` the preview showed, and the evidence beside it.
 *
 * `params` is what the gate COMPARES; `summary` is what a PERSON reads — in the
 * out-of-band confirmation prompt, and afterwards in the journal an operator
 * reconciles a landed mutation against. Read off the apply call, that sentence
 * is authored by the same untrusted turn that is asking to be approved, and can
 * describe something other than the params it is attached to (a tool derives it
 * from state and arguments the plan never bound — an ad account's currency, for
 * one). Binding the machine-readable half of a write while letting its
 * human-readable half be rewritten between preview and apply is only half a
 * binding, so the plan keeps its own copy and the apply path uses that.
 */
export interface StoredPlan extends Plan {
  readonly summary: string;
  readonly evidence?: readonly WriteEvidence[];
}

/**
 * Storage of pending plans. A plan is available, then claimed by one apply, then
 * either available again (`release`) or gone (`finish`). The gate decides whether
 * a plan is valid or expired; the store only keeps it.
 *
 * Only the caller whose `claim` answered true may `release` or `finish`. A claim
 * has no timeout: after a crash the write may have landed, so the plan must not
 * become available again.
 */
export interface PlanStore {
  /**
   * Keep a new plan as available. May drop available plans that had expired by
   * its `createdAt`; never a claimed one.
   */
  add(plan: StoredPlan): Promise<void>;
  /**
   * The available plan, `'claimed'` while an apply holds it, or `undefined`.
   * Changes nothing, so the answer may be out of date by the time it is used.
   */
  get(planId: PlanId): Promise<StoredPlan | 'claimed' | undefined>;
  /**
   * Take an available plan. MUST be one atomic step across every user of the
   * store: of any number of concurrent calls exactly one gets true. False when
   * the plan is claimed or unknown.
   */
  claim(planId: PlanId): Promise<boolean>;
  /** Make a claimed plan available again, unchanged. Otherwise does nothing. */
  release(planId: PlanId): Promise<void>;
  /** Remove a claimed plan for good. Otherwise does nothing. */
  finish(planId: PlanId): Promise<void>;
}
