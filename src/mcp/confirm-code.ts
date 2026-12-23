// Per-plan confirmation codes (SEC-02, task C09): the code derivation and the
// pending-confirmation file shared by the server (`confirm.ts`) and the
// `facebook-mcp confirm` CLI (`src/cli/confirm/`).
//
// Both processes hold FB_CONFIRM_TOKEN, and neither sends it anywhere: it keys
// an HMAC over everything the operator is shown plus the payload digest, so a
// code approves exactly one plan as displayed. The file carries no credential
// and no code. It is authenticated with a second HMAC, so a file another process
// edited is reported instead of being shown as a write to approve.
//
// Not re-exported from the `mcp` barrel: these are internals of the gate.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from '../core/index.js';

/** What the operator approves. Every field is covered by the code. */
export interface PendingConfirmation {
  readonly planId: string;
  readonly tool: string;
  readonly tier: string;
  readonly pageId: string | null;
  readonly summary: string;
  readonly payloadDigest: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Random per plan. */
  readonly nonce: string;
}

/** Why a pending confirmation could not be read. */
export type PendingReadFailure = 'missing' | 'unsafe-file' | 'not-authentic';

/** Far above any real summary; a larger record is refused, never cut. */
const MAX_FILE_BYTES = 64 * 1024;
const FILE_SUFFIX = '.json';
const PLAN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** 40 bits, guessed online only: see the attempt limits in `confirm.ts`. */
const CODE_CHARS = 8;

/** Whether `planId` is safe as a file name and in a command shown to a person. */
export function isSafePlanId(planId: string): boolean {
  return PLAN_ID_RE.test(planId);
}

/** Constant-time string equality over SHA-256 digests (length-safe). */
export function constantTimeEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a, 'utf8').digest();
  const db = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(da, db);
}

/** HMAC over the whole record; `purpose` keeps the code and the file tag apart. */
function recordHmac(
  secret: string,
  purpose: 'code' | 'file',
  record: PendingConfirmation,
): Buffer {
  const fields = [
    record.planId,
    record.tool,
    record.tier,
    record.pageId,
    record.summary,
    record.payloadDigest,
    record.createdAt,
    record.expiresAt,
    record.nonce,
  ];
  return createHmac('sha256', secret)
    .update(`facebook-mcp/confirm/${purpose}/v1\n${JSON.stringify(fields)}`, 'utf8')
    .digest();
}

/** The one-time code for this record, as `XXXX-XXXX`. */
export function confirmationCode(secret: string, record: PendingConfirmation): string {
  const mac = recordHmac(secret, 'code', record);
  let code = '';
  for (let i = 0; i < CODE_CHARS; i += 1) {
    // One byte per character: 256 is a multiple of 32, so the low bits are uniform.
    code += BASE32.charAt(mac.readUInt8(i) & 31);
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Constant-time comparison that forgives case, spaces and the dash. */
export function codeMatches(supplied: string, expected: string): boolean {
  const plain = (code: string): string => code.replace(/[\s-]/g, '').toUpperCase();
  return constantTimeEqual(plain(supplied), plain(expected));
}

function pendingPath(dir: string, planId: string): string {
  if (!isSafePlanId(planId)) throw new Error('unsafe plan id');
  return path.join(dir, `${planId}${FILE_SUFFIX}`);
}

/** Save the record for the CLI: owner-only, replaced atomically. */
export async function writePending(
  dir: string,
  secret: string,
  record: PendingConfirmation,
): Promise<void> {
  const tag = recordHmac(secret, 'file', record).toString('hex');
  const text = JSON.stringify({ record, tag });
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) {
    throw Object.assign(new Error('pending confirmation too large'), { code: 'EFBIG' });
  }
  await atomicWriteFile(pendingPath(dir, record.planId), text);
}

/** Best effort: a leftover file only shows a plan the server refuses anyway. */
export async function removePending(dir: string, planId: string): Promise<void> {
  try {
    await rm(pendingPath(dir, planId), { force: true });
  } catch {
    // Nothing depends on the file being gone.
  }
}

/** Delete expired and unreadable records (another server's live ones stay). */
export async function sweepPending(dir: string, now: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return; // No directory yet.
  }
  for (const name of names) {
    const planId = name.endsWith(FILE_SUFFIX) ? name.slice(0, -FILE_SUFFIX.length) : '';
    if (!isSafePlanId(planId)) continue;
    let live = false;
    try {
      const parsed = parsePending(await readFile(pendingPath(dir, planId), 'utf8'));
      live = parsed !== undefined && parsed.record.expiresAt > now;
    } catch {
      // Unreadable, so of no use to the operator either.
    }
    if (!live) await removePending(dir, planId);
  }
}

/** Read one record back, refusing any file only the owner could not have written. */
export async function readPending(
  dir: string,
  secret: string,
  planId: string,
): Promise<PendingConfirmation | PendingReadFailure> {
  let text: string;
  try {
    // NOFOLLOW: a symlink is not a file the server wrote. NONBLOCK: opening a
    // FIFO must not hang. Both are absent (0) on Windows.
    const handle = await open(
      pendingPath(dir, planId),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const info = await handle.stat();
      const posix = process.platform !== 'win32';
      const ownerOnly =
        !posix || ((info.mode & 0o077) === 0 && info.uid === process.getuid?.());
      if (!info.isFile() || !ownerOnly || info.size > MAX_FILE_BYTES) {
        return 'unsafe-file';
      }
      text = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unsafe-file';
  }
  const parsed = parsePending(text);
  if (
    parsed === undefined ||
    parsed.record.planId !== planId ||
    !constantTimeEqual(
      parsed.tag,
      recordHmac(secret, 'file', parsed.record).toString('hex'),
    )
  ) {
    return 'not-authentic';
  }
  return parsed.record;
}

function parsePending(
  text: string,
): { readonly record: PendingConfirmation; readonly tag: string } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const outer = value as { record?: unknown; tag?: unknown } | null;
  const record = outer?.record as Partial<Record<string, unknown>> | null | undefined;
  if (typeof outer?.tag !== 'string' || typeof record !== 'object' || record === null) {
    return undefined;
  }
  const strings = ['planId', 'tool', 'tier', 'summary', 'payloadDigest', 'nonce'];
  const numbers = ['createdAt', 'expiresAt'];
  const valid =
    strings.every((key) => typeof record[key] === 'string') &&
    numbers.every((key) => typeof record[key] === 'number') &&
    (record['pageId'] === null || typeof record['pageId'] === 'string');
  return valid
    ? { record: record as unknown as PendingConfirmation, tag: outer.tag }
    : undefined;
}
