// SEC-02 / C09 end to end: a server session in this process and the real
// `facebook-mcp confirm` command in a child process, sharing only the state
// directory and FB_CONFIRM_TOKEN.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { createRedactor, loadSettings, type PackageSpec } from './core/index.js';
import { defineTool } from './mcp/index.js';
import {
  confirmableWriteArgs,
  createCorePackage,
  executeWrite,
  gateArgs,
} from './tools/index.js';
import { systemClock } from './index.js';
import {
  ACCESS_TOKEN,
  connect,
  makeHarness,
  parseResult,
} from './testing/harness/server.js';

const LAUNCHER = fileURLToPath(new URL('../bin/facebook-mcp.mjs', import.meta.url));
// Placeholder, never a real secret.
const SECRET = 'operator-confirm-token-4d3c2b1a';
const TOOL = 'facebook_probe_delete';
/** Makes the child believe a person is at a terminal, as a pty would. */
const FAKE_TTY =
  '--import=data:text/javascript,process.stdin.isTTY=true;process.stderr.isTTY=true';

function deletePackage(): PackageSpec {
  return {
    name: 'ads',
    title: 'Delete probe',
    description: 'Test-only irreversible write.',
    enabledByDefault: false,
    tools: [
      defineTool({
        name: TOOL,
        title: 'Delete probe',
        description: 'Test-only.',
        inputSchema: z.object({ ...confirmableWriteArgs, note: z.string() }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
        writeTier: 'irreversible',
        handler: (input, ctx) =>
          executeWrite(ctx, {
            tool: TOOL,
            tier: 'irreversible',
            params: { note: input.note },
            ...gateArgs(input),
            summary: `delete the note "${input.note}"`,
            perform: () => Promise.resolve({ note: input.note }),
          }),
      }),
    ],
  };
}

function runConfirmCli(dir: string, args: readonly string[], tty: boolean) {
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: dir,
    XDG_STATE_HOME: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    FB_CONFIRM_TOKEN: SECRET,
  };
  for (const name of ['NODE_V8_COVERAGE', 'SystemRoot']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return spawnSync(
    process.execPath,
    [...(tty ? [FAKE_TTY] : []), LAUNCHER, 'confirm', ...args],
    { cwd: dir, env, encoding: 'utf8', timeout: 20_000 },
  );
}

test('SEC-02: a code from `facebook-mcp confirm` approves one write across two processes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'facebook-mcp-confirm-e2e-'));
  const { settings, report } = loadSettings({
    env: {
      FB_ACCESS_TOKEN: ACCESS_TOKEN,
      FB_TOOL_PACKAGES: 'ads',
      FB_CONFIRM_TOKEN: SECRET,
      FB_CONFIRM_TOKEN_MODE: 'code',
      XDG_STATE_HOME: dir,
      LOCALAPPDATA: dir,
    },
    loadEnvFile: false,
  });
  assert.ok(!report.warnings.some((p) => p.field === 'FB_CONFIRM_TOKEN_MODE'));
  const { deps, journal } = makeHarness({
    settings,
    packages: [
      createCorePackage({ serverVersion: '0', sdkVersion: '0' }),
      deletePackage(),
    ],
  });
  const redactor = createRedactor({ secrets: [SECRET, ACCESS_TOKEN] });
  // Real time: the child compares the plan expiry with its own clock.
  const { client, close } = await connect({ ...deps, clock: systemClock, redactor });
  const transcript: string[] = [];
  const call = async (args: Record<string, unknown>) => {
    const result = (await client.callTool({
      name: TOOL,
      arguments: args,
    })) as CallToolResult;
    transcript.push(JSON.stringify(result));
    return parseResult(result);
  };
  const planOf = async (note: string) => String((await call({ note }))['planId']);

  try {
    const planId = await planOf('spam');
    const apply = { note: 'spam', apply: true, plan_id: planId };
    const first = await call(apply);
    assert.equal(first['code'], 'confirmation_denied');
    assert.ok(String(first['error']).includes(`confirm ${planId}`));

    const piped = runConfirmCli(dir, [planId], false);
    assert.equal(piped.status, 2, piped.stderr);
    assert.match(piped.stderr, /yourself in a terminal/);

    const shown = runConfirmCli(dir, [planId], true);
    assert.equal(shown.status, 0, shown.stderr);
    assert.equal(shown.stdout, '');
    assert.match(shown.stderr, /delete the note "spam"/);
    const code = /^ {2}([A-Z2-7]{4}-[A-Z2-7]{4})$/m.exec(shown.stderr)?.[1];
    assert.ok(code !== undefined, shown.stderr);

    const otherPlan = await planOf('announcement');
    const other = { note: 'announcement', apply: true, plan_id: otherPlan };
    await call(other);
    const replayed = await call({ ...other, confirm_token: code });
    assert.equal(replayed['code'], 'confirmation_denied');
    const altered = await call({ ...apply, note: 'announcement', confirm_token: code });
    assert.equal(altered['code'], 'plan_mismatch');

    const applied = await call({ ...apply, confirm_token: code });
    assert.equal(applied['status'], 'applied');
    const reused = await call({ ...apply, confirm_token: code });
    assert.equal(reused['code'], 'plan_not_found');
    assert.equal(runConfirmCli(dir, [planId], true).status, 2, 'nothing left to confirm');

    const outside = transcript.join('\n') + JSON.stringify(journal.entries);
    for (const secret of [code, code.replace('-', ''), SECRET]) {
      assert.ok(!outside.includes(secret), 'a secret reached a result or the journal');
    }
    assert.equal(journal.entries.filter((e) => e.outcome === 'applied').length, 1);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('`confirm --help` prints the usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'facebook-mcp-confirm-help-'));
  try {
    const help = runConfirmCli(dir, ['--help'], false);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /confirm <plan_id>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
