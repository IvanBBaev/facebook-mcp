// What the harness may do to an ad account. Pure checks: each returns a reason
// to refuse, or undefined. The client (client.mjs) runs them on every call, so
// neither a smoke nor a sweeper can go around them.
//
// The rule is short: the harness may create a PAUSED boost chain and archive it
// again, both on the dedicated test ad account only. It may never activate
// anything and never change a budget. `facebook_boost_post` is an
// `irreversible` write, so the client forwards the operator's FB_CONFIRM_TOKEN
// for it, as it does for a delete. That is only acceptable because the preview
// is checked here first. A `spend` write never gets the token.

import { findMarkerNonce } from './nonce.mjs';

export const BOOST_TOOL = 'facebook_boost_post';
export const ARCHIVE_TOOL = 'facebook_archive_ad_object';

/**
 * Tools the harness never calls, not even for a preview: the one that can set
 * ACTIVE and change budgets, and the copy, which could multiply somebody's
 * campaign. `src/smoke-boost.test.ts` fails when the ads package gains another
 * tool that accepts ACTIVE.
 */
export const FORBIDDEN_ADS_TOOLS = Object.freeze([
  'facebook_update_ad_object',
  'facebook_duplicate_ad_object',
]);

const STATUS_KEY = /^(?:\w+_)?status(?:_option)?$/i;

/** True when an argument named like a status asks for ACTIVE. A list is a read filter. */
function asksForActive(value, depth = 0) {
  if (depth >= 6 || value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, item]) =>
      (STATUS_KEY.test(key) &&
        typeof item === 'string' &&
        item.trim().toUpperCase() === 'ACTIVE') ||
      asksForActive(item, depth + 1),
  );
}

/** Why this call could activate an ads object, or undefined. */
export function activationProblem(tool, args = {}) {
  if (FORBIDDEN_ADS_TOOLS.includes(tool)) {
    return `${tool} can start or multiply ad spend, so the smoke harness never calls it`;
  }
  if (asksForActive(args)) {
    return `${tool} was called with a status of ACTIVE; the smoke harness never activates anything`;
  }
  return undefined;
}

/** Why an ads write is not aimed at the test ad account, or undefined. */
export function adAccountProblem(tool, args, testAdAccountId) {
  if (testAdAccountId === undefined) {
    return `${tool}: no test ad account is configured, so no ads write may be attempted`;
  }
  if (args.ad_account_id !== testAdAccountId) {
    return (
      `${tool}: ads writes are only allowed on ${testAdAccountId}, ` +
      `got ${String(args.ad_account_id)}`
    );
  }
  return undefined;
}

const STEP_LINE =
  /^Step \d+: POST \/(act_\d+)\/\w+ \((campaign|adset|creative|ad)(?:, (\w+))?\)\.$/gm;

/**
 * Why a boost preview may not be applied, or undefined. It must announce exactly
 * the four known steps, on the test account, with every object that can deliver
 * PAUSED. (A creative has no delivery status of its own.)
 */
export function boostPreviewProblem(preview, testAdAccountId) {
  const steps = [...String(preview.summary ?? '').matchAll(STEP_LINE)];
  const seen = steps.map(([, , step]) => step).join(',');
  if (seen !== 'campaign,adset,creative,ad') {
    return `the preview does not list the four boost steps (got "${seen}")`;
  }
  for (const [, account, step, status] of steps) {
    if (account !== testAdAccountId) return `the ${step} step targets ${account}`;
    if (step !== 'creative' && status !== 'PAUSED') {
      return `the ${step} step would be created ${String(status)}, not PAUSED`;
    }
  }
  return undefined;
}

/**
 * Why an archive preview may not be applied, or undefined. The name in it was
 * just read from Meta, so requiring this run's marker there proves that the run
 * created the object, whatever id the caller passed.
 */
export function archivePreviewProblem(preview, { objectId, level, nonce }) {
  const summary = String(preview.summary ?? '');
  if (!summary.startsWith(`Archive ${level} ${objectId} "`)) {
    return `the preview does not describe archiving ${level} ${objectId}`;
  }
  if (findMarkerNonce(summary) !== nonce) {
    return `${level} ${objectId} does not carry this run's marker`;
  }
  return undefined;
}
