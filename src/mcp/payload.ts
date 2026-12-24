// Comparing and fingerprinting what a write plan is bound to: the pinned copy of its
// params and before-state, structural equality, the digest a confirmation code covers,
// and the field-level divergence report. Pure; used by the write gate.

import { createHash } from 'node:crypto';
import type { DivergenceDiff } from '../core/index.js';

// ---------------------------------------------------------------------------
// Divergence computation (C4 divergence semantics)
// ---------------------------------------------------------------------------

/**
 * Is this a PLAIN object — an object literal or a `JSON.parse` result — rather
 * than merely something `typeof` calls an object?
 *
 * The prototype check is the whole point of this function. `typeof x ===
 * 'object'` is equally true of a Date, a Buffer, a Map, a Set and every class
 * instance, and not one of those carries its contents in its own enumerable
 * keys — `Object.entries(new Date())` is `[]`. Counted as plain, they flow into
 * {@link pinValue}, which snapshots each of them as `{}`, and then into
 * {@link deepEqual}, which duly finds ANY two of them equal. A plan previewed
 * with one Date, Buffer or instance in its params would apply with a different
 * one in that slot: same plan_id, same summary, same confirmation, a write
 * nobody previewed. That is the precise cross-binding `plan_id` exists to make
 * impossible, so anything not provably plain is treated as opaque and compared
 * by identity — which is what {@link pinValue} and {@link deepEqual} already
 * document as their contract.
 *
 * A plain object built in another realm (`vm`, a worker) has a different
 * `Object.prototype` and reads as opaque here. Nothing in this server produces
 * one; if something ever does, the failure is a `plan_mismatch` on a write that
 * should have matched, which is the direction a gate is allowed to be wrong in.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  // `null` is `Object.create(null)` — a bare dictionary with no inherited keys,
  // still a plain bag of data (a `JSON.parse` reviver can hand one back).
  return proto === Object.prototype || proto === null;
}

/**
 * Define a key on the pinned copy. `JSON.parse` creates `__proto__` as an OWN
 * enumerable property, so a raw tool payload or a Graph node walked by
 * {@link Object.entries} hands it straight here — where a plain assignment runs
 * the inherited setter instead of storing a field. A string value is swallowed
 * (the key vanishes from the fingerprint, and an apply that omits it compares
 * equal); an object value re-parents the copy, so {@link isPlainObject} reports
 * false and {@link deepEqual} refuses to walk it at all. Either way the snapshot
 * stops matching what was previewed. Mirrors `setOwn` in `src/mcp/result.ts`.
 */
function setOwn(out: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(out, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    return;
  }
  out[key] = value;
}

/**
 * Deep-copy the plain-object/array spine of a value; share everything else.
 *
 * A stored {@link Plan} is the gate's fingerprint of what was previewed, and its
 * `params` / `beforeState` arrive as objects the CALLER still holds a live
 * reference to — a handler's own action object, or params it shares across the
 * two `tools/call` requests. Kept by reference, the fingerprint mutates with
 * them: the apply-time `deepEqual(plan.params, action.params)` then compares an
 * object with itself, matches unconditionally, and the gate performs a write
 * nobody previewed — under the previewed summary, with the plan_id binding
 * asserting the two matched.
 *
 * The copy covers exactly the spine {@link deepEqual} traverses, so the snapshot
 * and the comparison stay in step. Anything the comparison treats as opaque
 * (Date, Buffer, a class instance) is shared, since copying it could not
 * preserve the identity `deepEqual` compares it by.
 */
export function pinValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => pinValue(item)) as T;
  }
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      setOwn(copy, key, pinValue(item));
    }
    return copy as T;
  }
  return value;
}

/**
 * SHA-256 of the planned params, independent of key order. `undefined` when a
 * value is opaque to {@link deepEqual} (a Date, a Buffer, an instance): two of
 * those cannot be told apart by content here, so no code may vouch for them.
 */
export function digestPayload(params: unknown): string | undefined {
  const encoded = encodePayload(params);
  return encoded === undefined
    ? undefined
    : createHash('sha256').update(encoded, 'utf8').digest('hex');
}

/** Type-tagged canonical text, so `1`, `'1'`, `null` and an absent value differ. */
function encodePayload(value: unknown): string | undefined {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${String(value)}n`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === undefined) return 'undefined';
  const parts: string[] = [];
  if (Array.isArray(value)) {
    for (const item of value as readonly unknown[]) {
      const part = encodePayload(item);
      if (part === undefined) return undefined;
      parts.push(part);
    }
    return `[${parts.join(',')}]`;
  }
  if (!isPlainObject(value)) return undefined;
  for (const key of Object.keys(value).sort()) {
    const part = encodePayload(value[key]);
    if (part === undefined) return undefined;
    parts.push(`${JSON.stringify(key)}:${part}`);
  }
  return `{${parts.join(',')}}`;
}

/** Structural equality over JSON-shaped values (objects, arrays, primitives). */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    if (aKeys.length !== bKeys.length) return false;
    if (!aKeys.every((key, i) => key === bKeys[i])) return false;
    return aKeys.every((key) => deepEqual(a[key], b[key]));
  }
  return false;
}

/**
 * Field-level divergence between the captured before-state and the current
 * state. Compares top-level fields of two objects; if either side is not a plain
 * object it reports a single whole-value `(state)` diff. Returns `[]` when equal.
 */
export function computeDivergence(expected: unknown, actual: unknown): DivergenceDiff[] {
  if (deepEqual(expected, actual)) return [];
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const fields = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    const diffs: DivergenceDiff[] = [];
    for (const field of fields) {
      if (!deepEqual(expected[field], actual[field])) {
        diffs.push({ field, expected: expected[field], actual: actual[field] });
      }
    }
    return diffs;
  }
  return [{ field: '(state)', expected, actual }];
}
