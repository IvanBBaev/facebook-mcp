// The write-safety sweep (I33, ARC-03): plan mode sends no write, for every tool.
//
// The registry does not check that a tool with a `writeTier` really goes through
// the write gate; a handler that called `ctx.fbRequest` itself would pass the type
// check and lint. So each write tool of every package is called here in plan mode,
// and the gate must see exactly one `execute` while the fake Graph client sees
// reads only. A new write tool has no fixture, so it fails until it gets one.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createFakeClock,
  createFakeFbRequest,
  createFakePageResolver,
  createFakeRedactor,
  createMemoryJournal,
  fbOk,
} from './core/fakes/index.js';
import { createSavedReplyStore, loadSettings, PACKAGE_NAMES } from './core/index.js';
import type {
  FbRequest,
  PackageSpec,
  ToolContext,
  ToolSpec,
  WriteGatePort,
} from './core/index.js';
import { createRegistry, createWriteGate } from './mcp/index.js';
import * as toolPackages from './tools/index.js';

const NOW_MS = Date.parse('2026-08-07T09:00:00Z');
const PAGE_ID = '100200300';
const POST_ID = `${PAGE_ID}_555`;
const COMMENT_ID = '555_777';
const VISITOR_COMMENT_ID = '555_888';
const PSID = '24680135791113';
const ACCOUNT_ID = 'act_1234567890';
const CAMPAIGN_ID = '23851234567890123';
const AD_SET_ID = '23859876543210987';

interface Fixture {
  /** The smallest arguments the tool accepts; never `apply` or `plan_id`. */
  readonly args: Readonly<Record<string, unknown>>;
}

/** What a GET answers, by path. The fake client refuses every other request. */
const READS: Readonly<Record<string, unknown>> = {
  [`/${PAGE_ID}`]: { id: PAGE_ID, name: 'Test Page', about: 'Old' },
  [`/${PAGE_ID}/settings`]: { data: [{ setting: 'PROFANITY_FILTER', value: 'OFF' }] },
  [`/${POST_ID}`]: {
    id: POST_ID,
    message: 'Old',
    is_published: true,
    from: { id: PAGE_ID, name: 'Test Page' },
  },
  [`/${COMMENT_ID}`]: {
    id: COMMENT_ID,
    message: 'Old',
    created_time: '2026-08-06T09:00:00+0000',
    from: { id: PAGE_ID, name: 'Test Page' },
    is_hidden: false,
    can_hide: true,
    can_remove: true,
    can_like: true,
    user_likes: false,
  },
  [`/${VISITOR_COMMENT_ID}`]: {
    id: VISITOR_COMMENT_ID,
    message: 'A question',
    created_time: '2026-08-06T09:00:00+0000',
    from: { id: PSID, name: 'A visitor' },
    can_reply_privately: true,
  },
  [`/${ACCOUNT_ID}`]: {
    id: ACCOUNT_ID,
    name: 'Test account',
    account_status: 1,
    currency: 'EUR',
  },
  [`/${CAMPAIGN_ID}`]: {
    id: CAMPAIGN_ID,
    name: 'Summer sale',
    status: 'PAUSED',
    effective_status: 'PAUSED',
    daily_budget: '5000',
    spend_cap: '100000',
  },
  [`/${AD_SET_ID}`]: {
    id: AD_SET_ID,
    name: 'Ad set',
    targeting: { geo_locations: { countries: ['BG'] }, age_min: 18, age_max: 65 },
  },
};

const FIXTURES: Readonly<Record<string, Fixture>> = {
  facebook_create_post: { args: { message: 'Hello' } },
  facebook_create_photo_post: { args: { photo: 'https://example.com/a.jpg' } },
  facebook_create_video_post: { args: { video: 'https://example.com/a.mp4' } },
  facebook_create_reel: { args: { video: 'clip.mp4' } },
  facebook_create_story: { args: { media_type: 'photo', media: 'photo.jpg' } },
  facebook_update_post: { args: { post_id: POST_ID, action: 'edit', message: 'New' } },
  facebook_delete_post: { args: { post_id: POST_ID } },
  facebook_reply_to_comment: { args: { comment_id: COMMENT_ID, message: 'Hi' } },
  facebook_comment_on_post: { args: { post_id: POST_ID, message: 'Hi' } },
  facebook_edit_comment: { args: { comment_id: COMMENT_ID, message: 'Hi' } },
  facebook_set_comment_visibility: { args: { comment_ids: [COMMENT_ID], hidden: true } },
  facebook_reply_and_hide_comment: { args: { comment_id: COMMENT_ID, message: 'Hi' } },
  facebook_like_comment: { args: { comment_ids: [COMMENT_ID] } },
  facebook_delete_comment: { args: { comment_ids: [COMMENT_ID] } },
  facebook_send_private_reply: {
    args: { comment_id: VISITOR_COMMENT_ID, message: 'Hi' },
  },
  facebook_block_user: { args: { psids: [PSID] } },
  facebook_unblock_user: { args: { psids: [PSID] } },
  facebook_set_moderation_settings: { args: { profanity_filter: 'STRONG' } },
  facebook_send_message: { args: { recipient_id: PSID, message: 'Hi' } },
  facebook_react_to_message: {
    args: { recipient_id: PSID, message_id: 'm_1', reaction: '👍' },
  },
  facebook_upload_message_attachment: {
    args: { type: 'image', url: 'https://example.com/a.jpg' },
  },
  facebook_create_label: { args: { name: 'VIP' } },
  facebook_assign_label: { args: { label_id: '900', recipient_id: PSID } },
  facebook_delete_label: { args: { label_id: '900' } },
  facebook_update_ad_object: {
    args: { object_id: CAMPAIGN_ID, level: 'campaign', status: 'PAUSED' },
  },
  facebook_archive_ad_object: { args: { object_id: CAMPAIGN_ID, level: 'campaign' } },
  facebook_delete_ad_object: { args: { object_id: CAMPAIGN_ID, level: 'campaign' } },
  facebook_upload_ad_image: { args: { file_path: 'photo.jpg' } },
  facebook_update_ad_set_targeting: { args: { ad_set_id: AD_SET_ID, age_min: 21 } },
  facebook_duplicate_ad_object: { args: { object_id: CAMPAIGN_ID, level: 'campaign' } },
  facebook_boost_post: {
    args: {
      profile: PAGE_ID,
      post_id: POST_ID,
      daily_budget_minor: 500,
      spend_cap_minor: 5000,
      countries: ['US'],
      special_ad_category: 'none',
      start_time: '2026-08-08T09:00:00Z',
      end_time: '2026-08-12T09:00:00Z',
    },
  },
  facebook_update_page_profile: { args: { about: 'New' } },
};

/** Write tools that have no preview by design. They must still not touch Graph. */
const NOT_GATED: Readonly<Record<string, Fixture & { readonly reason: string }>> = {
  facebook_save_reply: {
    reason: 'writes a file on this machine; an overwrite returns the old text',
    args: { title: 'Hours', text: 'Open 9 to 5' },
  },
  facebook_delete_saved_reply: {
    reason: 'deletes from a file on this machine and returns the deleted text',
    args: { id: 'seeded' },
  },
};

let dir: string;
before(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'fb-write-safety-')));
  await writeFile(join(dir, 'photo.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]));
  await writeFile(join(dir, 'clip.mp4'), Buffer.alloc(64, 1));
});
after(() => rm(dir, { recursive: true, force: true }));

/** Every tool of every package, resolved by the registry the server uses. */
function registeredTools(): readonly ToolSpec[] {
  const packages: PackageSpec[] = [];
  for (const [name, value] of Object.entries(toolPackages)) {
    if (!/^create\w*Package$/.test(name)) continue;
    const create = value as (deps: object) => PackageSpec;
    packages.push(create({ serverVersion: '0.0.0', sdkVersion: '0.0.0' }));
  }
  const { settings } = loadSettings({
    env: { FB_ACCESS_TOKEN: 'placeholder', FB_TOOL_PACKAGES: 'all' },
    loadEnvFile: false,
  });
  const registry = createRegistry(packages, settings);
  assert.deepEqual(registry.packageNames, PACKAGE_NAMES, 'a package is not swept');
  return registry.tools;
}

const WRITE_TOOLS = registeredTools().filter(
  (spec) => spec.writeTier !== undefined || !spec.annotations.readOnlyHint,
);

interface Observed {
  /** The tool name of each `execute` the gate saw. */
  readonly gated: readonly string[];
  readonly writes: readonly string[];
  readonly status: unknown;
  readonly text: string;
}

const label = (req: FbRequest): string => `${req.method} ${req.path}`;

/** Call one tool as the server does in plan mode, and watch both seams. */
async function callInPlanMode(spec: ToolSpec, fixture: Fixture): Promise<Observed> {
  const clock = createFakeClock(NOW_MS);
  const journal = createMemoryJournal(clock);
  const fb = createFakeFbRequest();
  for (const [path, data] of Object.entries(READS)) {
    fb.on((req) => req.method === 'GET' && req.path === path, fbOk(data));
  }
  const confirmer = {
    confirm: () => Promise.resolve({ confirmed: true, method: 'elicitation' as const }),
  };
  const real = createWriteGate({
    clock,
    journal,
    defaultWriteMode: 'plan',
    confirmer,
    sessionTainted: () => false,
  });
  const gated: string[] = [];
  const writeGate: WriteGatePort = {
    execute: (action) => {
      gated.push(action.tool);
      return real.execute(action);
    },
  };
  const savedReplies = createSavedReplyStore({
    filePath: join(dir, `${spec.name}.json`),
    clock,
  });
  await savedReplies.save(
    PAGE_ID,
    { id: 'seeded', title: 'Seeded', text: 'Seeded text', tags: [] },
    { overwrite: true },
  );
  const { settings } = loadSettings({
    env: {
      FB_ACCESS_TOKEN: 'placeholder',
      FB_PAGE_ID: PAGE_ID,
      FB_MEDIA_DIR: dir,
      FB_AD_ACCOUNT_ID: ACCOUNT_ID,
      FB_ADS_BUDGET_CEILING: '1000000',
      FB_ADS_CAMPAIGN_SPEND_CAP_MAX: '1000000',
    },
    loadEnvFile: false,
  });
  const silent = (): void => undefined;
  const ctx: ToolContext = {
    settings,
    fbRequest: fb.fn,
    pages: createFakePageResolver({
      default: { pageId: PAGE_ID, name: 'Test Page', token: 'placeholder-page' },
    }),
    logger: { debug: silent, info: silent, warn: silent, error: silent },
    redactor: createFakeRedactor(),
    clock,
    journal,
    savedReplies,
    writeGate,
    confirmer,
  };
  let result: { status?: unknown };
  let text: string;
  try {
    const shaped = await spec.handler(fixture.args, ctx);
    text = shaped.content[0]?.text ?? '';
    result = JSON.parse(text) as typeof result;
  } catch (err) {
    // Reported beside the two counts: a write that failed is still a write.
    text = String(err);
    result = {};
  }
  return {
    gated,
    writes: fb.calls.filter((req) => req.method !== 'GET').map(label),
    status: result.status,
    text,
  };
}

test('every write tool has a fixture or a reason, and no entry is stale', () => {
  const known = [...Object.keys(FIXTURES), ...Object.keys(NOT_GATED)];
  assert.deepEqual(known.sort(), WRITE_TOOLS.map((spec) => spec.name).sort());
});

for (const spec of WRITE_TOOLS) {
  const exempt = NOT_GATED[spec.name];
  if (exempt !== undefined) {
    test(`${spec.name} is not gated: ${exempt.reason}`, async () => {
      const seen = await callInPlanMode(spec, exempt);
      assert.deepEqual(seen.gated, [], 'it is gated now: move it to FIXTURES');
      assert.deepEqual(seen.writes, [], seen.text);
      assert.doesNotMatch(seen.text, /"code"|Error/, 'the fixture must be valid');
    });
    continue;
  }
  test(`${spec.name} in plan mode asks the gate once and writes nothing`, async () => {
    const fixture = FIXTURES[spec.name];
    assert.ok(fixture, `${spec.name} is a write tool without a fixture; add one here`);
    const seen = await callInPlanMode(spec, fixture);
    assert.deepEqual(seen.writes, [], 'a preview must not write');
    assert.deepEqual(seen.gated, [spec.name], seen.text);
    assert.equal(seen.status, 'preview', seen.text);
  });
}
