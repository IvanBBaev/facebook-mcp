// Tests for the shared media-source guards (C07, `api` layer), moved verbatim out
// of `media-photos.test.ts`. The upload-level tests of the same guards (local
// media disabled, a file or directory swapped mid-upload) stay there, beside the
// upload flows they drive.
//
// The filesystem is REAL: the `FB_MEDIA_DIR` containment rules (C11 / CC-MEDIA-5)
// are only meaningful against real inodes, so each local test builds a temp tree —
// including a genuine symlink pointing out of the allowlisted directory — and
// removes it afterwards.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ALLOWED_REMOTE_SCHEME,
  FALLBACK_CONTENT_TYPE,
  MediaSourceError,
  detectPhotoContentType,
  digestLocalMedia,
  multipartFilename,
  preparePhotoSources,
  readLocalPhoto,
  resolveLocalMediaPath,
  resolveRemoteMediaUrl,
  sha256Hex,
  type MediaSourceErrorReason,
  type PhotoSource,
} from './media-source.js';

// ---------------------------------------------------------------------------
// Test scaffolding
// ---------------------------------------------------------------------------

const REMOTE = 'https://cdn.example.com/a.jpg';

const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function bytes(...values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

/** A minimal byte blob that sniffs as `image/png`. */
function pngBytes(tail = 'payload'): Uint8Array {
  return Uint8Array.from([...PNG_HEADER, ...Buffer.from(tail, 'utf8')]);
}

function url(target: string): PhotoSource {
  return { kind: 'url', url: target };
}

function local(path: string): PhotoSource {
  return { kind: 'local', path };
}

// --- rejection helpers ------------------------------------------------------

async function rejectsMediaSourceError(
  promise: Promise<unknown>,
  reason: MediaSourceErrorReason,
): Promise<MediaSourceError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(
      err instanceof MediaSourceError,
      `expected MediaSourceError, got ${String(err)}`,
    );
    assert.equal(err.reason, reason, `wrong reason (message: ${err.message})`);
    return err;
  }
  return assert.fail(`expected a MediaSourceError with reason "${reason}"`);
}

function throwsMediaSourceError(
  fn: () => unknown,
  reason: MediaSourceErrorReason,
): MediaSourceError {
  try {
    fn();
  } catch (err) {
    assert.ok(
      err instanceof MediaSourceError,
      `expected MediaSourceError, got ${String(err)}`,
    );
    assert.equal(err.reason, reason, `wrong reason (message: ${err.message})`);
    return err;
  }
  return assert.fail(`expected a MediaSourceError with reason "${reason}"`);
}

// --- temp media tree --------------------------------------------------------

interface MediaFixture {
  /** Realpath of the temp root; `mediaDir` and `outside` are siblings under it. */
  readonly root: string;
  /** The allowlisted directory (`FB_MEDIA_DIR`). */
  readonly mediaDir: string;
  /** A sibling directory that is deliberately NOT allowlisted. */
  readonly outside: string;
}

/**
 * Build `<tmp>/{media,outside}` and register its removal on the test context.
 * The root is realpath'ed up front because macOS hands out `/var/...` temp paths
 * that are themselves symlinks into `/private/var` — comparing against the
 * unresolved path would make every containment assertion vacuous.
 */
async function mediaFixture(t: TestContext): Promise<MediaFixture> {
  const raw = await mkdtemp(join(tmpdir(), 'fbmcp-media-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const root = await realpath(raw);
  const mediaDir = join(root, 'media');
  const outside = join(root, 'outside');
  await mkdir(mediaDir);
  await mkdir(outside);
  return { root, mediaDir, outside };
}

// ---------------------------------------------------------------------------
// detectPhotoContentType — a transport HINT, never format validation (C10)
// ---------------------------------------------------------------------------

test('detectPhotoContentType: magic numbers outrank a lying extension', () => {
  assert.equal(detectPhotoContentType(pngBytes(), 'actually-a.jpg'), 'image/png');
  assert.equal(
    detectPhotoContentType(bytes(0xff, 0xd8, 0xff, 0xe0), 'x.png'),
    'image/jpeg',
  );
  assert.equal(
    detectPhotoContentType(bytes(0x47, 0x49, 0x46, 0x38), 'x.png'),
    'image/gif',
  );
  assert.equal(detectPhotoContentType(bytes(0x42, 0x4d, 0x01), 'x.png'), 'image/bmp');
  assert.equal(
    detectPhotoContentType(bytes(0x49, 0x49, 0x2a, 0x00), 'x.png'),
    'image/tiff',
  );
  assert.equal(
    detectPhotoContentType(bytes(0x4d, 0x4d, 0x00, 0x2a), 'x.png'),
    'image/tiff',
  );
  assert.equal(
    // ISO-BMFF `ftyp` plus a HEIF major brand (`heic`) — `ftyp` alone is also MP4.
    detectPhotoContentType(
      bytes(0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63),
      'x.png',
    ),
    'image/heic',
  );
});

test('detectPhotoContentType: RIFF alone is not WebP — the brand at offset 8 decides', () => {
  const riff = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0];
  const webp = bytes(...riff, 0x57, 0x45, 0x42, 0x50);
  const avi = bytes(...riff, 0x41, 0x56, 0x49, 0x20);
  assert.equal(detectPhotoContentType(webp, 'x.bin'), 'image/webp');
  // The second signature did not match, so the extension decides instead.
  assert.equal(detectPhotoContentType(avi, 'x.bin'), FALLBACK_CONTENT_TYPE);
  assert.equal(detectPhotoContentType(avi, 'x.jpeg'), 'image/jpeg');
});

test('detectPhotoContentType: falls back to the extension, then to octet-stream', () => {
  assert.equal(detectPhotoContentType(bytes(1, 2, 3), 'photo.HEIF'), 'image/heic');
  assert.equal(
    detectPhotoContentType(bytes(1, 2, 3), 'photo.unknown'),
    FALLBACK_CONTENT_TYPE,
  );
  assert.equal(detectPhotoContentType(bytes(), 'noext'), FALLBACK_CONTENT_TYPE);
  // Shorter than the signature it would otherwise match: the length guard holds.
  assert.equal(detectPhotoContentType(bytes(0xff), 'tiny.png'), 'image/png');
});

// ---------------------------------------------------------------------------
// Remote sources — https-only allowlist (CC-MEDIA-4)
// ---------------------------------------------------------------------------

test('resolveRemoteMediaUrl: accepts and normalizes an https URL', () => {
  assert.equal(ALLOWED_REMOTE_SCHEME, 'https:');
  assert.equal(resolveRemoteMediaUrl(REMOTE), REMOTE);
  assert.equal(
    resolveRemoteMediaUrl('https://cdn.example.com:443/a b.jpg?v=1'),
    'https://cdn.example.com/a%20b.jpg?v=1',
  );
});

// Regression coverage (anti-over-refusal): the CC-MEDIA-4 allowlist is a SCHEME
// check and nothing more. Uppercase scheme spelling, an explicit non-default
// port, a query string, an IP-literal host and a fragment are all legitimate
// ways to address a public image and must never be swept up by the refusal.
test('resolveRemoteMediaUrl: unusual but legitimate https URLs are accepted, not over-refused', () => {
  assert.equal(
    resolveRemoteMediaUrl('HTTPS://CDN.Example.com/Photo.JPG'),
    'https://cdn.example.com/Photo.JPG',
    'the scheme and host are case-normalized; the path is left alone',
  );
  assert.equal(
    resolveRemoteMediaUrl('https://cdn.example.com:8443/a.jpg?sig=abc&exp=1'),
    'https://cdn.example.com:8443/a.jpg?sig=abc&exp=1',
    'a non-default port and a signed-URL query string survive intact',
  );
  assert.equal(
    resolveRemoteMediaUrl('https://203.0.113.7/a.jpg'),
    'https://203.0.113.7/a.jpg',
    "an IP-literal host is Meta's problem to reach, not ours to police",
  );
  assert.equal(
    resolveRemoteMediaUrl('https://[2001:db8::1]/a.jpg'),
    'https://[2001:db8::1]/a.jpg',
    'an IPv6 literal is not mistaken for embedded credentials',
  );
});

test('CC-MEDIA-4: every non-https scheme is refused — no SSRF proxy, no local reads', () => {
  const refused = [
    'http://cdn.example.com/a.jpg',
    'file:///etc/passwd',
    'data:image/png;base64,iVBORw0KGgo=',
    'ftp://cdn.example.com/a.jpg',
    'javascript:alert(1)',
    'blob:https://cdn.example.com/1234',
    'HTTP://cdn.example.com/a.jpg',
  ];
  for (const candidate of refused) {
    const err = throwsMediaSourceError(
      () => resolveRemoteMediaUrl(candidate),
      'unsupported_url_scheme',
    );
    assert.match(
      err.message,
      /https:\/\//,
      `${candidate}: the message names the allowed scheme`,
    );
    assert.equal(err.source, candidate);
  }
});

test('CC-MEDIA-4: a URL embedding credentials is refused (Meta would receive them)', () => {
  const err = throwsMediaSourceError(
    () => resolveRemoteMediaUrl('https://user:hunter2@cdn.example.com/a.jpg'),
    'url_has_credentials',
  );
  // The refusal must not echo the secret back into the message (C3).
  assert.doesNotMatch(err.message, /hunter2/);
  throwsMediaSourceError(
    () => resolveRemoteMediaUrl('https://user@cdn.example.com/a.jpg'),
    'url_has_credentials',
  );
});

test('resolveRemoteMediaUrl: a relative or garbage string is a malformed_url', () => {
  throwsMediaSourceError(() => resolveRemoteMediaUrl('/local/a.jpg'), 'malformed_url');
  throwsMediaSourceError(
    () => resolveRemoteMediaUrl('cdn.example.com/a.jpg'),
    'malformed_url',
  );
  throwsMediaSourceError(() => resolveRemoteMediaUrl(''), 'malformed_url');
});

// ---------------------------------------------------------------------------
// Local sources — FB_MEDIA_DIR gating (C11) and containment (CC-MEDIA-5)
// ---------------------------------------------------------------------------

test('C11: FB_MEDIA_DIR pointing at a missing directory is media_dir_unreadable', async (t) => {
  const fx = await mediaFixture(t);
  await rejectsMediaSourceError(
    resolveLocalMediaPath('a.png', { mediaDir: join(fx.root, 'nope') }),
    'media_dir_unreadable',
  );
});

test('C11: a relative path resolves inside FB_MEDIA_DIR, never the process cwd', async (t) => {
  const fx = await mediaFixture(t);
  await mkdir(join(fx.mediaDir, 'nested'));
  await writeFile(join(fx.mediaDir, 'nested', 'pic.png'), pngBytes());

  const resolved = await resolveLocalMediaPath('nested/pic.png', {
    mediaDir: fx.mediaDir,
  });
  assert.equal(resolved.path, join(fx.mediaDir, 'nested', 'pic.png'));
  assert.equal(resolved.filename, 'pic.png');
  assert.equal(resolved.bytes, pngBytes().byteLength);

  // `package.json` exists in the repo cwd but not in FB_MEDIA_DIR: were the cwd
  // consulted, this would resolve instead of failing.
  await rejectsMediaSourceError(
    resolveLocalMediaPath('package.json', { mediaDir: fx.mediaDir }),
    'file_not_found',
  );
});

test('CC-MEDIA-5: `..` traversal out of FB_MEDIA_DIR is refused', async (t) => {
  const fx = await mediaFixture(t);
  await writeFile(join(fx.outside, 'secret.png'), pngBytes());

  const err = await rejectsMediaSourceError(
    resolveLocalMediaPath('../outside/secret.png', { mediaDir: fx.mediaDir }),
    'outside_media_dir',
  );
  assert.match(err.message, /FB_MEDIA_DIR/);
  await rejectsMediaSourceError(
    resolveLocalMediaPath(join(fx.outside, 'secret.png'), { mediaDir: fx.mediaDir }),
    'outside_media_dir',
  );
});

test('CC-MEDIA-5: a sibling directory sharing the name prefix is NOT inside it', async (t) => {
  // The separator-boundary case: "<root>/media-evil" starts with "<root>/media"
  // as a plain string, so a naive prefix test would let it through.
  const fx = await mediaFixture(t);
  const evil = `${fx.mediaDir}-evil`;
  await mkdir(evil);
  await writeFile(join(evil, 'pic.png'), pngBytes());

  await rejectsMediaSourceError(
    resolveLocalMediaPath(join(evil, 'pic.png'), { mediaDir: fx.mediaDir }),
    'outside_media_dir',
  );
  await rejectsMediaSourceError(
    resolveLocalMediaPath('../media-evil/pic.png', { mediaDir: fx.mediaDir }),
    'outside_media_dir',
  );
});

test('CC-MEDIA-5: a real symlink escaping FB_MEDIA_DIR is refused; one staying inside is not', async (t) => {
  const fx = await mediaFixture(t);
  await writeFile(join(fx.outside, 'secret.png'), pngBytes('secret'));
  await writeFile(join(fx.mediaDir, 'real.png'), pngBytes('real'));
  // A genuine symlink inside the allowlisted directory, pointing out of it...
  await symlink(join(fx.outside, 'secret.png'), join(fx.mediaDir, 'escape.png'));
  // ...and a control symlink whose target stays inside it.
  await symlink(join(fx.mediaDir, 'real.png'), join(fx.mediaDir, 'inside.png'));

  const err = await rejectsMediaSourceError(
    resolveLocalMediaPath('escape.png', { mediaDir: fx.mediaDir }),
    'outside_media_dir',
  );
  assert.match(err.message, /symlink/);

  // The control proves the rejection is about CONTAINMENT, not about symlinks:
  // a link resolving inside the directory is accepted, under its real name.
  const ok = await resolveLocalMediaPath('inside.png', { mediaDir: fx.mediaDir });
  assert.equal(ok.path, join(fx.mediaDir, 'real.png'));
  assert.equal(
    ok.filename,
    'real.png',
    'the realpath basename is used, not the link name',
  );
});

test('CC-MEDIA-5: a symlinked DIRECTORY cannot be used to escape either', async (t) => {
  const fx = await mediaFixture(t);
  await writeFile(join(fx.outside, 'secret.png'), pngBytes());
  await symlink(fx.outside, join(fx.mediaDir, 'link-dir'));

  await rejectsMediaSourceError(
    resolveLocalMediaPath('link-dir/secret.png', { mediaDir: fx.mediaDir }),
    'outside_media_dir',
  );
});

test('CC-MEDIA-5: a missing path OUTSIDE the directory reports the boundary, not existence', async (t) => {
  const fx = await mediaFixture(t);
  // Nothing here exists — the answer must still be "out of bounds", so the tool
  // never becomes an existence oracle for the rest of the filesystem.
  await rejectsMediaSourceError(
    resolveLocalMediaPath('../outside/nope.png', { mediaDir: fx.mediaDir }),
    'outside_media_dir',
  );
  // Inside the directory, a missing file is honestly reported as missing.
  await rejectsMediaSourceError(
    resolveLocalMediaPath('nope.png', { mediaDir: fx.mediaDir }),
    'file_not_found',
  );
});

test('CC-MEDIA-5: zero-byte, non-regular and oversized files fail fast locally', async (t) => {
  const fx = await mediaFixture(t);
  await writeFile(join(fx.mediaDir, 'empty.png'), new Uint8Array(0));
  await mkdir(join(fx.mediaDir, 'a-directory'));
  await writeFile(join(fx.mediaDir, 'big.png'), pngBytes('0123456789'));

  await rejectsMediaSourceError(
    resolveLocalMediaPath('empty.png', { mediaDir: fx.mediaDir }),
    'empty_file',
  );
  await rejectsMediaSourceError(
    resolveLocalMediaPath('a-directory', { mediaDir: fx.mediaDir }),
    'not_a_regular_file',
  );
  // FB_MEDIA_DIR itself is inside FB_MEDIA_DIR, but it is not a file.
  await rejectsMediaSourceError(
    resolveLocalMediaPath('.', { mediaDir: fx.mediaDir }),
    'not_a_regular_file',
  );
  const err = await rejectsMediaSourceError(
    resolveLocalMediaPath('big.png', { mediaDir: fx.mediaDir, maxBytes: 8 }),
    'file_too_large',
  );
  assert.match(err.message, /8-byte/);
});

test('CC-MEDIA-5: an unreadable file is refused', async (t) => {
  if (process.platform === 'win32') {
    t.skip('chmod 0o000 does not restrict reads on win32 — protection is the NTFS ACL');
    return;
  }
  if (process.getuid?.() === 0) {
    t.skip('running as root — permission bits do not restrict reads');
    return;
  }
  const fx = await mediaFixture(t);
  const target = join(fx.mediaDir, 'locked.png');
  await writeFile(target, pngBytes());
  // Left unreadable on purpose: the fixture's `rm` unlinks it from a writable
  // parent regardless of the file's own mode, so no chmod-back hook is needed.
  await chmod(target, 0o000);

  await rejectsMediaSourceError(
    resolveLocalMediaPath('locked.png', { mediaDir: fx.mediaDir }),
    'file_unreadable',
  );
});

// A quote (Content-Disposition injection), a control character, and U+FFFD --
// what a non-UTF-8 filename decodes to. Each must collapse to a single `_`.
// Built from code points so this source file stays plain ASCII.
const BEL = String.fromCharCode(0x07);
const REPLACEMENT_CHAR = String.fromCharCode(0xfffd);
const HOSTILE_FILENAME = `we"ird${BEL}na${REPLACEMENT_CHAR}me.png`;

/** Every character the multipart name must never carry. */
function assertSanitized(filename: string): void {
  assert.equal(filename, 'we_ird_na_me.png');
  for (const unsafe of ['"', '\\', BEL, REPLACEMENT_CHAR]) {
    assert.equal(filename.includes(unsafe), false, `"${unsafe}" survived sanitization`);
  }
}

test('CC-MEDIA-5: the multipart name sanitizer collapses every unsafe code point', () => {
  assertSanitized(multipartFilename(HOSTILE_FILENAME));
});

test('CC-MEDIA-5: a hostile filename is sanitized before it becomes a multipart name', async (t) => {
  if (process.platform === 'win32') {
    // NTFS refuses `"` and control characters outright, so the hostile name cannot
    // exist on disk here. The sanitizer itself is covered by the unit test above.
    t.skip('win32 cannot create a file with this name');
    return;
  }
  const fx = await mediaFixture(t);
  await writeFile(join(fx.mediaDir, HOSTILE_FILENAME), pngBytes());

  const resolved = await resolveLocalMediaPath(HOSTILE_FILENAME, {
    mediaDir: fx.mediaDir,
  });
  assertSanitized(resolved.filename);
});

test('readLocalPhoto: buffers the bytes and sniffs the content type', async (t) => {
  const fx = await mediaFixture(t);
  await writeFile(join(fx.mediaDir, 'shot.png'), pngBytes());

  const file = await readLocalPhoto('shot.png', { mediaDir: fx.mediaDir });
  assert.deepEqual([...file.data], [...pngBytes()]);
  assert.equal(file.contentType, 'image/png');
  assert.equal(file.bytes, pngBytes().byteLength);
  assert.equal(file.filename, 'shot.png');
  assert.equal(file.path, join(fx.mediaDir, 'shot.png'));
});

test('digestLocalMedia: streams the file into the SHA-256 of its exact content', async (t) => {
  const fx = await mediaFixture(t);
  await writeFile(join(fx.mediaDir, 'shot.png'), pngBytes());
  const opts = { mediaDir: fx.mediaDir };
  const resolved = await resolveLocalMediaPath('shot.png', opts);

  const digest = await digestLocalMedia(resolved, 'shot.png', opts);
  assert.equal(digest.sha256, createHash('sha256').update(pngBytes()).digest('hex'));
  assert.equal(digest.sha256, sha256Hex(pngBytes()));
  assert.equal(digest.bytes, pngBytes().byteLength);
});

test('digestLocalMedia: a file that grew past the ceiling after validation is refused', async (t) => {
  const fx = await mediaFixture(t);
  const path = join(fx.mediaDir, 'grow.png');
  await writeFile(path, pngBytes('x'));
  const opts = { mediaDir: fx.mediaDir, maxBytes: 16 };
  const resolved = await resolveLocalMediaPath('grow.png', opts);
  await writeFile(path, pngBytes('x'.repeat(64)));

  await rejectsMediaSourceError(
    digestLocalMedia(resolved, 'grow.png', opts),
    'file_too_large',
  );
});

test('readLocalPhoto: a same-size rewrite fails the bound content hash with file_changed', async (t) => {
  const fx = await mediaFixture(t);
  const path = join(fx.mediaDir, 'shot.png');
  await writeFile(path, pngBytes('approved'));
  const bound = sha256Hex(pngBytes('approved'));

  const ok = await readLocalPhoto('shot.png', { mediaDir: fx.mediaDir }, bound);
  assert.deepEqual([...ok.data], [...pngBytes('approved')]);

  // Same length, different bytes: a size check alone would let this through.
  await writeFile(path, pngBytes('replaced'));
  const err = await rejectsMediaSourceError(
    readLocalPhoto('shot.png', { mediaDir: fx.mediaDir }, bound),
    'file_changed',
  );
  assert.match(err.message, /SHA-256/);
});

test('preparePhotoSources: validates every source in order, touching no network', async (t) => {
  const fx = await mediaFixture(t);
  await writeFile(join(fx.mediaDir, 'a.png'), pngBytes());

  const prepared = await preparePhotoSources([url(REMOTE), local('a.png')], {
    mediaDir: fx.mediaDir,
  });
  assert.equal(prepared.length, 2);
  assert.deepEqual(prepared[0], { kind: 'url', url: REMOTE });
  const second = prepared[1];
  assert.ok(second !== undefined && second.kind === 'local');
  assert.equal(second.file.filename, 'a.png');

  // The FIRST invalid source stops the pass.
  await rejectsMediaSourceError(
    preparePhotoSources([url(REMOTE), url('http://nope/a.jpg'), local('a.png')], {
      mediaDir: fx.mediaDir,
    }),
    'unsupported_url_scheme',
  );
});

test('readLocalPhoto: a file that grows after the size check never buffers past the ceiling', async (t) => {
  const fx = await mediaFixture(t);
  const target = join(fx.mediaDir, 'grow.png');
  await writeFile(target, pngBytes('ab')); // 10 bytes, under the 16-byte ceiling

  // Grow the file right after the handle's own size check, i.e. in the window
  // between that check and the read.
  const probe = await open(target, 'r');
  const proto = Object.getPrototypeOf(probe) as {
    stat: (...a: unknown[]) => Promise<unknown>;
  };
  await probe.close();
  const original = proto.stat;
  proto.stat = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
    const info = await original.apply(this, args);
    appendFileSync(target, new Uint8Array(100));
    return info;
  };
  try {
    await rejectsMediaSourceError(
      readLocalPhoto('grow.png', { mediaDir: fx.mediaDir, maxBytes: 16 }),
      'file_too_large',
    );
  } finally {
    proto.stat = original;
  }
});

test('readLocalPhoto: a file of exactly the ceiling is accepted, one byte more is not', async (t) => {
  const fx = await mediaFixture(t);
  await writeFile(join(fx.mediaDir, 'exact.png'), pngBytes('12345678')); // 16 bytes
  const file = await readLocalPhoto('exact.png', { mediaDir: fx.mediaDir, maxBytes: 16 });
  assert.equal(file.bytes, 16);
  assert.equal(file.data.byteLength, 16);
  await rejectsMediaSourceError(
    readLocalPhoto('exact.png', { mediaDir: fx.mediaDir, maxBytes: 15 }),
    'file_too_large',
  );
});

test('detectPhotoContentType: an ISO-BMFF VIDEO is not labelled image/heic — the ftyp brand decides', () => {
  const box = (brand: string): Uint8Array =>
    Uint8Array.from([
      0,
      0,
      0,
      0x18,
      ...Buffer.from(`ftyp${brand}`, 'latin1'),
      0,
      0,
      0,
      0,
    ]);
  // An MP4 / QuickTime file renamed to .jpg must not travel as a HEIC image.
  assert.equal(detectPhotoContentType(box('isom'), 'clip.jpg'), 'image/jpeg');
  assert.equal(detectPhotoContentType(box('mp42'), 'clip.bin'), FALLBACK_CONTENT_TYPE);
  assert.equal(detectPhotoContentType(box('qt  '), 'clip.bin'), FALLBACK_CONTENT_TYPE);
  // Real HEIF brands still sniff as HEIC whatever the extension says.
  for (const brand of ['heic', 'heix', 'hevc', 'mif1', 'msf1']) {
    assert.equal(detectPhotoContentType(box(brand), 'x.jpg'), 'image/heic', brand);
  }
});

test('CC-MEDIA-5: with a symlinked FB_MEDIA_DIR, a missing file under it is file_not_found, not outside', async (t) => {
  const fx = await mediaFixture(t);
  // FB_MEDIA_DIR configured through a symlink (macOS `/tmp`, `/var` and many
  // home-directory layouts are exactly this). An absolute path spelled under the
  // configured directory IS inside the allowlist — a missing file there must be
  // reported as missing, not as a path that escapes the directory.
  const linked = join(fx.root, 'media-link');
  await symlink(fx.mediaDir, linked, 'junction');
  await writeFile(join(fx.mediaDir, 'real.png'), pngBytes());

  // Control: an existing file spelled through the link resolves fine.
  const ok = await resolveLocalMediaPath(join(linked, 'real.png'), { mediaDir: linked });
  assert.equal(ok.path, join(fx.mediaDir, 'real.png'));

  const err = await rejectsMediaSourceError(
    resolveLocalMediaPath(join(linked, 'nope.png'), { mediaDir: linked }),
    'file_not_found',
  );
  assert.doesNotMatch(err.message, /outside/);
  // A missing path genuinely outside is still reported as the boundary.
  await rejectsMediaSourceError(
    resolveLocalMediaPath(join(fx.outside, 'nope.png'), { mediaDir: linked }),
    'outside_media_dir',
  );
});

// ---------------------------------------------------------------------------
// Open-time re-validation: what changed between the preview's checks and the
// read is refused with a typed reason, never a raw errno.
// ---------------------------------------------------------------------------

test('resolveLocalMediaPath: a blank path is refused as file_not_found', async (t) => {
  const fx = await mediaFixture(t);
  const err = await rejectsMediaSourceError(
    resolveLocalMediaPath('   ', { mediaDir: fx.mediaDir }),
    'file_not_found',
  );
  assert.match(err.message, /empty/);
});

test('resolveLocalMediaPath: a file inside an unsearchable directory is file_unreadable', async (t) => {
  if (process.platform === 'win32') {
    t.skip(
      'chmod does not restrict directory traversal on win32 — protection is the NTFS ACL',
    );
    return;
  }
  if (process.getuid?.() === 0) {
    t.skip('running as root — permission bits do not restrict traversal');
    return;
  }
  const fx = await mediaFixture(t);
  const locked = join(fx.mediaDir, 'locked');
  await mkdir(locked);
  await writeFile(join(locked, 'shot.png'), pngBytes());
  await chmod(locked, 0o000);
  try {
    const err = await rejectsMediaSourceError(
      resolveLocalMediaPath('locked/shot.png', { mediaDir: fx.mediaDir }),
      'file_unreadable',
    );
    assert.match(err.message, /EACCES|EPERM/);
  } finally {
    // Restore the mode so the fixture's recursive `rm` can descend into it.
    await chmod(locked, 0o700);
  }
});

test('digestLocalMedia: a file emptied after validation is refused as empty_file', async (t) => {
  const fx = await mediaFixture(t);
  const path = join(fx.mediaDir, 'shot.png');
  await writeFile(path, pngBytes());
  const opts = { mediaDir: fx.mediaDir };
  const resolved = await resolveLocalMediaPath('shot.png', opts);
  await writeFile(path, new Uint8Array(0));

  await rejectsMediaSourceError(
    digestLocalMedia(resolved, 'shot.png', opts),
    'empty_file',
  );
});

test('digestLocalMedia: a file deleted after validation is refused as file_unreadable', async (t) => {
  const fx = await mediaFixture(t);
  const path = join(fx.mediaDir, 'shot.png');
  await writeFile(path, pngBytes());
  const opts = { mediaDir: fx.mediaDir };
  const resolved = await resolveLocalMediaPath('shot.png', opts);
  await rm(path);

  const err = await rejectsMediaSourceError(
    digestLocalMedia(resolved, 'shot.png', opts),
    'file_unreadable',
  );
  assert.match(err.message, /ENOENT/);
});

test('digestLocalMedia: a file swapped for a symlink after validation is not followed', async (t) => {
  if (process.platform === 'win32') {
    t.skip('no O_NOFOLLOW on win32, and symlinks need elevated rights');
    return;
  }
  const fx = await mediaFixture(t);
  const path = join(fx.mediaDir, 'shot.png');
  const elsewhere = join(fx.outside, 'secret.png');
  await writeFile(path, pngBytes());
  await writeFile(elsewhere, pngBytes('secret'));
  const opts = { mediaDir: fx.mediaDir };
  const resolved = await resolveLocalMediaPath('shot.png', opts);
  await rm(path);
  await symlink(elsewhere, path);

  const err = await rejectsMediaSourceError(
    digestLocalMedia(resolved, 'shot.png', opts),
    'outside_media_dir',
  );
  assert.match(err.message, /became a symlink/);
});

test('digestLocalMedia: a file swapped for a directory after validation is refused', async (t) => {
  if (process.platform === 'win32') {
    t.skip('win32 refuses to open a directory as a file before any fstat runs');
    return;
  }
  const fx = await mediaFixture(t);
  const path = join(fx.mediaDir, 'shot.png');
  await writeFile(path, pngBytes());
  const opts = { mediaDir: fx.mediaDir };
  const resolved = await resolveLocalMediaPath('shot.png', opts);
  await rm(path);
  await mkdir(path);

  await rejectsMediaSourceError(
    digestLocalMedia(resolved, 'shot.png', opts),
    'not_a_regular_file',
  );
});
