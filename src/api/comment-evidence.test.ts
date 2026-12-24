import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeFbRequest, fbErr, fbOk } from '../core/fakes/index.js';
import { MAX_EVIDENCE_READS, readTargetExcerpts } from './comment-evidence.js';

const token = 'PAGE-TOKEN-PLACEHOLDER';

test('reads each id once with the caller scope, up to the cap', async () => {
  const fb = createFakeFbRequest();
  fb.on(() => true, fbOk({ message: 'hi', from: { name: 'Ann' }, created_time: 't' }));
  const signal = new AbortController().signal;
  const ids = ['c0', 'c0', ...Array.from({ length: 20 }, (_v, i) => `d${String(i)}`)];
  const got = await readTargetExcerpts(fb.fn, { token, ids, signal, timeoutMs: 5 });
  assert.deepEqual(got.get('c0'), { message: 'hi', authorName: 'Ann', createdTime: 't' });
  assert.equal(got.size, MAX_EVIDENCE_READS);
  assert.equal(fb.calls.length, MAX_EVIDENCE_READS);
  assert.equal(fb.calls[0]?.signal, signal);
  assert.equal(fb.calls[0]?.timeoutMs, 5);
});

test('a missing or mistyped field is left out, not guessed', async () => {
  const fb = createFakeFbRequest();
  fb.on((r) => 'path' in r && r.path === '/c1', fbOk({ message: 7, from: 'x' }));
  fb.on(() => true, fbOk(undefined));
  const got = await readTargetExcerpts(fb.fn, { token, ids: ['c1', 'c2'] });
  assert.deepEqual(
    [...got],
    [
      ['c1', {}],
      ['c2', {}],
    ],
  );
});

test('the first failure stops the reads and keeps what was read', async () => {
  const fb = createFakeFbRequest();
  fb.on((r) => 'path' in r && r.path === '/c1', fbOk({ message: 'hi' }));
  fb.on(() => true, fbErr(new Error('refused')));
  const got = await readTargetExcerpts(fb.fn, { token, ids: ['c1', 'c2', 'c3'] });
  assert.deepEqual([...got.keys()], ['c1']);
  assert.equal(fb.calls.length, 2);
});

test('a cancellation by the caller is thrown, not swallowed', async () => {
  const fb = createFakeFbRequest();
  fb.on(() => true, fbErr(new Error('aborted')));
  const signal = AbortSignal.abort();
  await assert.rejects(
    readTargetExcerpts(fb.fn, { token, ids: ['c1'], signal }),
    /aborted/,
  );
});
