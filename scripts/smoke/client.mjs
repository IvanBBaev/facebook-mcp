// The MCP client the smokes talk through.
//
// The whole point of a live smoke is that it exercises the SHIPPED server the
// way a real MCP host does: a spawned `node build/index.js` speaking JSON-RPC
// over stdio, driven by the official `@modelcontextprotocol/sdk` client — the
// same client the `src/index.*.test.ts` suites use, just over a real stdio transport
// instead of the in-memory pair. Nothing about the protocol is reimplemented
// here; this module only adds the three things a smoke needs on top:
//
//   1. payload parsing — tools return a JSON document in a text content block,
//      so `callTool` hands the smoke a parsed object, and a tool error becomes
//      a thrown `SmokeToolError` carrying the server's own error `code`;
//   2. the write-safety envelope — `applyWrite` refuses to send a mutating call
//      anywhere except the configured test Page, and refuses to create an
//      artifact that does not carry this run's marker;
//   3. child stderr capture — the server logs JSON to stderr; the harness keeps
//      the tail and prints it (scrubbed) only when something fails.

import { realpathSync, statSync } from 'node:fs';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import {
  ARCHIVE_TOOL,
  BOOST_TOOL,
  activationProblem,
  adAccountProblem,
  archivePreviewProblem,
  boostPreviewProblem,
} from './ads-guard.mjs';
import { clip, scrub } from './log.mjs';
import { findMarkerNonce } from './nonce.mjs';

/** The server returned `isError: true` for a tool call. */
export class SmokeToolError extends Error {
  name = 'SmokeToolError';

  constructor(tool, payload) {
    const code = typeof payload?.code === 'string' ? payload.code : 'unknown';
    super(`${tool} failed [${code}]: ${payload?.error ?? JSON.stringify(payload)}`);
    this.tool = tool;
    this.code = code;
    this.payload = payload;
  }
}

/** A write was about to go somewhere it must never go. Always fatal. */
export class SmokeSafetyError extends Error {
  name = 'SmokeSafetyError';

  /** `payload` is the tool answer behind the error, when there is one. */
  constructor(message, payload) {
    super(message);
    this.payload = payload;
  }
}

/** The server build is missing or unusable. */
export class SmokeSetupError extends Error {
  name = 'SmokeSetupError';
}

/**
 * The child was spawned but the MCP handshake never completed. Carries the
 * child's own stderr, because at this point there is no session left to ask for
 * it and that output is usually the only explanation of what went wrong.
 */
export class SmokeTransportError extends Error {
  name = 'SmokeTransportError';

  constructor(message, { cause, stderrTail = '' } = {}) {
    super(message, { cause });
    this.stderrTail = stderrTail;
  }
}

const STDERR_TAIL_BYTES = 8000;

/**
 * A bounded, SCRUBBED, line-aligned tail of the child's stderr.
 *
 * The naive `(buffer + chunk).slice(-N)` this replaces had two holes, and the
 * order of operations is what closes them:
 *
 *   1. scrub BEFORE truncating. Slicing first can cut a token in half, and half
 *      a token matches neither its literal value nor the structural
 *      `\bEA[A-Za-z0-9]{20,}` pattern — so the surviving fragment would be
 *      printed verbatim into a log an operator may paste into an issue.
 *   2. truncate on LINE boundaries. The server writes one JSON document per
 *      line, so dropping whole leading lines keeps every retained line
 *      parseable and can never split a value in the middle.
 *
 * Scrubbing runs on assembled LINES rather than on raw chunks, so a secret that
 * straddles a pipe-chunk boundary is still matched.
 */
export function createStderrTail(limit = STDERR_TAIL_BYTES) {
  /** Complete, already-scrubbed lines, oldest first. */
  const lines = [];
  /** Running size of `lines`, counting the newline that rejoins them. */
  let bytes = 0;
  /** The trailing line that has not been terminated yet. */
  let pending = '';

  const remember = (line) => {
    const safe = clip(scrub(line), limit);
    lines.push(safe);
    bytes += safe.length + 1;
    // Keep at least one line: a single over-long line is already clipped above.
    while (bytes > limit && lines.length > 1) {
      bytes -= lines[0].length + 1;
      lines.shift();
    }
  };

  return {
    append(chunk) {
      pending += chunk;
      let nl = pending.indexOf('\n');
      while (nl !== -1) {
        remember(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
        nl = pending.indexOf('\n');
      }
      // A server that never emits a newline must not grow this without bound.
      if (pending.length > limit) {
        remember(pending);
        pending = '';
      }
    },
    read() {
      const partial = pending === '' ? [] : [scrub(pending)];
      return [...lines, ...partial].join('\n').trimEnd();
    },
  };
}

/** The structured log message the server writes a version-drift warn under. */
export const VERSION_DRIFT_LOG_MSG = 'fbRequest.versionDrift';

/**
 * Collects the server's API-version drift warns (`fbRequest.versionDrift`, see
 * src/core/version-drift.ts) from its stderr. The server already dedupes them
 * per process and redacts the value; this re-scrubs anyway, because nothing
 * read off a child's stderr is printed by this harness unscrubbed.
 *
 * Line-buffered like {@link createStderrTail}, for the same reason: the server
 * writes one JSON document per line, and a pipe chunk can end mid-line. A line
 * that is not JSON, or not this message, is ignored. Pure (no I/O), exported
 * for tests.
 */
export function createVersionDriftCollector() {
  const signals = [];
  const seen = new Set();
  let pending = '';

  const consider = (line) => {
    if (!line.includes(VERSION_DRIFT_LOG_MSG)) return;
    let doc;
    try {
      doc = JSON.parse(line);
    } catch {
      return;
    }
    if (doc === null || typeof doc !== 'object' || doc.msg !== VERSION_DRIFT_LOG_MSG)
      return;
    const text = (value) => (typeof value === 'string' ? clip(scrub(value), 300) : '');
    const signal = {
      kind: text(doc.kind),
      header: text(doc.header),
      value: text(doc.value),
      requestedVersion: text(doc.requestedVersion),
      api: text(doc.api),
    };
    const key = `${signal.header}\u0000${signal.value}`;
    if (seen.has(key)) return;
    seen.add(key);
    signals.push(signal);
  };

  return {
    append(chunk) {
      pending += chunk;
      let nl = pending.indexOf('\n');
      while (nl !== -1) {
        consider(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
        nl = pending.indexOf('\n');
      }
      // A drift line is a few hundred bytes; anything this long is not one.
      if (pending.length > STDERR_TAIL_BYTES) pending = '';
    },
    /** Every distinct signal seen so far, first-seen order. */
    signals: () => [...signals],
  };
}

/**
 * One operator line for a collected drift signal. The fallback named for the
 * Marketing API is the documented one (docs/runbooks/app-upkeep.md §2).
 */
export function describeVersionDriftSignal(signal) {
  const fix =
    signal.api === 'marketing'
      ? 'move the ads pin, or set FB_ADS_API_VERSION=v25.0 as the fallback'
      : 'move the Graph pin (FB_API_VERSION)';
  return `${signal.header}: "${signal.value}" (requested ${signal.requestedVersion}, ${signal.api}) — ${fix}; see docs/runbooks/app-upkeep.md §2`;
}

/**
 * Unwrap the canonical taint envelope (`{__tainted, source, content, warning}`)
 * that visitor-authorable payloads travel in (B1 / CC-MOD-8). A smoke asserting
 * on the DATA calls this; a smoke asserting that the envelope EXISTS must not.
 */
export function unwrapTainted(value) {
  return value !== null && typeof value === 'object' && value.__tainted === true
    ? value.content
    : value;
}

/** Pull the first JSON document out of a `CallToolResult`'s content blocks. */
function parsePayload(tool, result) {
  if (result?.structuredContent !== undefined && result.structuredContent !== null) {
    return result.structuredContent;
  }
  const block = (result?.content ?? []).find((item) => item?.type === 'text');
  if (block === undefined) {
    throw new SmokeToolError(tool, { error: 'tool returned no text content block' });
  }
  try {
    return JSON.parse(block.text);
  } catch {
    throw new SmokeToolError(tool, {
      error: `tool returned non-JSON text: ${clip(block.text, 300)}`,
    });
  }
}

/**
 * Spawn the built server and connect an SDK client to it.
 *
 * @param {object} opts
 * @param {string} opts.serverPath  absolute path to `build/index.js`
 * @param {Record<string,string>} opts.env  the child environment (see env.mjs)
 * @param {string} opts.cwd  repository root
 * @param {number} opts.timeoutMs  per-request timeout handed to the SDK
 * @param {string} opts.nonce  this run's nonce (marker enforcement)
 * @param {{profile: string, pageId: string|undefined, adAccountId?: string}} opts.writeTarget
 * @param {ReturnType<import('./log.mjs').createLogger>} opts.log
 */
/**
 * An append-only log of answered tool calls. Pure (no I/O), exported for tests.
 *
 * Coverage is "the tools the SMOKES got an answer from", which is a WINDOW of
 * the session's calls (after the start sweep, before the end sweep), not a set
 * difference. The window matters: the start sweep calls list tools
 * (`facebook_list_posts`, `facebook_list_scheduled_posts`,
 * `facebook_list_comments`) that the smokes call again, and subtracting "every
 * tool the sweep touched" reported those as never called on every full run.
 */
export function createCallLog() {
  const calls = [];
  return {
    record(tool) {
      calls.push(tool);
    },
    /** The current position; calls recorded from now on are "since" it. */
    mark() {
      return calls.length;
    },
    /** Distinct tools answered at or after `since`, sorted. */
    toolsSince(since = 0) {
      return [...new Set(calls.slice(since))].sort();
    },
  };
}

export async function startSmokeClient(opts) {
  const { serverPath, env, cwd, timeoutMs, nonce, writeTarget, log } = opts;

  // The out-of-band operator approval for `irreversible` applies. The harness
  // never MINTS one — it only forwards a value a human deliberately configured,
  // so the gate keeps its human-in-the-loop property. Absent, irreversible
  // applies are denied by the server and the sweeper reports leaks (see the
  // "Confirmation" section of scripts/smoke/README.md).
  const confirmToken =
    typeof env.FB_CONFIRM_TOKEN === 'string' && env.FB_CONFIRM_TOKEN !== ''
      ? env.FB_CONFIRM_TOKEN
      : undefined;

  let resolved;
  try {
    resolved = realpathSync(serverPath);
    if (!statSync(resolved).isFile()) {
      throw new Error('not a file');
    }
  } catch {
    throw new SmokeSetupError(
      `server entry point not found: ${serverPath} — build it first with \`npm run build\``,
    );
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolved],
    env,
    cwd,
    stderr: 'pipe',
  });

  const client = new Client({ name: 'facebook-mcp-smoke', version: '0.0.0' });

  const tail = createStderrTail();
  const stderrTail = () => tail.read();
  const drift = createVersionDriftCollector();

  // Attached BEFORE `connect`, on purpose. `StdioClientTransport` hands out its
  // stderr `PassThrough` immediately — before the child is even spawned —
  // precisely so early output is not lost, and a server that dies during
  // start-up (bad configuration, an unreadable build) writes its ONLY
  // diagnostic there. Attaching after the handshake would capture nothing in
  // exactly the case the operator most needs to read.
  if (transport.stderr !== null && transport.stderr !== undefined) {
    transport.stderr.setEncoding('utf8');
    transport.stderr.on('data', (chunk) => {
      tail.append(String(chunk));
      drift.append(String(chunk));
      log.debug(`server: ${String(chunk).trimEnd()}`);
    });
  }

  try {
    await client.connect(transport);
  } catch (err) {
    // Hand the child's stderr to the caller: there will be no session to ask.
    try {
      await transport.close();
    } catch {
      // The child may already be gone; nothing useful is left to do here.
    }
    throw new SmokeTransportError(
      `could not speak MCP to ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err, stderrTail: stderrTail() },
    );
  }

  // Every tool this session got an ANSWER from, in answer order (`createCallLog`).
  // The run's summary reports coverage from it (`coverage.mjs`), so the bar has
  // to be "the server replied", not "we tried": a call the transport lost or the
  // wall clock killed is not evidence that the tool works, while a call that
  // came back `isError` is — the tool ran and refused, which is exactly what a
  // guardrail smoke asserts. `callToolRaw` is the single chokepoint every other
  // helper here funnels through, so recording it once covers `callTool`,
  // `applyWrite` and the sweepers alike.
  const answered = createCallLog();

  const callToolRaw = async (tool, args = {}) => {
    // The one place every call goes through, so nothing here can activate an ad.
    const activation = activationProblem(tool, args);
    if (activation !== undefined) throw new SmokeSafetyError(activation);
    const result = await client.callTool({ name: tool, arguments: args }, undefined, {
      timeout: timeoutMs,
    });
    answered.record(tool);
    return {
      result,
      payload: parsePayload(tool, result),
      isError: result.isError === true,
    };
  };

  const callTool = async (tool, args = {}) => {
    const { payload, isError } = await callToolRaw(tool, args);
    if (isError) {
      throw new SmokeToolError(tool, payload);
    }
    return payload;
  };

  /**
   * Perform a write: dry run, verify, then apply with the plan id.
   *
   * Safety, in order, all of it BEFORE the first call leaves the process:
   *  - the call is forced onto the test profile; a smoke that passes a
   *    different `profile` is a bug and fails hard (never silently rewritten);
   *  - `marker: 'require'` (the default) demands that this run's marker appear
   *    somewhere in the arguments, so anything created is sweepable;
   *  - the returned preview must report `pageId === <the test Page>`. If the
   *    preview carries no page, or a different one, the apply never happens.
   *    There is no fallback path.
   *
   * An `irreversible` apply also forwards the operator's `FB_CONFIRM_TOKEN`, if
   * one is configured; `spend` never does. See the branch below.
   *
   * @returns {{preview: object, applied: object}}
   */
  const applyWrite = async (tool, args = {}, { marker = 'require' } = {}) => {
    if (writeTarget.pageId === undefined) {
      throw new SmokeSafetyError(
        `${tool}: no test Page is configured, so no write may be attempted`,
      );
    }
    if (args.profile !== undefined && args.profile !== writeTarget.profile) {
      throw new SmokeSafetyError(
        `${tool}: writes are only allowed on profile "${writeTarget.profile}", got "${args.profile}"`,
      );
    }
    if (args.apply !== undefined || args.plan_id !== undefined) {
      throw new SmokeSafetyError(
        `${tool}: do not pass apply/plan_id yourself — applyWrite owns the plan→apply handshake`,
      );
    }
    const planArgs = { ...args, profile: writeTarget.profile };
    if (marker === 'require' && findMarkerNonce(planArgs) !== nonce) {
      throw new SmokeSafetyError(
        `${tool}: refusing to create an unmarked artifact — put ctx.mark(...) in a visible field, ` +
          "or pass { marker: 'none' } when the call only references an existing object",
      );
    }

    if (tool === BOOST_TOOL) {
      const problem = adAccountProblem(tool, planArgs, writeTarget.adAccountId);
      if (problem !== undefined) throw new SmokeSafetyError(problem);
    }

    const preview = await callTool(tool, planArgs);
    if (preview.status !== 'preview' || preview.applied !== false) {
      throw new SmokeSafetyError(
        `${tool}: expected a dry-run preview, got ${JSON.stringify(preview.status)}`,
      );
    }
    if (preview.pageId !== writeTarget.pageId) {
      throw new SmokeSafetyError(
        `${tool}: preview targets Page ${String(preview.pageId)}, but the only Page this harness ` +
          `may write to is ${writeTarget.pageId} — nothing was applied`,
      );
    }
    if (typeof preview.planId !== 'string' || preview.planId === '') {
      throw new SmokeSafetyError(`${tool}: preview carried no planId, cannot apply`);
    }
    if (tool === BOOST_TOOL) {
      const problem = boostPreviewProblem(preview, writeTarget.adAccountId);
      if (problem !== undefined) {
        throw new SmokeSafetyError(`${tool}: ${problem} — nothing was applied`);
      }
    }

    const applyArgs = { ...planArgs, apply: true, plan_id: preview.planId };

    // `irreversible` applies (deleting a post, deleting a comment) additionally
    // consult the out-of-band gate. Forward the operator's token so a write
    // smoke can actually clean up after itself.
    //
    // `spend` is deliberately NOT included: no amount of harness configuration
    // may auto-approve a write that moves money. A spend-tier apply stays a
    // separate, deliberate human act. `facebook_boost_post` IS irreversible and
    // so gets the token, but only after `boostPreviewProblem` above proved that
    // everything it creates is PAUSED; activating it is a spend write, on a tool
    // `callToolRaw` refuses outright.
    //
    // An outbound `reversible` write needs the same approval once the session has
    // read untrusted content (SEC-01); the preview says so in its warnings.
    const needsApproval =
      preview.tier === 'irreversible' ||
      (preview.tier === 'reversible' &&
        preview.warnings?.some((warning) =>
          warning.startsWith('Untrusted user-generated content has entered this session'),
        ));
    if (needsApproval) {
      if (confirmToken === undefined) {
        log.warn(
          `${tool}: FB_CONFIRM_TOKEN is not set, so this apply will be ` +
            'denied by the server and the artifact will be reported as a leak',
        );
      } else {
        applyArgs.confirm_token = confirmToken;
      }
    }

    const applied = await callTool(tool, applyArgs);
    if (applied.status === 'diverged') {
      throw new SmokeSafetyError(
        `${tool}: remote state diverged between preview and apply — nothing was written`,
      );
    }
    if (applied.status !== 'applied' || applied.applied !== true) {
      throw new SmokeSafetyError(
        `${tool}: apply did not report success: ${clip(JSON.stringify(applied), 300)}`,
        applied,
      );
    }
    return { preview, applied };
  };

  /**
   * Archive one ads object this run created, on the test ad account. Separate
   * from `applyWrite` because an ads object belongs to no Page: the proof that it
   * is ours is the account and the run marker in the name Meta just returned
   * (`archivePreviewProblem`). Handed to sweepers only.
   */
  const archiveAdObject = async ({ objectId, level }) => {
    const args = {
      object_id: objectId,
      level,
      ad_account_id: writeTarget.adAccountId,
    };
    const target = adAccountProblem(ARCHIVE_TOOL, args, writeTarget.adAccountId);
    if (target !== undefined) throw new SmokeSafetyError(target);
    const preview = await callTool(ARCHIVE_TOOL, args);
    const problem =
      preview.status !== 'preview' || typeof preview.planId !== 'string'
        ? 'expected a dry-run preview'
        : archivePreviewProblem(preview, { objectId, level, nonce });
    if (problem !== undefined) {
      throw new SmokeSafetyError(`${ARCHIVE_TOOL}: ${problem} — nothing was archived`);
    }
    const applied = await callTool(ARCHIVE_TOOL, {
      ...args,
      apply: true,
      plan_id: preview.planId,
      ...(confirmToken !== undefined ? { confirm_token: confirmToken } : {}),
    });
    if (applied.status !== 'applied' || applied.applied !== true) {
      throw new SmokeSafetyError(
        `${ARCHIVE_TOOL}: apply did not report success: ${clip(JSON.stringify(applied), 300)}`,
        applied,
      );
    }
  };

  return {
    client,
    callTool,
    callToolRaw,
    applyWrite,
    archiveAdObject,
    listTools: () => client.listTools(undefined, { timeout: timeoutMs }),
    /**
     * Tool names this session has had an answer from, sorted — all of them, or
     * only those answered at or after `since` (a `callMark()`).
     */
    answeredTools: (since = 0) => answered.toolsSince(since),
    /** A position in the answer log; pass it to `answeredTools` later. */
    callMark: () => answered.mark(),
    stderrTail,
    /** The server's API-version drift warns seen so far (see the collector). */
    versionDrift: () => drift.signals(),
    close: async () => {
      try {
        await client.close();
      } catch (err) {
        log.debug(
          `client close failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}
