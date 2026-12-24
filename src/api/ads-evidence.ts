// What a pending ads write can spend, and how the approval says it (SEC-03, SEC-04).
//
//   * `readExposure` finds the budget or spend cap an object runs under. Budgets
//     live on the campaign or on its ad sets, and an ad has none, so it follows
//     the parents.
//   * `assertActivationAllowed` applies FB_ADS_BUDGET_CEILING to that exposure
//     when an object without a spend cap is activated. What could not be read is
//     refused, never assumed to be small.
//   * the evidence builders turn the same facts into the lines a person approves.

import type { FbRequestFn, WriteEvidence } from '../core/index.js';
import type { AdUpdatePlan } from './ads-control.js';
import { readAdSetBudgets } from './ads-copy.js';
import type { CopyPlan } from './ads-copy.js';
import type { BoostPlan } from './ads-create.js';
import {
  SPEND_CAP_REMOVAL_SENTINEL,
  adsRefusal,
  formatMinor,
  formatMoney,
} from './ads-money.js';
import { getAdObject } from './ads-read.js';
import type { AdLevel, AdRecord } from './ads-read.js';

// ---------------------------------------------------------------------------
// 1. Exposure
// ---------------------------------------------------------------------------

/** One budget an object spends from. */
export interface BudgetSource {
  /** Which object holds it, e.g. `campaign 123`. */
  readonly holder: string;
  readonly dailyBudgetMinor?: number;
  readonly lifetimeBudgetMinor?: number;
}

/** What bounds the spend of an object. */
export type Exposure =
  | {
      readonly kind: 'capped';
      readonly holder: string;
      readonly spendCapMinor: number;
      /** The budget it paces by, when the object with the cap also holds one. */
      readonly budget?: BudgetSource;
    }
  | { readonly kind: 'budgets'; readonly budgets: readonly BudgetSource[] }
  | { readonly kind: 'unknown'; readonly reason: string };

/** Values a pending update sets; they replace the current ones. */
export interface PendingAmounts {
  readonly dailyBudgetMinor?: number;
  readonly lifetimeBudgetMinor?: number;
  readonly spendCapMinor?: number;
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

/** The budget and spend cap on one record, with the pending values applied. */
function amountsOf(record: AdRecord, pending: PendingAmounts = {}): PendingAmounts {
  const daily = positive(pending.dailyBudgetMinor ?? record.daily_budget_minor);
  const lifetime = positive(pending.lifetimeBudgetMinor ?? record.lifetime_budget_minor);
  const cap = positive(pending.spendCapMinor ?? record.spend_cap_minor);
  return {
    ...(daily !== undefined ? { dailyBudgetMinor: daily } : {}),
    ...(lifetime !== undefined ? { lifetimeBudgetMinor: lifetime } : {}),
    ...(cap !== undefined && cap < SPEND_CAP_REMOVAL_SENTINEL
      ? { spendCapMinor: cap }
      : {}),
  };
}

function localExposure(holder: string, amounts: PendingAmounts): Exposure | undefined {
  const { spendCapMinor, ...budget } = amounts;
  const source = Object.keys(budget).length > 0 ? { holder, ...budget } : undefined;
  if (spendCapMinor !== undefined) {
    return {
      kind: 'capped',
      holder,
      spendCapMinor,
      ...(source !== undefined ? { budget: source } : {}),
    };
  }
  return source !== undefined ? { kind: 'budgets', budgets: [source] } : undefined;
}

/** The cap or budget on the object itself, from the record already read. */
export function ownExposure(
  objectId: string,
  level: AdLevel | undefined,
  record: AdRecord,
  pending?: PendingAmounts,
): Exposure | undefined {
  return localExposure(
    `${level === 'adset' ? 'ad set' : (level ?? 'object')} ${objectId}`,
    amountsOf(record, pending),
  );
}

/**
 * Find what bounds the spend of an object: its own cap or budget, else its
 * parent's, else (a campaign whose ad sets hold the budgets) every ad set's. A
 * read that fails gives `unknown`; only an abort is thrown.
 */
export async function readExposure(
  fbRequest: FbRequestFn,
  opts: {
    readonly objectId: string;
    readonly level: AdLevel | undefined;
    readonly record: AdRecord;
    readonly pending?: PendingAmounts;
    readonly signal?: AbortSignal;
  },
): Promise<Exposure> {
  const { objectId, level, record } = opts;
  const own = ownExposure(objectId, level, record, opts.pending);
  if (own !== undefined) return own;
  if (level === undefined) {
    return {
      kind: 'unknown',
      reason: 'its budget was not read because no `level` was given; pass `level`',
    };
  }
  if (level === 'campaign') {
    const adSets = await readAdSetBudgets(fbRequest, objectId, opts.signal);
    if (
      adSets === undefined ||
      adSets.some(
        (s) => s.dailyBudgetMinor === undefined && s.lifetimeBudgetMinor === undefined,
      )
    ) {
      return {
        kind: 'unknown',
        reason:
          'it has no budget and no spend cap, and the budgets of its ad sets could not all be read',
      };
    }
    return {
      kind: 'budgets',
      budgets: adSets.map(({ id, ...budget }) => ({ holder: `ad set ${id}`, ...budget })),
    };
  }
  const parentLevel = level === 'ad' ? 'adset' : 'campaign';
  const parentId: unknown = level === 'ad' ? record.adset_id : record.campaign_id;
  if (typeof parentId === 'string' && /^\d+$/.test(parentId)) {
    try {
      const parent = await getAdObject(fbRequest, {
        objectId: parentId,
        level: parentLevel,
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      });
      // A campaign that holds neither would send this back down to its ad sets,
      // of which this object is one without a budget: that is an unread budget.
      if (parentLevel === 'campaign') {
        const found = localExposure(`campaign ${parentId}`, amountsOf(parent.object));
        if (found !== undefined) return found;
      } else {
        return await readExposure(fbRequest, {
          objectId: parentId,
          level: parentLevel,
          record: parent.object,
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        });
      }
    } catch (err) {
      if (opts.signal?.aborted === true) throw err;
    }
  }
  return {
    kind: 'unknown',
    reason: 'neither it nor its parent showed a budget or a spend cap that could be read',
  };
}

/**
 * SEC-04: activating an object that no spend cap bounds is a spend of its current
 * budget, so that budget has to be within the ceiling. Being already above it is
 * no excuse here: a paused over-ceiling budget spends nothing until this write.
 */
export function assertActivationAllowed(
  objectId: string,
  exposure: Exposure,
  ceiling: number,
  currency: string | undefined,
): void {
  if (exposure.kind === 'capped') return;
  if (exposure.kind === 'unknown') {
    throw adsRefusal(
      'validation',
      `Refused: ${objectId} cannot be activated under FB_ADS_BUDGET_CEILING: ${exposure.reason}. Nothing was changed.`,
      'Repeat the call with the right `level`. If it is given already, set a campaign spend cap first (`spend_cap_minor` on the campaign), or activate it in Ads Manager.',
    );
  }
  for (const budget of exposure.budgets) {
    for (const [kind, value] of [
      ['daily', budget.dailyBudgetMinor],
      ['lifetime', budget.lifetimeBudgetMinor],
    ] as const) {
      if (value === undefined || value <= ceiling) continue;
      throw adsRefusal(
        'validation',
        `Refused: activating ${objectId} would spend the ${kind} budget of ${budget.holder}, ${formatMinor(value, currency)}, which exceeds FB_ADS_BUDGET_CEILING (${formatMinor(ceiling, currency)}). Nothing was changed.`,
        `Lower that budget to ${String(ceiling)} minor units or less, or ask the operator to raise FB_ADS_BUDGET_CEILING and restart. A campaign with a spend cap of its own is not held to the ceiling when it is activated.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Evidence
// ---------------------------------------------------------------------------

/** A fact this server computed; never use it for text that Graph returned. */
export function fact(label: string, value: string): WriteEvidence {
  return { label, value, trusted: true };
}

/** The object's name: written by whoever manages the account, so untrusted. */
export function nameEvidence(record: object): WriteEvidence[] {
  const { name } = record as { readonly name?: unknown };
  return typeof name === 'string' && name.trim() !== ''
    ? [{ label: 'Object name', value: name }]
    : [];
}

function sum(
  budgets: readonly BudgetSource[],
  key: 'dailyBudgetMinor' | 'lifetimeBudgetMinor',
): number {
  return budgets.reduce((total, budget) => total + (budget[key] ?? 0), 0);
}

/** Current budget, in the account currency. */
export function describeBudget(exposure: Exposure, currency: string | undefined): string {
  if (exposure.kind === 'unknown') return 'could not be read';
  if (exposure.kind === 'capped') {
    const cap = `spend cap ${formatMoney(exposure.spendCapMinor, currency)} (${exposure.holder})`;
    return exposure.budget === undefined
      ? cap
      : `${describeBudget({ kind: 'budgets', budgets: [exposure.budget] }, currency)}; ${cap}`;
  }
  if (exposure.budgets.length === 0) return 'none (no ad sets)';
  const daily = sum(exposure.budgets, 'dailyBudgetMinor');
  const lifetime = sum(exposure.budgets, 'lifetimeBudgetMinor');
  const [only] = exposure.budgets;
  const holder =
    exposure.budgets.length === 1 && only !== undefined
      ? only.holder
      : `${String(exposure.budgets.length)} ad sets together`;
  return `${[
    ...(daily > 0 ? [`daily ${formatMoney(daily, currency)}`] : []),
    ...(lifetime > 0 ? [`lifetime ${formatMoney(lifetime, currency)}`] : []),
  ].join(', ')} (${holder})`;
}

/** The most the object can spend while active, under Meta's pacing rules. */
export function worstCaseSpend(exposure: Exposure, currency: string | undefined): string {
  if (exposure.kind === 'unknown') return 'UNKNOWN: the budget could not be read';
  if (exposure.kind === 'capped') {
    return `${formatMoney(exposure.spendCapMinor, currency)} in total, the spend cap of ${exposure.holder}`;
  }
  const daily = sum(exposure.budgets, 'dailyBudgetMinor');
  const lifetime = sum(exposure.budgets, 'lifetimeBudgetMinor');
  const parts = [
    ...(daily > 0
      ? [
          `${formatMoney(Math.ceil((daily * 7) / 4), currency)} in one day, ${formatMoney(daily * 7, currency)} a week, with NO total limit read`,
        ]
      : []),
    ...(lifetime > 0 ? [`${formatMoney(lifetime, currency)} in total`] : []),
  ];
  return parts.length > 0 ? parts.join('; ') : 'nothing: there is no ad set';
}

/** The exposure of an object whose budget was not read. */
export const NOT_READ: Exposure = { kind: 'unknown', reason: 'not read' };

const FIELD_LABELS: Readonly<Record<string, string>> = {
  status: 'Status',
  daily_budget: 'Daily budget',
  lifetime_budget: 'Lifetime budget',
  spend_cap: 'Campaign spend cap',
};

/**
 * Evidence of a status, budget or spend-cap update. `exposure` is what bounds the
 * object AFTER the write; absent when it was not looked for (a pause).
 */
export function updateEvidence(
  record: AdRecord,
  plan: AdUpdatePlan,
  exposure: Exposure | undefined,
): readonly WriteEvidence[] {
  const show = (value: string | number | undefined, money: boolean): string =>
    value === undefined
      ? money
        ? 'not read or none'
        : 'unknown'
      : money && typeof value === 'number'
        ? formatMoney(value, plan.currency)
        : String(value);
  const changes = plan.changes.map((change) =>
    fact(
      FIELD_LABELS[change.field] ?? change.field,
      `${show(change.from, change.kind !== 'status')} → ${show(change.to, change.kind !== 'status')}`,
    ),
  );
  const paused = plan.params.status === 'PAUSED';
  // A budget being changed already has its line, and a cap being set is not current.
  const current: Exposure | undefined =
    plan.params.spend_cap === undefined || exposure?.kind !== 'capped'
      ? exposure
      : exposure.budget !== undefined
        ? { kind: 'budgets', budgets: [exposure.budget] }
        : undefined;
  return [
    ...nameEvidence(record),
    ...changes,
    ...(current === undefined || plan.changes.some((change) => change.kind === 'budget')
      ? []
      : [fact('Current budget', describeBudget(current, plan.currency))]),
    fact(
      'Worst-case spend',
      paused
        ? 'nothing while it is paused'
        : `${worstCaseSpend(exposure ?? NOT_READ, plan.currency)}${plan.params.status === 'ACTIVE' ? '' : ' (while it is active)'}`,
    ),
  ];
}

/** Evidence of retiring one object with everything under it. */
export function lifecycleEvidence(
  record: AdRecord,
  opts: {
    readonly fromStatus: string | undefined;
    readonly target: string;
    readonly children: number | 'unknown';
    readonly exposure: Exposure | undefined;
    readonly currency: string | undefined;
  },
): readonly WriteEvidence[] {
  return [
    ...nameEvidence(record),
    fact('Status', `${opts.fromStatus ?? 'unknown'} → ${opts.target}, permanent`),
    fact('Ad sets and ads affected', String(opts.children)),
    ...(opts.exposure !== undefined
      ? [fact('Current budget', describeBudget(opts.exposure, opts.currency))]
      : []),
    fact('Worst-case spend', 'nothing: delivery stops'),
  ];
}

/** Evidence of a copy: what the copied budgets can spend once it is activated. */
export function copyEvidence(
  source: object,
  plan: CopyPlan,
  currency: string | undefined,
): readonly WriteEvidence[] {
  const total = plan.worstCaseMinor;
  return [
    ...nameEvidence(source),
    fact(
      'New objects',
      `${String(plan.copiedCount)}, all PAUSED, name suffix "${plan.renameSuffix}"`,
    ),
    fact(
      plan.carriesBudget ? 'Budget copied' : 'Shares the budget of',
      plan.budgetLines.length > 0 ? plan.budgetLines.join('; ') : 'none',
    ),
    fact('Campaign spend cap', formatMoney(plan.spendCapMinor, currency)),
    fact(
      'Worst-case spend',
      `nothing while PAUSED; once activated at most ${formatMoney(total ?? plan.spendCapMinor, currency)} in total`,
    ),
  ];
}

/** Evidence of a boost: the post, the new budget and the most it can cost. */
export function boostEvidence(
  plan: BoostPlan,
  post: { readonly message?: string },
): readonly WriteEvidence[] {
  return [
    ...(post.message !== undefined && post.message.trim() !== ''
      ? [{ label: 'Post text', value: post.message }]
      : []),
    fact('Post', `${plan.objectStoryId} (Page ${plan.pageId})`),
    fact('Current budget', 'none: new campaign'),
    fact(
      'New budget',
      `${plan.budget.kind} ${formatMoney(plan.budget.amountMinor, plan.currency)}`,
    ),
    fact('Campaign spend cap', formatMoney(plan.spendCapMinor, plan.currency)),
    fact(
      'Worst-case spend',
      `nothing while PAUSED; once activated at most ${formatMoney(plan.envelope.totalMaxMinor, plan.currency)} in total`,
    ),
    fact(
      'Audience',
      `${plan.countries.join(', ')}; age ${String(plan.ageMin)}-${String(plan.ageMax)}`,
    ),
  ];
}
