// Sweeper for the boost smokes: archives the ads objects THIS run created.
//
// It finds them the way the other sweepers do, by the run marker in the name
// read back from the ad account. Unlike them it leaves the objects of other runs
// alone and only names them: an ad account is shared with people, an archive
// cannot be undone, and a PAUSED leftover costs nothing. The one exception is a
// marked object that delivers. That must never happen, so it fails the run.
//
// Archived, not deleted: an archived campaign keeps the record of the live check.
// Archiving a campaign takes its ad sets and ads with it, so those are archived
// one by one only when their parent is not among the campaigns handled here.

import { readListing } from '../paging.mjs';
import { registerSweeper } from '../registry.mjs';

const PAGE_SIZE = 100;
/** Bounds the scan; an account with more objects is reported, not called clean. */
const MAX_PAGES = 20;

/** Parents first. */
const LEVELS = [
  ['campaign', 'facebook_list_campaigns'],
  ['adset', 'facebook_list_ad_sets'],
  ['ad', 'facebook_list_ads'],
];

/** Every marked object of one level that is not archived or deleted yet. */
async function listMarked(ctx, tool) {
  const { rows, end } = await readListing(
    ctx.callTool,
    {
      tool,
      args: { ad_account_id: ctx.pages.testAdAccountId },
      pageSize: PAGE_SIZE,
      maxPages: MAX_PAGES,
    },
    (result) => ctx.unwrap(result.objects) ?? [],
  );
  const found = new Map();
  for (const object of rows) {
    const nonce = ctx.findMarkerNonce(object.name);
    if (nonce !== undefined) found.set(object.id, { ...object, nonce });
  }
  return { found: [...found.values()], end };
}

function reasonOf(err) {
  const message = err instanceof Error ? err.message : String(err);
  const hint =
    err?.code === 'confirmation_denied' ? ' (FB_CONFIRM_TOKEN is missing or wrong)' : '';
  return `${message}${hint} — archive it by hand in Ads Manager`;
}

registerSweeper({
  id: 'ads',
  title: "This run's PAUSED boost objects on the test ad account (archived, not deleted)",
  packages: ['ads'],
  requires: ['FB_SMOKE_TEST_AD_ACCOUNT_ID'],
  sweep: async (ctx) => {
    const items = [];
    /** Ids this sweep dealt with or reported; their children need no own entry. */
    const covered = new Set();
    let archived = 0;

    for (const [level, tool] of LEVELS) {
      let listing;
      try {
        listing = await listMarked(ctx, tool);
      } catch (err) {
        items.push({
          kind: level,
          id: '(listing)',
          deleted: false,
          reason: reasonOf(err),
        });
        continue;
      }
      if (listing.end !== 'end') {
        items.push({
          kind: level,
          id: '(listing)',
          deleted: false,
          reason:
            (listing.end === 'bound'
              ? `stopped after ${MAX_PAGES} pages`
              : 'the server withheld rows even at limit 1') +
            '; look for the run marker in Ads Manager',
        });
      }
      for (const object of listing.found) {
        const { id, nonce } = object;
        const parentCovered =
          covered.has(object.campaign_id) || covered.has(object.adset_id);
        if (nonce !== ctx.nonce) {
          covered.add(id);
          if (object.delivering === true) {
            items.push({
              kind: level,
              id,
              nonce,
              deleted: false,
              reason: 'a smoke object of another run is DELIVERING — pause it now',
            });
          } else if (!parentCovered) {
            ctx.log.warn(
              `${level} ${id} (${nonce}) is left from another run; it does not deliver. ` +
                'Archive it by hand.',
            );
          }
          continue;
        }
        if (parentCovered) {
          covered.add(id);
          continue;
        }
        if (archived >= ctx.deleteCap) {
          items.push({
            kind: level,
            id,
            nonce,
            deleted: false,
            reason: `sweep cap (${ctx.deleteCap}) reached — archive it by hand`,
          });
          continue;
        }
        archived += 1;
        try {
          await ctx.archiveAdObject({ objectId: id, level });
          const read = await ctx.callTool('facebook_get_ad_object', {
            object_id: id,
            level,
          });
          const status = ctx.unwrap(read.object)?.status;
          if (status !== 'ARCHIVED') throw new Error(`it still reads back as ${status}`);
          covered.add(id);
          items.push({ kind: level, id, nonce, deleted: true, label: 'archived' });
        } catch (err) {
          // Not covered: its children are still live, so they are tried as well.
          items.push({ kind: level, id, nonce, deleted: false, reason: reasonOf(err) });
        }
      }
    }
    return items;
  },
});
