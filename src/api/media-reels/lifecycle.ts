// Lifecycle notes per video_state (X10 split of `media-reels.ts`).

import { REEL_EDGE, REEL_PROCESSING_NOTE } from './constants.js';
import type { ReelVideoState } from './constants.js';

// ---------------------------------------------------------------------------
// 4. Lifecycle notes — the verified/assumed boundary (CC-MEDIA-9, G-TOOL-3)
// ---------------------------------------------------------------------------

/**
 * One durable fact (or open question) about how a Reel behaves after publishing.
 * `verification` is part of the payload on purpose: an operator acting on an
 * `assumed` note needs to know it is assumed.
 */
export interface ReelLifecycleNote {
  readonly id: string;
  readonly verification: 'verified' | 'assumed';
  readonly text: string;
}

/** Notes that apply to every Reel regardless of `video_state`. */
export const REEL_LIFECYCLE_NOTES: readonly ReelLifecycleNote[] = [
  {
    id: 'reel-read-edge',
    verification: 'verified',
    text: `A Reel is invisible to the post read endpoints: it does not appear on /feed, /posts or /published_posts. List Reels via GET /{page-id}/${REEL_EDGE}.`,
  },
  {
    id: 'reel-is-a-video-object',
    verification: 'verified',
    text: 'A Reel is a VIDEO object identified by a bare video id, not a {page-id}_{post-id} feed pair. Anything keyed on the feed-post id shape will not address it.',
  },
  {
    id: 'reel-delete-path',
    verification: 'assumed',
    text: '✎ UNVERIFIED (G-TOOL-3, Phase 2): whether facebook_delete_post accepts a Reel video id, or whether Reels need their own delete path. The docs are ambiguous here; do not assume the feed delete path works.',
  },
  {
    id: 'reel-processing-async',
    verification: 'verified',
    text: REEL_PROCESSING_NOTE,
  },
];

const REEL_STATE_NOTES: Readonly<Record<ReelVideoState, readonly ReelLifecycleNote[]>> = {
  PUBLISHED: [
    {
      id: 'reel-published',
      verification: 'verified',
      text: 'video_state=PUBLISHED goes live as soon as Meta finishes encoding; there is no second confirm step, so this is effectively irreversible from the model side.',
    },
  ],
  DRAFT: [
    {
      id: 'reel-draft',
      verification: 'verified',
      text: 'video_state=DRAFT is not publicly visible; it waits in Meta Business Suite for a human to publish it.',
    },
    {
      id: 'reel-draft-readback',
      verification: 'assumed',
      text: `✎ UNVERIFIED (G-TOOL-3, Phase 2): whether a DRAFT Reel is readable via GET /{page-id}/${REEL_EDGE} or only in Business Suite. If a read-back comes up empty, that is not proof the draft was lost.`,
    },
  ],
  SCHEDULED: [
    {
      id: 'reel-scheduled-window',
      verification: 'verified',
      text: 'video_state=SCHEDULED requires scheduled_publish_time strictly more than 10 minutes ahead and within 29 days — a tighter window than a scheduled feed post (10 min – 75 days).',
    },
    {
      id: 'reel-scheduled-visibility',
      verification: 'assumed',
      text: `✎ UNVERIFIED (G-TOOL-3, Phase 2): where a SCHEDULED Reel is listed before it goes live — /scheduled_posts, /${REEL_EDGE}, or both. The docs do not settle it; check both edges rather than assuming /scheduled_posts.`,
    },
  ],
};

/** The lifecycle notes relevant to one `video_state`, general notes first. */
export function reelLifecycleNotes(state: ReelVideoState): readonly ReelLifecycleNote[] {
  return [...REEL_LIFECYCLE_NOTES, ...REEL_STATE_NOTES[state]];
}
