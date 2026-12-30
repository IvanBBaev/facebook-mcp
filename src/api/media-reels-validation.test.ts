// Synchronous Reel validation, planning and error mapping. These tests use no transport.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_THROTTLE_RETRY_AFTER_MS,
  GraphApiError,
  toGraphApiError,
} from '../core/index.js';
import type { ErrorAction, Settings } from '../core/index.js';

import {
  REEL_QUOTA_DEFAULT_RESET_MS,
  REEL_SCHEDULE_MAX_LEAD_MS,
  REEL_SCHEDULE_MIN_LEAD_MS,
  REEL_VIDEO_STATES,
  classifyReelFailure,
  isReelPublishError,
  isReelQuotaError,
  planReelPublish,
  reelLifecycleNotes,
  ruploadPathForReel,
  validateReelSchedule,
  wrapReelError,
  ReelPublishError,
} from './media-reels.js';

const PAGE_ID = 'P1';
const VIDEO_ID = 'v-1';
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const WIRE: Pick<Settings, 'apiVersion' | 'hosts'> = {
  apiVersion: 'v25.0',
  hosts: {
    graph: 'graph.facebook.com',
    graphVideo: 'graph-video.facebook.com',
    rupload: 'rupload.facebook.com',
  },
};

const UPLOAD_PATH = `/video-upload/${WIRE.apiVersion}/${VIDEO_ID}`;

function graphError(
  message: string,
  init: Partial<ErrorAction> & { code?: number } = {},
) {
  const { code = 1, ...actionInit } = init;
  const action: ErrorAction = {
    category: actionInit.category ?? 'unknown',
    retryable: actionInit.retryable ?? false,
    operatorText: actionInit.operatorText ?? message,
    ...(actionInit.nextTool !== undefined ? { nextTool: actionInit.nextTool } : {}),
    ...(actionInit.retryAfterMs !== undefined
      ? { retryAfterMs: actionInit.retryAfterMs }
      : {}),
  };
  return new GraphApiError(message, { code, httpStatus: 400, action });
}

/** The rolling-cap error shape: a BUC throttle whose message names the Reels cap. */
function quotaError(): GraphApiError {
  return graphError(
    '(#80004) Application request limit reached: you have reached the maximum number of Reels you can publish in 24 hours',
    {
      code: 80004,
      category: 'rate_limit',
      retryable: true,
      retryAfterMs: 15 * MINUTE,
      nextTool: 'facebook_usage',
    },
  );
}

function expectReelErrorSync(fn: () => unknown): ReelPublishError {
  try {
    fn();
  } catch (err) {
    if (!isReelPublishError(err)) {
      assert.fail(`expected a ReelPublishError, got ${String(err)}`);
    }
    return err;
  }
  assert.fail('expected the call to throw, but it returned');
}

// Upload target validation

test('ruploadPathForReel refuses an upload target off the allowlisted rupload host', () => {
  const err = expectReelErrorSync(() =>
    ruploadPathForReel(
      'https://evil.example.com/video-upload/v25.0/v-1',
      VIDEO_ID,
      WIRE.apiVersion,
      WIRE.hosts.rupload,
    ),
  );

  assert.equal(err.reel.kind, 'constraint');
  assert.equal(err.reel.phase, 'start');
  assert.match(err.message, /evil\.example\.com/);
  assert.match(err.message, /not the allowlisted rupload host/);
});

test('a reservation id must name one video even when the host omits the upload path', () => {
  for (const id of [' v-1', 'v-1 ', 'v/2', 'v?2', 'v#2', 'v%2F2', 'v\\2', '.', '..']) {
    const err = expectReelErrorSync(() =>
      ruploadPathForReel(undefined, id, WIRE.apiVersion, WIRE.hosts.rupload),
    );
    assert.equal(err.reel.kind, 'constraint');
    assert.equal(err.reel.phase, 'start');
  }
});

test('the upload target keeps its version and encoding when it names the reserved video', () => {
  for (const path of [
    '/video-upload/v25.0/v%2D1',
    '/video-upload/v25.0/v-1/',
    '/x/v-1',
  ]) {
    assert.equal(
      ruploadPathForReel(
        `https://${WIRE.hosts.rupload}${path}?mode=upload`,
        VIDEO_ID,
        WIRE.apiVersion,
        WIRE.hosts.rupload,
      ),
      path,
    );
  }
});

test('ruploadPathForReel falls back when upload_url is unparseable or path-less', () => {
  assert.equal(
    ruploadPathForReel('not a url', VIDEO_ID, WIRE.apiVersion, WIRE.hosts.rupload),
    UPLOAD_PATH,
  );
  assert.equal(
    ruploadPathForReel(
      `https://${WIRE.hosts.rupload}/`,
      VIDEO_ID,
      WIRE.apiVersion,
      WIRE.hosts.rupload,
    ),
    UPLOAD_PATH,
  );
});

// ---------------------------------------------------------------------------
// Scheduling validation
// ---------------------------------------------------------------------------

test('REEL_VIDEO_STATES is exactly the three finish states', () => {
  assert.deepEqual([...REEL_VIDEO_STATES], ['PUBLISHED', 'DRAFT', 'SCHEDULED']);
});

test('a SCHEDULED echo without a Page timezone says so instead of inventing one', () => {
  const echo = validateReelSchedule('SCHEDULED', Math.floor((NOW + DAY) / 1000), NOW);
  assert.ok(echo);
  assert.equal(echo.pageTimezone, undefined);
  assert.match(echo.timezoneCaveat, /timezone was not supplied/);
});

test('validateReelSchedule rejects a time inside the 10-minute minimum lead', () => {
  const err = expectReelErrorSync(() =>
    validateReelSchedule(
      'SCHEDULED',
      Math.floor((NOW + REEL_SCHEDULE_MIN_LEAD_MS - MINUTE) / 1000),
      NOW,
    ),
  );

  assert.equal(err.reel.kind, 'schedule');
  assert.match(err.message, /minutes ahead/);
});

test('validateReelSchedule accepts a time just outside the minimum lead', () => {
  const echo = validateReelSchedule(
    'SCHEDULED',
    Math.floor((NOW + REEL_SCHEDULE_MIN_LEAD_MS + MINUTE) / 1000),
    NOW,
  );
  assert.ok(echo);
  assert.equal(echo.leadMs, REEL_SCHEDULE_MIN_LEAD_MS + MINUTE);
});

test('validateReelSchedule rejects a time beyond the 29-day window', () => {
  const err = expectReelErrorSync(() =>
    validateReelSchedule(
      'SCHEDULED',
      Math.floor((NOW + REEL_SCHEDULE_MAX_LEAD_MS + DAY) / 1000),
      NOW,
    ),
  );

  assert.equal(err.reel.kind, 'schedule');
  assert.match(err.message, /days ahead/);
  assert.match(err.message, /beyond the Reels window/);
});

test('validateReelSchedule requires a time for video_state SCHEDULED', () => {
  const err = expectReelErrorSync(() =>
    validateReelSchedule('SCHEDULED', undefined, NOW),
  );
  assert.equal(err.reel.kind, 'schedule');
  assert.match(err.message, /requires scheduled_publish_time/);
});

test('validateReelSchedule refuses a scheduled time on a non-SCHEDULED state', () => {
  for (const state of ['PUBLISHED', 'DRAFT'] as const) {
    const err = expectReelErrorSync(() =>
      validateReelSchedule(state, Math.floor((NOW + DAY) / 1000), NOW),
    );
    assert.equal(err.reel.kind, 'schedule');
    assert.match(err.message, /only meaningful with video_state=SCHEDULED/);
  }
});

test('validateReelSchedule rejects a millisecond timestamp instead of guessing seconds', () => {
  const err = expectReelErrorSync(() =>
    validateReelSchedule('SCHEDULED', NOW + DAY, NOW),
  );
  assert.equal(err.reel.kind, 'schedule');
  assert.match(err.message, /Unix SECONDS/);
});

test('validateReelSchedule returns undefined for the unscheduled states', () => {
  assert.equal(validateReelSchedule('PUBLISHED', undefined, NOW), undefined);
  assert.equal(validateReelSchedule('DRAFT', undefined, NOW), undefined);
});

// Phase-specific constraints

test('a start-phase constraint text points at permissions rather than the media spec', () => {
  const failure = classifyReelFailure(
    graphError('(#100) Invalid parameter', { code: 100, category: 'validation' }),
    'start',
  );

  assert.equal(failure.kind, 'constraint');
  assert.match(failure.operatorText, /before any bytes moved/);
});

// ---------------------------------------------------------------------------
// Quota mapping (CC-MEDIA-8)
// ---------------------------------------------------------------------------

test('a quota error without a Graph ETA falls back to the rolling 24h reset hint', () => {
  const failure = classifyReelFailure(
    graphError(
      '(#368) You have reached the daily limit of Reels you can publish from the API',
      { code: 368, category: 'permission', retryable: false },
    ),
    'finish',
  );

  assert.equal(failure.kind, 'quota');
  assert.equal(failure.signatureId, 'quota-policy-block');
  assert.equal(failure.verified, false, 'the 368 shape is inferred, not documented');
  assert.equal(failure.retryAfterMs, REEL_QUOTA_DEFAULT_RESET_MS);
  assert.match(failure.operatorText, /Graph did not supply an ETA/);
  assert.match(failure.operatorText, /1440 minutes/);
});

test('a Reels-cap message on an unlisted code still maps to quota, flagged unverified', () => {
  const failure = classifyReelFailure(
    graphError('(#1363030) Reels limit reached for this Page', {
      code: 1363030,
      category: 'unknown',
    }),
    'finish',
  );

  assert.equal(failure.kind, 'quota');
  assert.equal(failure.signatureId, 'quota-message-only');
  assert.equal(failure.verified, false);
});

test('a media rejection worded like the cap is a constraint, not a quota', () => {
  // Meta rejects an over-long Reel with the cap's own vocabulary - "Reels",
  // "limit", "reached" - on a plain validation code. Trusting the wording here
  // would answer a file that is a few seconds too long with "wait 24 h".
  const err = graphError(
    '(#100) Your video does not meet the Reels requirements: the duration limit is 90 seconds and this file reached 214 s',
    { code: 100, category: 'validation' },
  );

  assert.equal(isReelQuotaError(err), false);
  const failure = classifyReelFailure(err, 'finish');
  assert.equal(failure.kind, 'constraint');
  assert.equal(failure.category, 'validation');
  assert.equal(failure.retryable, false);
  assert.equal(failure.retryAfterMs, undefined, 'never advertise a cap reset');
  assert.match(failure.operatorText, /90 s duration/);
});

test('a bare throttle that does not name Reels is NOT reported as a Reels quota', () => {
  const err = graphError('(#4) Application request limit reached', {
    code: 4,
    category: 'rate_limit',
    retryable: true,
    retryAfterMs: 60_000,
  });

  assert.equal(isReelQuotaError(err), false);
  const failure = classifyReelFailure(err, 'finish');
  assert.equal(failure.kind, 'passthrough');
  assert.equal(failure.category, 'rate_limit');
  assert.equal(failure.retryable, true);
  assert.equal(failure.retryAfterMs, 60_000);
});

test("core's generic throttle default is not reported as Graph's reset estimate for the Reels cap", () => {
  // Built through core's own classifier, exactly as the transport builds it.
  // The BUC row stamps its generic 60 s throttle default into `retryAfterMs`
  // when the envelope carries no ETA, so a Reels cap with no ETA reaches this
  // module holding a number Graph never sent.
  const cause = toGraphApiError(
    {
      message: 'You have reached the maximum number of Reels you can publish in 24 hours',
      code: 80004,
    },
    400,
  );
  assert.equal(cause.action?.retryAfterMs, DEFAULT_THROTTLE_RETRY_AFTER_MS);

  const failure = classifyReelFailure(cause, 'finish');

  assert.equal(failure.kind, 'quota');
  assert.doesNotMatch(
    failure.operatorText,
    /Graph estimates access returns in about 1 minutes/,
    'a 24 h rolling cap must not be advertised as clearing in a minute Graph never quoted',
  );
  assert.match(failure.operatorText, /Graph did not supply an ETA/);
  assert.equal(failure.retryAfterMs, REEL_QUOTA_DEFAULT_RESET_MS);
});

test('a Reels cap with a real Graph ETA still surfaces that ETA', () => {
  const cause = toGraphApiError(
    {
      message: 'You have reached the maximum number of Reels you can publish in 24 hours',
      code: 80004,
      estimated_time_to_regain_access: 42,
    },
    400,
  );

  const failure = classifyReelFailure(cause, 'finish');

  assert.equal(failure.kind, 'quota');
  assert.equal(failure.retryAfterMs, 42 * MINUTE);
  assert.match(
    failure.operatorText,
    /Graph estimates access returns in about 42 minutes/,
  );
});

test('isReelQuotaError recognises an already-wrapped quota failure', () => {
  const wrapped = wrapReelError(quotaError(), 'finish');

  assert.equal(isReelQuotaError(wrapped), true);
  assert.equal(isReelQuotaError(new Error('not a graph error')), false);

  // Re-classifying is idempotent and keeps the original phase.
  const again = classifyReelFailure(wrapped, 'start');
  assert.equal(again.phase, 'finish');
  assert.equal(again.kind, 'quota');
});

// ---------------------------------------------------------------------------
// Error wrapping
// ---------------------------------------------------------------------------

test('wrapReelError preserves the Graph envelope and keeps the original as cause', () => {
  const cause = new GraphApiError('(#190) Error validating access token', {
    code: 190,
    subcode: 463,
    type: 'OAuthException',
    fbtraceId: 'trace-123',
    httpStatus: 401,
    action: {
      category: 'auth',
      retryable: false,
      operatorText: 'token expired',
      nextTool: 'facebook_whoami',
    },
  });

  const wrapped = wrapReelError(cause, 'start');

  assert.equal(wrapped.code, 190);
  assert.equal(wrapped.subcode, 463);
  assert.equal(wrapped.type, 'OAuthException');
  assert.equal(wrapped.fbtraceId, 'trace-123');
  assert.equal(wrapped.httpStatus, 401);
  assert.equal(wrapped.cause, cause);
  assert.equal(wrapped.reel.kind, 'passthrough');
  assert.equal(wrapped.reel.category, 'auth');
  assert.equal(wrapped.action?.nextTool, 'facebook_whoami');
  assert.equal(wrapReelError(wrapped, 'finish'), wrapped, 'wrapping is idempotent');
});

test("wrapReelError keeps Meta's user-facing title and message", () => {
  const cause = new GraphApiError('(#100) Invalid parameter', {
    code: 100,
    httpStatus: 400,
    userTitle: 'Video Too Long',
    userMessage: 'Reels must be 90 seconds or shorter.',
  });

  const wrapped = wrapReelError(cause, 'finish');

  assert.equal(wrapped.userTitle, 'Video Too Long');
  assert.equal(wrapped.userMessage, 'Reels must be 90 seconds or shorter.');
});

test('wrapReelError copes with a non-Graph throw', () => {
  const wrapped = wrapReelError(new TypeError('boom'), 'transfer');

  assert.equal(wrapped.reel.kind, 'passthrough');
  assert.equal(wrapped.reel.category, 'unknown');
  assert.equal(wrapped.reel.phase, 'transfer');
  assert.equal(wrapped.code, 0);
  assert.equal(wrapped.httpStatus, 0);
  assert.match(wrapped.reel.operatorText, /non-Graph error: boom/);
});

test('ReelPublishError satisfies both instanceof checks and names itself', () => {
  const err = wrapReelError(quotaError(), 'finish');

  assert.ok(err instanceof ReelPublishError, 'the subclass prototype must be pinned');
  assert.ok(
    err instanceof GraphApiError,
    'existing GraphApiError handling must still work',
  );
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'ReelPublishError');
  assert.equal(isReelPublishError(err), true);
  assert.equal(
    isReelPublishError(new GraphApiError('x', { code: 1, httpStatus: 400 })),
    false,
  );
});

// ---------------------------------------------------------------------------
// Lifecycle notes — the verified/assumed boundary (G-TOOL-3)
// ---------------------------------------------------------------------------

test('lifecycle notes state the Reels read edge as verified', () => {
  const notes = reelLifecycleNotes('PUBLISHED');
  const readEdge = notes.find((note) => note.id === 'reel-read-edge');

  assert.ok(readEdge);
  assert.equal(readEdge.verification, 'verified');
  assert.match(readEdge.text, /video_reels/);
  assert.match(readEdge.text, /does not appear on \/feed/);
});

test('lifecycle notes flag the Reel delete path as unverified rather than guessing', () => {
  const notes = reelLifecycleNotes('DRAFT');
  const del = notes.find((note) => note.id === 'reel-delete-path');

  assert.ok(del);
  assert.equal(del.verification, 'assumed');
  assert.match(del.text, /UNVERIFIED/);
  assert.match(del.text, /G-TOOL-3/);
});

test('lifecycle notes flag scheduled-Reel visibility as unverified', () => {
  const notes = reelLifecycleNotes('SCHEDULED');
  const visibility = notes.find((note) => note.id === 'reel-scheduled-visibility');

  assert.ok(visibility);
  assert.equal(visibility.verification, 'assumed');
  assert.match(visibility.text, /scheduled_posts/);

  const window = notes.find((note) => note.id === 'reel-scheduled-window');
  assert.ok(window);
  assert.equal(window.verification, 'verified');
  assert.match(window.text, /75 days/, 'the feed window is contrasted, not reused');
});

test('every state gets the general notes plus only its own state notes', () => {
  const published = reelLifecycleNotes('PUBLISHED').map((note) => note.id);
  const draft = reelLifecycleNotes('DRAFT').map((note) => note.id);

  assert.ok(published.includes('reel-is-a-video-object'));
  assert.ok(draft.includes('reel-is-a-video-object'));
  assert.ok(published.includes('reel-published'));
  assert.equal(published.includes('reel-draft'), false);
  assert.equal(draft.includes('reel-published'), false);
});

// ---------------------------------------------------------------------------
// Dry-run plan
// ---------------------------------------------------------------------------

test('planReelPublish previews the write without touching the wire', () => {
  const plan = planReelPublish(
    {
      pageId: PAGE_ID,
      byteLength: 2048,
      videoState: 'SCHEDULED',
      description: 'a reel',
      scheduledPublishTime: Math.floor((NOW + DAY) / 1000),
      pageTimezone: 'Europe/Sofia',
    },
    NOW,
  );

  assert.match(plan.summary, /2048-byte Reel/);
  assert.match(plan.summary, /video_state=SCHEDULED/);
  assert.equal(plan.readEdge, `/${PAGE_ID}/video_reels`);
  assert.ok(plan.schedule);
  assert.equal(plan.schedule.epochSeconds, Math.floor((NOW + DAY) / 1000));
  assert.ok(
    plan.warnings.some((warning) => warning.includes('not decoded locally')),
    'the dry run must admit there is no local media probe',
  );
  assert.ok(plan.warnings.some((warning) => warning.includes('rolling 24 h')));
  assert.ok(plan.lifecycle.some((note) => note.id === 'reel-scheduled-visibility'));
});

test('planReelPublish warns about an immediate publish and a missing caption', () => {
  const plan = planReelPublish(
    { pageId: PAGE_ID, byteLength: 10, videoState: 'PUBLISHED' },
    NOW,
  );

  assert.equal(plan.schedule, undefined);
  assert.ok(plan.warnings.some((warning) => warning.includes('no unpublish step')));
  assert.ok(plan.warnings.some((warning) => warning.includes('without a caption')));
});

test('planReelPublish rejects a past schedule in the dry run too', () => {
  const err = expectReelErrorSync(() =>
    planReelPublish(
      {
        pageId: PAGE_ID,
        byteLength: 10,
        videoState: 'SCHEDULED',
        scheduledPublishTime: Math.floor((NOW - DAY) / 1000),
      },
      NOW,
    ),
  );

  assert.equal(err.reel.kind, 'schedule');
  assert.match(err.message, /is in the past/);
});

test('planReelPublish refuses to preview a payload the apply step would reject', () => {
  const err = expectReelErrorSync(() =>
    planReelPublish({ pageId: PAGE_ID, byteLength: 0, videoState: 'PUBLISHED' }, NOW),
  );

  assert.equal(err.reel.kind, 'constraint');
  assert.match(err.message, /empty \(0 bytes\)/);
});
