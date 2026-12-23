// Confirmation evidence (SEC-03, task C03): what is stored and shown.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFakeClock,
  createFakeRedactor,
  createMemoryJournal,
} from '../core/fakes/index.js';
import type { WriteEvidence } from '../core/types.js';
import {
  MAX_EVIDENCE_ITEMS,
  MAX_EVIDENCE_LABEL_CHARS,
  MAX_EVIDENCE_VALUE_CHARS,
  evidenceLines,
  plainLine,
  resolveEvidence,
} from './evidence.js';
import { carriesTaint } from './taint.js';
import {
  bindDeclaredTier,
  createWriteGate,
  type WriteAction,
  type WriteGate,
} from './write-mode.js';

const one = (value: unknown): string =>
  resolveEvidence([{ label: 'Text', value: value as string }], undefined)?.[0]?.value ??
  '';

test('hidden and control characters are spelled out, ordinary text is kept', () => {
  assert.equal(
    plainLine('a\u200bb\u200dc\u3164d\u001b[2J'),
    'a<U+200B>b<U+200D>c<U+3164>d<U+001B>[2J',
  );
  assert.equal(plainLine(' a\r\n\t b\u2028c '), 'a b c');
  assert.equal(plainLine('\ud83d'), '<U+D83D>');
  assert.equal(plainLine('Здравей, ❤️ 日本 é'), 'Здравей, ❤️ 日本 é');
});

test('a value is bounded with its escapes, and never cut inside one', () => {
  assert.equal(
    one('x'.repeat(MAX_EVIDENCE_VALUE_CHARS)),
    'x'.repeat(MAX_EVIDENCE_VALUE_CHARS),
  );
  for (const pad of [0, 1, 2, 3, 4, 5, 6, 7]) {
    for (const unit of ['\u200b', '😀']) {
      const value = one('x'.repeat(pad) + unit.repeat(300));
      assert.ok(value.length <= MAX_EVIDENCE_VALUE_CHARS);
      assert.match(value, /^x*(?:(?:<U\+200B>)*|(?:😀)*)…$/u);
    }
  }
  const [item] =
    resolveEvidence([{ label: 'l'.repeat(90), value: 'v' }], undefined) ?? [];
  assert.equal(item?.label.length, MAX_EVIDENCE_LABEL_CHARS);
});

test('a token is masked before the cut, and values that are not strings survive', () => {
  // Made up; it straddles the limit, so a cut first would leave a live prefix.
  const token = `EAA${'z'.repeat(60)}`;
  assert.ok(
    !one(`${'x'.repeat(MAX_EVIDENCE_VALUE_CHARS - 15)} ${token}`).includes('EAAz'),
  );
  assert.equal(one(undefined), '(empty)');
  assert.equal(one('  \n '), '(empty)');
  assert.equal(one(42), '42');
});

test('items past the limit are counted, not dropped silently', () => {
  const many = Array.from({ length: MAX_EVIDENCE_ITEMS + 3 }, (_, i): WriteEvidence => ({
    label: `Post ${String(i)}`,
    value: 'v',
  }));
  const shown = resolveEvidence(many, undefined) ?? [];
  assert.equal(shown.length, MAX_EVIDENCE_ITEMS + 1);
  assert.deepEqual(shown.at(-1), { label: 'Not shown', value: '3 more', trusted: true });
});

test('no evidence adds no lines', () => {
  assert.deepEqual(evidenceLines(undefined), []);
  assert.deepEqual(evidenceLines([]), []);
  assert.equal(resolveEvidence([], undefined), undefined);
});

test('the gate reads evidence from the captured state, and taints it in the preview', async () => {
  const clock = createFakeClock(1_760_000_000_000);
  const requests: unknown[] = [];
  const gate = createWriteGate({
    clock,
    journal: createMemoryJournal(clock),
    defaultWriteMode: 'plan',
    confirmer: {
      confirm: (request) => {
        requests.push(request.evidence);
        return Promise.resolve({ confirmed: true, method: 'elicitation' });
      },
    },
  });
  const action = (over: Partial<WriteAction> = {}): WriteAction => ({
    tool: 'facebook_delete_post',
    tier: 'irreversible',
    params: { id: '1' },
    summary: 'Delete post 1.',
    readState: () => Promise.resolve({ message: 'pinned news' }),
    evidence: (state) => [
      { label: 'Post text', value: (state as { message: string }).message },
    ],
    perform: () => Promise.resolve(),
    ...over,
  });
  const planned = await gate.execute(action());
  assert.ok(planned.kind === 'preview');
  assert.ok(carriesTaint(planned.preview.evidence), 'the preview sets the taint latch');
  await gate.execute(action({ apply: true, planId: planned.preview.planId }));
  assert.deepEqual(requests, [[{ label: 'Post text', value: 'pinned news' }]]);

  const trusted: readonly WriteEvidence[] = [
    { label: 'New budget', value: '5.00 EUR', trusted: true },
  ];
  const budget = await gate.execute(action({ evidence: trusted }));
  assert.ok(budget.kind === 'preview');
  assert.deepEqual(budget.preview.evidence, trusted);
  assert.equal(carriesTaint(budget.preview), false);

  await assert.rejects(
    gate.execute(
      action({
        evidence: () => {
          throw new Error('unreadable');
        },
      }),
    ),
    /unreadable/,
  );
});

test('a bound gate masks registered secrets, whether evidence is a list or a function', async () => {
  const seen: unknown[] = [];
  const inner: WriteGate = {
    execute: (action) => {
      const { evidence } = action;
      seen.push(resolveEvidence(evidence, { text: 'state plain-secret' }));
      return Promise.resolve({ kind: 'result', result: { applied: false } });
    },
  };
  const action = (evidence: WriteAction['evidence']): WriteAction => ({
    tool: 'facebook_delete_post',
    tier: 'irreversible',
    params: {},
    summary: 's',
    ...(evidence !== undefined ? { evidence } : {}),
    perform: () => Promise.resolve(),
  });
  const redactor = createFakeRedactor({ secrets: ['plain-secret'] });
  const bound = bindDeclaredTier(inner, 'irreversible', redactor);
  await bound.execute(action([{ label: 'Text', value: 'list plain-secret' }]));
  await bound.execute(
    action((state) => [{ label: 'Text', value: (state as { text: string }).text }]),
  );
  assert.equal(seen.length, 2);
  assert.match(JSON.stringify(seen[0]), /list \[/);
  assert.match(JSON.stringify(seen[1]), /state \[/);
  assert.ok(!JSON.stringify(seen).includes('plain-secret'));

  // Without a redactor the action passes through as it came.
  await bindDeclaredTier(inner, 'irreversible').execute(
    action([{ label: 'Text', value: 'as is' }]),
  );
  assert.deepEqual(seen[2], [{ label: 'Text', value: 'as is' }]);
});
