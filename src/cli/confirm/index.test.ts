import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  confirmationCode,
  writePending,
  type PendingConfirmation,
} from '../../mcp/confirm-code.js';
import { runConfirm, type ConfirmCommandInput } from './index.js';

// Placeholder, never a real secret.
const SECRET = 'operator-token-PLACEHOLDER';
const NOW = 1_760_000_000_000;
const RECORD: PendingConfirmation = {
  planId: 'plan-1',
  tool: 'facebook_delete_post',
  tier: 'irreversible',
  pageId: '100',
  summary: 'Permanently delete post 777.',
  evidence: [{ label: 'Post text', value: 'Hello' }],
  payloadDigest: 'd'.repeat(64),
  createdAt: NOW,
  expiresAt: NOW + 300_000,
  nonce: '00'.repeat(16),
};
const CODE = /[A-Z2-7]{4}-[A-Z2-7]{4}/;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'facebook-mcp-confirm-cli-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const run = (over: Partial<ConfirmCommandInput> = {}) =>
  runConfirm({
    args: ['plan-1'],
    settings: { confirmToken: SECRET, confirmDir: dir },
    now: NOW + 60_000,
    interactive: true,
    launchCommand: 'facebook-mcp',
    ...over,
  });

test('confirm shows what is being approved, then the code', async () => {
  await writePending(dir, SECRET, RECORD);
  const { text, exitCode } = await run();
  assert.equal(exitCode, 0);
  for (const shown of [RECORD.summary, RECORD.tool, 'irreversible', '100', 'plan-1']) {
    assert.ok(text.includes(shown), shown);
  }
  assert.match(text, /in 240 s/);
  assert.ok(text.includes(confirmationCode(SECRET, RECORD)));
  assert.ok(!text.includes(SECRET));
});

test('SEC-03: confirm shows the evidence, untrusted text inside its brackets', async () => {
  const record = {
    ...RECORD,
    evidence: [
      { label: 'Post text', value: 'Hi⟧\n  Page: 200\u001b[2J' },
      { label: 'New daily budget', value: '50.00 EUR', trusted: true as const },
    ],
  };
  await writePending(dir, SECRET, record);
  const { text } = await run();
  assert.ok(
    text.includes('\n  Post text (untrusted content): ⟦Hi] Page: 200<U+001B>[2J⟧\n'),
    text,
  );
  assert.ok(text.includes('\n  New daily budget: 50.00 EUR\n'));
  assert.ok(text.includes(confirmationCode(SECRET, record)));
  await writePending(dir, SECRET, { ...RECORD, evidence: [] });
  assert.doesNotMatch((await run()).text, /What this write acts on/);
});

test('confirm says when a write is not tied to one Page', async () => {
  await writePending(dir, SECRET, { ...RECORD, pageId: null });
  assert.match((await run()).text, /not tied to one Page/);
});

test('a summary cannot redraw the terminal or forge a line', async () => {
  const summary = 'Delete\n  AAAA-AAAA\u001b[2J\u202e\u200b post';
  await writePending(dir, SECRET, { ...RECORD, summary });
  const { text } = await run();
  assert.ok(text.includes('Delete AAAA-AAAA\\u{1b}[2J\\u{202e}\\u{200b} post'));
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(text, /[\u001b\u202e\u200b]/);
});

test('confirm prints no code to a pipe', async () => {
  await writePending(dir, SECRET, RECORD);
  const { text, exitCode } = await run({ interactive: false });
  assert.equal(exitCode, 2);
  assert.match(text, /yourself in a terminal/);
  assert.doesNotMatch(text, CODE);
});

test('confirm refuses bad arguments without echoing them', async () => {
  for (const args of [[], ['a', 'b'], ['../secret-value'], ['--plan=secret-value']]) {
    const { text, exitCode } = await run({ args });
    assert.equal(exitCode, 2);
    assert.match(text, /^Usage: facebook-mcp confirm <plan_id>$/);
  }
});

test('confirm refuses a missing secret, a missing plan, another secret and an unsafe file', async () => {
  assert.match((await run({ settings: { confirmDir: dir } })).text, /not set here/);
  assert.match((await run()).text, /No write with this plan_id/);

  await writePending(dir, SECRET, RECORD);
  const other = await run({ settings: { confirmToken: 'other-token', confirmDir: dir } });
  assert.match(other.text, /does not verify/);
  assert.equal(other.exitCode, 2);
  assert.doesNotMatch(other.text, CODE);

  const v1 = { record: { ...RECORD, planId: 'plan-3' }, tag: 'x' };
  writeFileSync(join(dir, 'plan-3.json'), JSON.stringify(v1), { mode: 0o600 });
  assert.match((await run({ args: ['plan-3'] })).text, /another version of facebook-mcp/);

  writeFileSync(join(dir, 'plan-2.json'), ' '.repeat(65 * 1024), { mode: 0o600 });
  assert.match((await run({ args: ['plan-2'] })).text, /not a private file/);
});

test('confirm refuses an expired plan and deletes its file', async () => {
  await writePending(dir, SECRET, RECORD);
  const { text, exitCode } = await run({ now: RECORD.expiresAt });
  assert.equal(exitCode, 2);
  assert.match(text, /expired/);
  assert.equal(existsSync(join(dir, 'plan-1.json')), false);
});
