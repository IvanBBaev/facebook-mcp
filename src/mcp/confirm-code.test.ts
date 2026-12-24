// Per-plan confirmation codes (SEC-02, task C09), driven through the real
// confirmer and write gate wherever the property belongs to the pair.

import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock, createMemoryJournal } from '../core/fakes/index.js';
import {
  codeMatches,
  confirmationCode,
  isSafePlanId,
  readPending,
  removePending,
  sweepPending,
  writePending,
  type PendingConfirmation,
} from './confirm-code.js';
import {
  MAX_CODE_FAILURES_PER_PLAN,
  MAX_CODE_FAILURES_PER_PROCESS,
  createConfirmer,
  setConfirmLaunchCommand,
  type ConfirmerDeps,
  type PlanBinding,
} from './confirm.js';
import {
  PLAN_TTL_MS,
  WriteGateError,
  createWriteGate,
  digestPayload,
  type WriteAction,
} from './write-mode.js';

// Placeholder, never a real secret.
const SECRET = 'operator-token-PLACEHOLDER';
const T0 = 1_760_000_000_000;
const POSIX = process.platform !== 'win32';
const WRONG = 'AAAA-AAAA';

let dir: string;
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'facebook-mcp-confirm-')), 'confirm');
});
afterEach(() => {
  rmSync(join(dir, '..'), { recursive: true, force: true });
});

const RECORD: PendingConfirmation = {
  planId: 'plan-1',
  tool: 'facebook_delete_post',
  tier: 'irreversible',
  pageId: '100',
  summary: 'Permanently delete post 777.',
  evidence: [{ label: 'Post text', value: 'Hello' }],
  payloadDigest: 'd'.repeat(64),
  createdAt: T0,
  expiresAt: T0 + PLAN_TTL_MS,
  nonce: '00'.repeat(16),
};

function binding(over: Partial<PlanBinding> = {}): PlanBinding {
  return {
    planId: 'plan-1',
    tool: RECORD.tool,
    tier: 'irreversible',
    pageId: '100',
    summary: RECORD.summary,
    payloadDigest: RECORD.payloadDigest,
    createdAt: T0,
    expiresAt: T0 + PLAN_TTL_MS,
    now: () => T0 + 1,
    ...over,
  };
}

function codeConfirmer(over: Partial<ConfirmerDeps> = {}) {
  const confirmer = createConfirmer({
    settings: { confirmToken: SECRET, confirmTokenMode: 'code', confirmDir: dir },
    ...over,
  });
  return (b: PlanBinding | undefined, supplied?: string) =>
    confirmer.confirm(
      { tool: RECORD.tool, tier: 'irreversible', summary: RECORD.summary, reason: 'r' },
      supplied,
      b,
    );
}

/** What the operator would read off `facebook-mcp confirm`. */
async function operatorCode(planId: string): Promise<string> {
  const record = await readPending(dir, SECRET, planId);
  if (typeof record === 'string') assert.fail(`pending confirmation: ${record}`);
  return confirmationCode(SECRET, record);
}

/** A real gate over the real code-mode confirmer. */
function gateHarness() {
  const clock = createFakeClock(T0);
  const journal = createMemoryJournal(clock);
  const performed: unknown[] = [];
  const gate = createWriteGate({
    clock,
    journal,
    defaultWriteMode: 'apply',
    confirmer: createConfirmer({
      settings: { confirmToken: SECRET, confirmTokenMode: 'code', confirmDir: dir },
    }),
    sessionTainted: () => false,
  });
  const action = (id: string, over: Partial<WriteAction> = {}): WriteAction => ({
    tool: 'facebook_delete_post',
    tier: 'irreversible',
    pageId: '100',
    params: { post_id: id },
    summary: `Permanently delete post ${id}.`,
    perform: () => {
      performed.push(id);
      return Promise.resolve({ id });
    },
    ...over,
  });
  const plan = async (id: string): Promise<string> => {
    const outcome = await gate.execute(action(id));
    assert.ok(outcome.kind === 'preview');
    return outcome.preview.planId;
  };
  const apply = (id: string, planId: string, code?: string, over = {}) =>
    gate.execute(
      action(id, {
        apply: true,
        planId,
        ...(code !== undefined ? { confirmToken: code } : {}),
        ...over,
      }),
    );
  return { clock, journal, performed, gate, action, plan, apply };
}

const denied = (pattern: RegExp) => (err: unknown) =>
  err instanceof WriteGateError &&
  err.code === 'confirmation_denied' &&
  pattern.test(err.message);

// --- The code ---------------------------------------------------------------

test('SEC-02: a code changes with every field it is bound to, and with the secret', () => {
  const code = confirmationCode(SECRET, RECORD);
  assert.match(code, /^[A-Z2-7]{4}-[A-Z2-7]{4}$/);
  assert.equal(confirmationCode(SECRET, { ...RECORD }), code);
  const variants: Partial<PendingConfirmation>[] = [
    { planId: 'plan-2' },
    { tool: 'facebook_delete_comment' },
    { tier: 'spend' },
    { pageId: null },
    { summary: 'Delete something else' },
    { evidence: [{ label: 'Post text', value: 'Hello', trusted: true }] },
    { payloadDigest: 'e'.repeat(64) },
    { createdAt: T0 + 1 },
    { expiresAt: T0 + 1 },
    { nonce: '11'.repeat(16) },
  ];
  assert.equal(variants.length, Object.keys(RECORD).length, 'every field is covered');
  for (const change of variants) {
    assert.notEqual(confirmationCode(SECRET, { ...RECORD, ...change }), code);
  }
  assert.notEqual(confirmationCode(`${SECRET}x`, RECORD), code);
  for (const evidence of [
    [],
    [{ label: 'Post text', value: 'Hello!' }],
    [{ label: 'Author', value: 'Hello' }],
    [...RECORD.evidence, ...RECORD.evidence],
  ]) {
    assert.notEqual(confirmationCode(SECRET, { ...RECORD, evidence }), code);
  }
});

test('codeMatches forgives case, spaces and the dash, and nothing else', () => {
  for (const ok of ['ABCD-2345', 'abcd2345', ' ab cd-23 45 ']) {
    assert.equal(codeMatches(ok, 'ABCD-2345'), true, ok);
  }
  for (const bad of ['', 'ABCD-234', 'ABCD-23455', 'ABCD-2346', 'x'.repeat(100_000)]) {
    assert.equal(codeMatches(bad, 'ABCD-2345'), false);
  }
});

test('digestPayload ignores key order, keeps types apart and refuses opaque values', () => {
  const digest = digestPayload({ a: 1, b: { c: [true, null], d: 'x' } });
  assert.match(digest ?? '', /^[0-9a-f]{64}$/);
  assert.equal(digestPayload({ b: { d: 'x', c: [true, null] }, a: 1 }), digest);
  const distinct = [
    {},
    { a: 1 },
    { a: '1' },
    { a: 1n },
    { a: null },
    { a: undefined },
    { a: 'null' },
    { a: [] },
    { a: [1] },
    { a: ['1,2'] },
    { a: ['1', '2'] },
    { a: {} },
  ].map(digestPayload);
  assert.equal(new Set(distinct).size, distinct.length);
  for (const opaque of [new Date(0), Buffer.from('x'), new Map(), () => 1]) {
    assert.equal(digestPayload({ a: opaque }), undefined);
    assert.equal(digestPayload({ a: [opaque] }), undefined);
  }
});

// --- Through the write gate -------------------------------------------------

test('SEC-02: the first apply is refused and names the command; the code then approves it once', async () => {
  const h = gateHarness();
  const planId = await h.plan('777');
  assert.equal(existsSync(dir), false, 'a preview alone writes nothing');

  await assert.rejects(h.apply('777', planId), (err: unknown) => {
    assert.ok(denied(/one-time confirmation code/)(err));
    assert.ok((err as Error).message.includes(`facebook-mcp confirm ${planId}`));
    return true;
  });
  assert.deepEqual(h.performed, []);

  const code = await operatorCode(planId);
  const outcome = await h.apply('777', planId, code.toLowerCase());
  assert.ok(outcome.kind === 'result' && outcome.result.applied);
  assert.deepEqual(h.performed, ['777']);
  assert.deepEqual(readdirSync(dir), [], 'the used confirmation is deleted');

  await assert.rejects(
    h.apply('777', planId, code),
    (err: unknown) => err instanceof WriteGateError && err.code === 'plan_not_found',
  );
  assert.ok(!JSON.stringify(h.journal.entries).includes(code));
});

test('SEC-02: a code cannot be replayed for another plan, even an identical one', async () => {
  const h = gateHarness();
  const first = await h.plan('777');
  const second = await h.plan('777');
  await assert.rejects(h.apply('777', first));
  await assert.rejects(h.apply('777', second));
  const code = await operatorCode(first);
  await assert.rejects(h.apply('777', second, code), denied(/did not match/));
  assert.deepEqual(h.performed, []);
});

test('SEC-02: a changed payload is refused although the code is right for the plan', async () => {
  const h = gateHarness();
  const planId = await h.plan('777');
  await assert.rejects(h.apply('777', planId));
  const code = await operatorCode(planId);
  await assert.rejects(
    h.apply('888', planId, code),
    (err: unknown) => err instanceof WriteGateError && err.code === 'plan_mismatch',
  );
  assert.deepEqual(h.performed, []);
});

test('SEC-02: the code dies with its plan', async () => {
  const h = gateHarness();
  const planId = await h.plan('777');
  await assert.rejects(h.apply('777', planId));
  const code = await operatorCode(planId);
  h.clock.advance(PLAN_TTL_MS);
  await assert.rejects(
    h.apply('777', planId, code),
    (err: unknown) => err instanceof WriteGateError && err.code === 'plan_expired',
  );
  assert.deepEqual(h.performed, []);
});

test('SEC-02: the operator token itself is not a code', async () => {
  const h = gateHarness();
  const planId = await h.plan('777');
  await assert.rejects(h.apply('777', planId, SECRET), denied(/one-time/));
  await assert.rejects(h.apply('777', planId, SECRET), denied(/did not match/));
  assert.deepEqual(h.performed, []);
});

test('SEC-02: a payload that cannot be digested is never confirmed by code', async () => {
  const h = gateHarness();
  const when = new Date(0);
  const outcome = await h.apply('777', '', undefined, { params: { when } });
  assert.ok(outcome.kind === 'preview');
  await assert.rejects(
    h.apply('777', outcome.preview.planId, undefined, { params: { when } }),
    denied(/not bound to a plan/),
  );
});

// --- The confirmer on its own -----------------------------------------------

test('SEC-02: the confirmer itself binds the code to the payload and the expiry', async () => {
  const confirm = codeConfirmer();
  await confirm(binding());
  const code = await operatorCode('plan-1');

  const altered = await confirm(binding({ payloadDigest: 'e'.repeat(64) }), code);
  assert.equal(altered.confirmed, false);
  const late = await confirm(binding({ now: () => T0 + PLAN_TTL_MS }), code);
  assert.equal(late.confirmed, false);
  assert.match(late.note ?? '', /expired/);
  assert.deepEqual(readdirSync(dir), []);
});

test('SEC-02: an accepted code is not accepted twice, even if the plan comes back', async () => {
  const confirm = codeConfirmer();
  await confirm(binding());
  const code = await operatorCode('plan-1');
  const [a, b] = await Promise.all([confirm(binding(), code), confirm(binding(), code)]);
  assert.deepEqual([a.confirmed, b.confirmed], [true, false]);
  assert.equal(a.method, 'operator_token');
  const again = await confirm(binding(), code);
  assert.equal(again.confirmed, false);
  assert.match(again.note ?? '', /already used/);
});

test('SEC-02: five wrong codes exhaust a plan; the right one no longer helps', async () => {
  const confirm = codeConfirmer();
  await confirm(binding());
  const code = await operatorCode('plan-1');
  for (let i = 1; i <= MAX_CODE_FAILURES_PER_PLAN; i += 1) {
    const res = await confirm(binding(), WRONG);
    assert.equal(res.confirmed, false);
    assert.match(
      res.note ?? '',
      i < MAX_CODE_FAILURES_PER_PLAN ? /attempts left\)/ : /no attempts left/,
    );
  }
  const res = await confirm(binding(), code);
  assert.equal(res.confirmed, false);
  assert.match(res.note ?? '', /too many wrong/);
  assert.deepEqual(readdirSync(dir), []);
});

test('SEC-02: twenty wrong codes switch the route off for the process', async () => {
  const confirm = codeConfirmer();
  const plans = MAX_CODE_FAILURES_PER_PROCESS / MAX_CODE_FAILURES_PER_PLAN;
  await confirm(binding({ planId: 'good' }));
  const code = await operatorCode('good');
  for (let p = 0; p < plans; p += 1) {
    const planId = `bad-${String(p)}`;
    await confirm(binding({ planId }));
    for (let i = 0; i < MAX_CODE_FAILURES_PER_PLAN; i += 1) {
      await confirm(binding({ planId }), WRONG);
    }
  }
  const res = await confirm(binding({ planId: 'good' }), code);
  assert.equal(res.confirmed, false);
  assert.match(res.note ?? '', /until the server restarts/);
});

test('SEC-02: every call of a server shares one set of codes and attempts', async () => {
  const server = createConfirmer({
    settings: { confirmToken: SECRET, confirmTokenMode: 'code', confirmDir: dir },
  });
  // Each call brings its own prompt, here one that cannot be shown.
  const confirm = (supplied?: string) =>
    server
      .withElicit(() => Promise.reject(new Error('no prompt')))
      .confirm(
        { tool: RECORD.tool, tier: 'irreversible', summary: RECORD.summary, reason: 'r' },
        supplied,
        binding(),
      );
  await confirm();
  const code = await operatorCode('plan-1');
  assert.match(String((await confirm(WRONG)).note), /4 attempts left/);
  assert.match(String((await confirm(WRONG)).note), /3 attempts left/);
  assert.equal((await confirm(code)).confirmed, true);
  assert.equal((await confirm(code)).confirmed, false);
});

test('SEC-02: malformed codes, plans and settings fail closed', async () => {
  const confirm = codeConfirmer();
  await confirm(binding());
  for (const junk of [null, 0, {}, [], '']) {
    const res = await confirm(binding(), junk as unknown as string);
    assert.equal(res.confirmed, false);
    assert.match(res.note ?? '', /one-time/, 'no code supplied is not a wrong code');
  }
  const unbound: (PlanBinding | undefined)[] = [
    undefined,
    { ...binding(), payloadDigest: undefined },
    binding({ planId: '../../etc/passwd' }),
  ];
  for (const b of unbound) {
    const res = await confirm(b, WRONG);
    assert.equal(res.confirmed, false);
    assert.match(res.note ?? '', /not bound to a plan/);
  }

  const noSecret = codeConfirmer({ settings: { confirmTokenMode: 'code' } });
  assert.match((await noSecret(binding(), WRONG)).note ?? '', /FB_CONFIRM_TOKEN/);

  // An untyped caller's unknown mode must not mean "accept the static token".
  const unknownMode = codeConfirmer({
    settings: {
      confirmToken: SECRET,
      confirmTokenMode: 'Static ' as unknown as 'static',
      confirmDir: dir,
    },
  });
  assert.equal((await unknownMode(binding(), SECRET)).confirmed, false);
});

test('SEC-02: static mode still accepts the token, explicit or by default', async () => {
  for (const settings of [
    { confirmToken: SECRET },
    { confirmToken: SECRET, confirmTokenMode: 'static' as const },
  ]) {
    const confirm = codeConfirmer({ settings: { ...settings, confirmDir: dir } });
    assert.deepEqual(await confirm(binding(), SECRET), {
      confirmed: true,
      method: 'operator_token',
    });
    assert.equal((await confirm(binding(), WRONG)).confirmed, false);
  }
  assert.equal(existsSync(dir), false, 'static mode writes no confirmation file');
});

test('SEC-02: elicitation decides first; its failure falls through to the code', async () => {
  const seen: unknown[] = [];
  const yes = codeConfirmer({
    elicit: (request) => {
      seen.push(request);
      return Promise.resolve({ confirmed: true });
    },
  });
  assert.deepEqual(await yes(binding()), { confirmed: true, method: 'elicitation' });
  assert.ok(!JSON.stringify(seen).includes(RECORD.payloadDigest));
  assert.equal(existsSync(dir), false);

  const broken = codeConfirmer({ elicit: () => Promise.reject(new Error('no form')) });
  const res = await broken(binding());
  assert.equal(res.confirmed, false);
  assert.match(res.note ?? '', /^elicitation failed \(no form\); a one-time/);
});

test('SEC-03: with confirmRequire an accepting client still needs the code', async () => {
  const confirm = codeConfirmer({
    elicit: () => Promise.resolve({ confirmed: true }),
    settings: {
      confirmToken: SECRET,
      confirmTokenMode: 'code',
      confirmRequire: 'token',
      confirmDir: dir,
    },
  });
  const refused = await confirm(binding());
  assert.equal(refused.confirmed, false);
  assert.match(refused.note ?? '', /^FB_CONFIRM_REQUIRE=token is set.*a one-time/);
  assert.equal((await confirm(binding(), SECRET)).confirmed, false, 'not the token');
  const code = await operatorCode(binding().planId);
  assert.deepEqual(await confirm(binding(), code), {
    confirmed: true,
    method: 'operator_token',
  });
});

test('SEC-02: no refusal carries the code or the secret', async () => {
  const confirm = codeConfirmer();
  const notes = [(await confirm(binding())).note];
  const code = await operatorCode('plan-1');
  notes.push((await confirm(binding())).note, (await confirm(binding(), WRONG)).note);
  notes.push(
    (await confirm(binding(), code)).note,
    (await confirm(binding(), code)).note,
  );
  const text = JSON.stringify(notes);
  for (const secret of [code, code.replace('-', ''), SECRET]) {
    assert.ok(!text.includes(secret));
  }
});

test('the refusal names the launch form the operator can type', async () => {
  setConfirmLaunchCommand('npx -y pkg');
  try {
    const res = await codeConfirmer()(binding());
    assert.match(res.note ?? '', /`npx -y pkg confirm plan-1`/);
  } finally {
    setConfirmLaunchCommand('facebook-mcp');
  }
});

// --- The file ---------------------------------------------------------------

test('SEC-02: the file is owner-only and holds no credential and no code', async (t) => {
  const leaked = `EAA${'b'.repeat(40)}`;
  const confirm = codeConfirmer();
  await confirm(binding({ summary: `Delete ${leaked} ${SECRET}` }));
  const file = join(dir, 'plan-1.json');
  const text = readFileSync(file, 'utf8');
  const code = await operatorCode('plan-1');
  for (const secret of [SECRET, leaked, code, code.replace('-', '')]) {
    assert.ok(!text.includes(secret));
  }
  if (!POSIX) {
    t.diagnostic('POSIX modes are not checked on Windows');
    return;
  }
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test('SEC-02: an edited file is not authentic, and never changes what the server accepts', async () => {
  const confirm = codeConfirmer();
  await confirm(binding());
  const code = await operatorCode('plan-1');
  const file = join(dir, 'plan-1.json');
  const saved = JSON.parse(readFileSync(file, 'utf8')) as {
    record: Record<string, unknown>;
    tag: string;
  };
  const forged = { ...saved, record: { ...saved.record, summary: 'Like a post' } };
  writeFileSync(file, JSON.stringify(forged), { mode: 0o600 });
  assert.equal(await readPending(dir, SECRET, 'plan-1'), 'not-authentic');
  assert.equal((await confirm(binding(), code)).confirmed, true);
});

test('readPending refuses missing, foreign-keyed, renamed, malformed and unsafe files', async (t) => {
  assert.equal(await readPending(dir, SECRET, 'plan-1'), 'missing');
  await writePending(dir, SECRET, RECORD);
  assert.deepEqual(await readPending(dir, SECRET, 'plan-1'), RECORD);
  assert.equal(await readPending(dir, `${SECRET}x`, 'plan-1'), 'not-authentic');

  const text = readFileSync(join(dir, 'plan-1.json'), 'utf8');
  const put = (name: string, body: string): void => {
    writeFileSync(join(dir, `${name}.json`), body, { mode: 0o600 });
  };
  put('renamed', text);
  assert.equal(await readPending(dir, SECRET, 'renamed'), 'not-authentic');
  for (const bad of ['', '{', 'null', '{}', '{"tag":"x"}', '{"tag":"x","record":{}}']) {
    put('bad', bad);
    assert.equal(await readPending(dir, SECRET, 'bad'), 'not-authentic', bad);
  }
  // Another version's file is told apart, and never shown or swept while live.
  const old = { ...RECORD, evidence: undefined };
  put('plan-old', JSON.stringify({ record: { ...old, planId: 'plan-old' }, tag: 'x' }));
  assert.equal(await readPending(dir, SECRET, 'plan-old'), 'other-version');
  await sweepPending(dir, T0);
  assert.ok(existsSync(join(dir, 'plan-old.json')));
  for (const evidence of [
    undefined,
    'x',
    [null],
    [{ label: 'a' }],
    [{ label: 'a', value: 'b', trusted: false }],
  ]) {
    put(
      'bad',
      JSON.stringify({
        version: 2,
        record: { ...RECORD, planId: 'bad', evidence },
        tag: 'x',
      }),
    );
    assert.equal(await readPending(dir, SECRET, 'bad'), 'not-authentic');
  }
  put('huge', ' '.repeat(65 * 1024));
  assert.equal(await readPending(dir, SECRET, 'huge'), 'unsafe-file');
  assert.equal(await readPending(dir, SECRET, '../plan-1'), 'unsafe-file');

  if (!POSIX) {
    t.diagnostic('POSIX modes and links are not checked on Windows');
    return;
  }
  symlinkSync(join(dir, 'plan-1.json'), join(dir, 'link.json'));
  assert.equal(await readPending(dir, SECRET, 'link'), 'unsafe-file');
  chmodSync(join(dir, 'plan-1.json'), 0o644);
  assert.equal(await readPending(dir, SECRET, 'plan-1'), 'unsafe-file');
});

test('a confirmation that cannot be saved is refused without a local path', async () => {
  writeFileSync(dir, 'a file where the directory should be');
  const blocked = await codeConfirmer()(binding());
  assert.equal(blocked.confirmed, false);
  assert.match(blocked.note ?? '', /could not be saved .*\(E[A-Z]+\)/);
  assert.ok(!(blocked.note ?? '').includes(dir));

  rmSync(dir);
  const huge = await codeConfirmer()(binding({ summary: 'x'.repeat(70_000) }));
  assert.match(huge.note ?? '', /EFBIG/);
});

test('expired and unreadable leftovers are swept; live and foreign files stay', async () => {
  await writePending(dir, SECRET, { ...RECORD, planId: 'old', expiresAt: T0 });
  await writePending(dir, SECRET, { ...RECORD, planId: 'live' });
  writeFileSync(join(dir, 'junk.json'), '{');
  writeFileSync(join(dir, 'notes.txt'), 'keep');
  mkdirSync(join(dir, 'folder.json'));
  await sweepPending(dir, T0);
  assert.deepEqual(readdirSync(dir).sort(), ['folder.json', 'live.json', 'notes.txt']);
  await removePending(dir, '../escape');
});

test('expired plans leave the confirmer memory when another plan is issued', async () => {
  const confirm = codeConfirmer();
  await confirm(binding());
  await confirm(
    binding({
      planId: 'plan-2',
      expiresAt: T0 + 2 * PLAN_TTL_MS,
      now: () => T0 + PLAN_TTL_MS,
    }),
  );
  assert.deepEqual(readdirSync(dir), ['plan-2.json']);
});

test('isSafePlanId accepts the minted ids and no path', () => {
  assert.equal(isSafePlanId('0b0f6a0e-8f0a-4a52-9c1c-6a2f7d1f7a11'), true);
  for (const bad of [
    '',
    '.',
    '..',
    'a/b',
    'a\\b',
    'a b',
    'a\n',
    '`id`',
    'x'.repeat(65),
  ]) {
    assert.equal(isSafePlanId(bad), false, JSON.stringify(bad));
  }
});

// --- Evidence (SEC-03) ------------------------------------------------------

test('SEC-03: the operator sees the planned evidence, and an edited file is refused', async () => {
  const h = gateHarness();
  const confirmToken = 'operator-token-PLACEHOLDER';
  const evidence = [{ label: 'Post text', value: `Hello ${confirmToken}\u200b` }];
  const preview = await h.gate.execute(h.action('1', { evidence }));
  assert.ok(preview.kind === 'preview');
  const { planId } = preview.preview;

  // The apply call cannot swap what the plan stored.
  const swapped = { evidence: [{ label: 'Post text', value: 'harmless' }] };
  await assert.rejects(h.apply('1', planId, undefined, swapped), WriteGateError);
  const record = await readPending(dir, SECRET, planId);
  assert.ok(typeof record !== 'string');
  assert.deepEqual(record.evidence, [
    { label: 'Post text', value: 'Hello [REDACTED]<U+200B>' },
  ]);
  const file = join(dir, `${planId}.json`);
  const saved = readFileSync(file, 'utf8');
  assert.ok(!saved.includes(confirmToken), 'no secret reaches the file');
  const code = await operatorCode(planId);

  writeFileSync(file, saved.replace('Hello', 'Howdy'), { mode: 0o600 });
  assert.equal(await readPending(dir, SECRET, planId), 'not-authentic');

  const done = await h.apply('1', planId, code, swapped);
  assert.ok(done.kind === 'result' && done.result.applied);
});
