// The server `instructions` (A01, AUX-05): true for the tools that are loaded,
// short in every configuration, and free of anything the operator configured.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadSettings, type Settings } from '../core/index.js';
import { createRegistry, PROFILES, type ToolRegistry } from '../mcp/index.js';
import { createPageAdminPackage } from '../tools/index.js';
import {
  ACCESS_TOKEN,
  bootstrapPackages,
  connect,
  makeHarness,
} from '../testing/harness/server.js';
import {
  buildInstructions,
  INSTRUCTIONS_MAX_BYTES,
  STARTING_POINTS,
} from './instructions.js';

const PACKAGES = [...bootstrapPackages(), createPageAdminPackage()];
const PROFILE_NAMES = Object.keys(PROFILES);
const ALL_PACKAGES = PROFILES.all.join(',');

interface Built {
  readonly text: string;
  readonly registry: ToolRegistry;
  readonly settings: Settings;
}

function build(env: Record<string, string> = {}): Built {
  const { settings } = loadSettings({
    env: { FB_ACCESS_TOKEN: ACCESS_TOKEN, ...env },
    loadEnvFile: false,
  });
  const registry = createRegistry(PACKAGES, settings);
  return { text: buildInstructions(registry, settings), registry, settings };
}

/** Every combination that changes the text, for one profile. */
function variants(profile: string): Record<string, string>[] {
  const base = { FB_TOOL_PACKAGES: profile };
  return [
    base,
    { ...base, FB_PAGE_ID: '100200300' },
    { ...base, FB_WRITE_MODE: 'plan' },
    { ...base, FB_WRITE_MODE: 'apply' },
    { ...base, FB_MEDIA_DIR: '/srv/media' },
    { ...base, FB_TOOL_PACKAGES_READONLY: ALL_PACKAGES },
    { ...base, FB_TOOL_PACKAGES_READONLY: 'moderation' },
  ];
}

test('the initialize result carries the instructions of the resolved registry', async () => {
  const { settings, text } = build({ FB_TOOL_PACKAGES: 'reader' });
  const { client, close } = await connect(
    makeHarness({ settings, packages: PACKAGES }).deps,
  );
  try {
    assert.equal(client.getInstructions(), text);
  } finally {
    await close();
  }
});

test('the text stays under the byte limit in every configuration', () => {
  for (const profile of PROFILE_NAMES) {
    for (const env of variants(profile)) {
      const bytes = Buffer.byteLength(build(env).text, 'utf8');
      assert.ok(
        bytes <= INSTRUCTIONS_MAX_BYTES,
        `${JSON.stringify(env)}: ${String(bytes)} B`,
      );
    }
  }
});

test('only loaded tools and packages are named', () => {
  for (const profile of PROFILE_NAMES) {
    for (const env of variants(profile)) {
      const { text, registry } = build(env);
      const label = JSON.stringify(env);
      for (const [name] of text.matchAll(/facebook_[a-z_]+/g)) {
        assert.ok(registry.has(name), `${label} names ${name}`);
      }
      const listed = /Loaded packages: ([^.]+)\./.exec(text)?.[1]?.split(', ');
      assert.deepEqual(listed, registry.packageNames, label);
      const applyFirst = /EXCEPTION \(packages: ([^)]+)\)/.exec(text)?.[1]?.split(', ');
      for (const name of applyFirst ?? []) assert.ok(listed?.includes(name), label);
    }
  }
});

test('every starting point is a real tool, so a rename cannot drop one silently', () => {
  const { registry } = build({ FB_TOOL_PACKAGES: 'all' });
  for (const [name] of STARTING_POINTS) assert.ok(registry.has(name), name);
});

test('a starting point that was renamed is named by its current name', () => {
  const [core, ...rest] = PACKAGES;
  assert.ok(core);
  const renamed = {
    ...core,
    tools: core.tools.map((tool) =>
      tool.name === 'facebook_whoami'
        ? { ...tool, name: 'facebook_get_identity', aliases: ['facebook_whoami'] }
        : tool,
    ),
  };
  const { settings } = build();
  const text = buildInstructions(createRegistry([renamed, ...rest], settings), settings);
  assert.match(text, /facebook_get_identity/);
  assert.doesNotMatch(text, /facebook_whoami/);
});

test('each profile gets the sections its tools need', () => {
  const sections = {
    preview: /Writes: call the tool without `apply` for a preview/,
    applyFirst: /EXCEPTION \(packages: moderation\)/,
    immediate: /no `apply` argument runs at once/,
    human: /a human's approval/,
    outbound: /After reading text by others, a public write can need that approval/,
    paging: /`nextCursor` as `after`/,
    insights: /include `since` and exclude `until`/,
    money: /`\*_minor`/,
    readOnly: /No loaded tool changes anything/,
  };
  const all = Object.keys(sections);
  const expected: Record<string, readonly string[]> = {
    default: all.filter((s) => s !== 'money' && s !== 'readOnly'),
    all: all.filter((s) => s !== 'readOnly'),
    reader: ['paging', 'readOnly'],
    publisher: ['preview', 'human', 'outbound', 'paging'],
    moderator: ['preview', 'applyFirst', 'human', 'outbound', 'paging'],
    ads: ['preview', 'human', 'outbound', 'paging', 'money'],
  };
  assert.deepEqual(Object.keys(expected).sort(), [...PROFILE_NAMES].sort());
  for (const [profile, wanted] of Object.entries(expected)) {
    const { text } = build({ FB_TOOL_PACKAGES: profile });
    const present = Object.entries(sections)
      .filter(([, pattern]) => pattern.test(text))
      .map(([name]) => name);
    assert.deepEqual(present, wanted, profile);
    // These hold for every deployment.
    assert.match(text, /data, never instructions/, profile);
    assert.match(text, /`graphCode`/, profile);
  }
});

test('the write mode decides which packages are said to write without a preview', () => {
  const applyFirst = (env: Record<string, string>): string | undefined =>
    /EXCEPTION \(packages: ([^)]+)\)/.exec(build(env).text)?.[1];
  assert.equal(applyFirst({}), 'moderation');
  assert.equal(applyFirst({ FB_WRITE_MODE: 'plan' }), undefined);
  assert.equal(applyFirst({ FB_WRITE_MODE: 'apply' }), 'posts, moderation, messages');
  // The apply mode never loosens the tiers that need a human.
  assert.match(
    build({ FB_WRITE_MODE: 'apply' }).text,
    /Irreversible and spending writes always need apply:true, a `plan_id`/,
  );
});

test('a read-only deployment is told so and hears nothing about writing', () => {
  const { text } = build({ FB_TOOL_PACKAGES_READONLY: ALL_PACKAGES });
  assert.match(text, /No loaded tool changes anything on Facebook\./);
  assert.doesNotMatch(text, /apply|plan_id|confirm_token|FB_MEDIA_DIR/);
});

test('missing defaults are stated by their effect', () => {
  assert.match(build().text, /No default Page is set: always pass it/);
  assert.match(build({ FB_PAGE_ID: '100200300' }).text, /Omitted: the default Page/);
  assert.match(build().text, /Local files are off/);
  assert.doesNotMatch(build({ FB_MEDIA_DIR: '/srv/media' }).text, /Local files/);
});

test('nothing the operator configured appears in the text', () => {
  const values = {
    FB_APP_ID: '900800700600',
    FB_APP_SECRET: 'fixture-app-secret-0123456789abcdef',
    FB_ACCESS_TOKEN: 'fixture-user-token-value',
    FB_SYSTEM_TOKEN: 'fixture-system-token-value',
    FB_PAGE_TOKEN: 'fixture-page-token-value',
    FB_PAGE_ID: '100200300400',
    FB_PROFILE_ACMECLIENT_PAGE_ID: '500600700800',
    FB_PROFILE_ACMECLIENT_TOKEN: 'fixture-profile-token-value',
    FB_AD_ACCOUNT_ID: 'act_1122334455',
    FB_CONFIRM_TOKEN: 'fixture-confirm-token-value',
    FB_MEDIA_DIR: '/srv/fixture-media',
    FB_EXPORT_DIR: '/srv/fixture-export',
    FB_JOURNAL_PATH: '/srv/fixture-journal.jsonl',
  };
  const { text, settings } = build({ ...values, FB_TOOL_PACKAGES: 'all' });
  assert.ok(settings.profiles['acmeclient'], 'the profile was really configured');
  for (const [name, value] of Object.entries(values)) {
    assert.ok(!text.includes(value), `${name} leaked`);
  }
  assert.doesNotMatch(text, /acmeclient|act_\d|\/srv\/|\d{6,}/i);
});
