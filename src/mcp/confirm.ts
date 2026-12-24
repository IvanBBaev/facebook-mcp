// Out-of-band confirmation seam (task F15, `mcp` layer) — the B1 / CC-MCP-6 gate.
//
// Destructive and spend-tier writes must be confirmed OUT of the model session,
// because the model that would issue them may itself have read attacker
// controlled UGC (the confused-deputy scenario, B1). Plan-and-apply is an
// accident control run by that same model; this seam is the security control.
//
// Strict order, with NO silent downgrade to "just allow" (CC-MCP-6):
//   1. MCP elicitation, when the client supports it (injected `elicit` seam) and
//      `FB_CONFIRM_REQUIRE=token` does not rule it out.
//   2. Operator fallback: the value supplied WITH the call (the gated tools'
//      `confirm_token` argument, threaded through the write gate), compared in
//      constant time. With `FB_CONFIRM_TOKEN_MODE=code` it is a one-time code for
//      this one plan, printed to the operator by `facebook-mcp confirm`; in the
//      deprecated static mode it is `Settings.confirmToken` itself.
//   3. Otherwise -> denied.
//
// The returned `method` ALWAYS reports truthfully how the decision was obtained
// (CC-MCP-6); it never claims a channel it did not use. The gate reads neither
// `writeMode` nor any env flag — there is no such input on its surface — so it
// is NOT bypassable by `FB_WRITE_MODE`.
//
// Elicitation is injected as a capability (not a live MCP session) so the gate
// is unit-testable; F13's write-gating and I1's bootstrap wire the real seam
// (see `createConfirmer` below).

import { randomBytes } from 'node:crypto';
import { defaultConfirmDir } from '../core/config.js';
import { createRedactor, errorMessageOf } from '../core/index.js';
import type {
  ConfirmationRequest,
  ConfirmationResponse,
  Settings,
  WriteTier,
} from '../core/index.js';
import type { WriteEvidence } from '../core/types.js';
import {
  codeMatches,
  confirmationCode,
  constantTimeEqual,
  isSafePlanId,
  removePending,
  sweepPending,
  writePending,
  type PendingConfirmation,
} from './confirm-code.js';
import { redactEvidence } from './evidence.js';
import { DEFAULT_LAUNCH_COMMAND, subcommandHint } from './launch-command.js';

/** Outcome of a client-side MCP elicitation prompt. */
export interface ElicitOutcome {
  /** Did the human approve the action in the client's out-of-band prompt? */
  readonly confirmed: boolean;
  /** Optional human-supplied note, echoed back to the caller. */
  readonly note?: string;
}

/**
 * Injected MCP elicitation capability. Presence of this function means the
 * connected client supports elicitation; its ABSENCE is exactly CC-MCP-6 — the
 * gate then falls back to the operator token. Wired by I1 from the live MCP
 * session; faked in tests.
 */
export type ElicitCapability = (request: ConfirmationRequest) => Promise<ElicitOutcome>;

/**
 * Fallback resolver for the operator-supplied token, used only when the caller
 * did not pass one to `confirm()` directly. The primary route is the per-call
 * `operatorToken` argument, which the write gate threads from the tool's
 * `confirm_token` input; this seam remains for a deployment that sources the
 * token some other way. Injected because request-scoped values are passed
 * explicitly, never read from ambient context (C14).
 */
export type OperatorTokenResolver = (
  request: ConfirmationRequest,
) => string | undefined | Promise<string | undefined>;

/** Dependencies wired into a Confirmer. All are injected, for testability. */
export interface ConfirmerDeps {
  /** Client elicitation capability; omit when the client lacks support (CC-MCP-6). */
  readonly elicit?: ElicitCapability;
  /** Settings carrying the configured operator token (`confirmToken`). */
  readonly settings: Pick<
    Settings,
    'confirmToken' | 'confirmTokenMode' | 'confirmRequire' | 'confirmDir'
  >;
  /** Fallback token resolver; consulted only when `confirm()` got no per-call token. */
  readonly resolveOperatorToken?: OperatorTokenResolver;
}

/**
 * The stored plan a confirmation is for. A separate argument of
 * {@link PlanConfirmer.confirm}, so the request forwarded to the client by the
 * elicitation path stays exactly what it was.
 */
export interface PlanBinding {
  readonly planId: string;
  readonly tool: string;
  readonly tier: WriteTier;
  readonly pageId?: string;
  readonly summary: string;
  /** What the approver is shown beside the summary, as the gate normalized it. */
  readonly evidence?: readonly WriteEvidence[];
  /** SHA-256 of the planned params; absent when they cannot be digested. */
  readonly payloadDigest?: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** The gate's clock, read again when the code is checked. */
  readonly now: () => number;
}

/** A {@link Confirmer} that is also told which stored plan it is asked about. */
export interface PlanConfirmer {
  confirm(
    request: ConfirmationRequest,
    operatorToken?: string,
    binding?: PlanBinding,
  ): Promise<ConfirmationResponse>;
}

/** The confirmer of one server, shared by its calls. */
export interface SessionConfirmer extends PlanConfirmer {
  /**
   * The same confirmer (one set of codes and attempt counters) prompting through
   * another capability: a prompt has to travel on the stream of the call it is for.
   */
  withElicit(elicit: ElicitCapability): PlanConfirmer;
}

/** Wrong codes after which a plan can no longer be confirmed by code (SEC-02). */
export const MAX_CODE_FAILURES_PER_PLAN = 5;
/** Wrong codes after which the code route is off until the server restarts. */
export const MAX_CODE_FAILURES_PER_PROCESS = 20;

/** How this process was launched; set once by the bootstrap, like the error hints. */
let confirmLaunchCommand = DEFAULT_LAUNCH_COMMAND;

/** Name the launch form the denial note tells the operator to type. */
export function setConfirmLaunchCommand(launch: string): void {
  confirmLaunchCommand = launch;
}

/** Longest elicitation-supplied text carried back to the caller, either way. */
const MAX_ELICIT_TEXT_CHARS = 200;

/**
 * Flatten text to one line and cap it.
 *
 * Everything this seam echoes back — a failure reason, a human's note — ends up
 * in a tool result the MODEL reads, and every one of those strings arrives from
 * outside: a thrown message, or a JSON-RPC payload the client composed. Uncapped
 * and un-flattened, the confirmation channel becomes a way to push newlines and
 * kilobytes of attacker-chosen prose into the model's context — through the one
 * channel whose entire job is to be the trustworthy half of the conversation.
 * Neither string may carry a secret: the {@link ConfirmationRequest} holds none
 * (tool, tier, plan id, human summary) and no token is ever in scope here.
 */
function condense(raw: string): string {
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_ELICIT_TEXT_CHARS
    ? `${oneLine.slice(0, MAX_ELICIT_TEXT_CHARS)}…`
    : oneLine;
}

/** One line describing why an advertised elicitation prompt did not complete. */
function describeElicitFailure(error: unknown): string {
  const text = condense(errorMessageOf(error));
  return `elicitation failed (${text.length > 0 ? text : 'no reason given'})`;
}

/** One plan waiting for its code. Kept in memory: the file is never trusted back. */
interface PendingPlan {
  readonly record: PendingConfirmation;
  failures: number;
  used: boolean;
}

/** Checks one supplied code; answers `undefined` to approve, else the refusal. */
type CodeRoute = (
  secret: string,
  supplied: string | undefined,
  binding: PlanBinding | undefined,
) => Promise<string | undefined>;

/**
 * The per-plan code route (SEC-02). The first apply without a code saves the
 * pending confirmation for `facebook-mcp confirm` and is refused; the retry
 * carrying the code is checked against the copy held in memory, so nothing
 * another process does to the file can change what the server accepts.
 *
 * The expected code is never returned, logged, or registered with the redactor:
 * a redactor that masked a live code would confirm guesses echoed through any
 * result, outside the attempt limits below. Once accepted, a code is dead.
 */
function createCodeRoute(dir: string): CodeRoute {
  const pending = new Map<string, PendingPlan>();
  let processFailures = 0;

  async function issue(
    secret: string,
    record: PendingConfirmation,
    now: number,
  ): Promise<string> {
    for (const [id, plan] of pending) {
      if (plan.record.expiresAt <= now) pending.delete(id);
    }
    try {
      await sweepPending(dir, now);
      await writePending(dir, secret, record);
    } catch (error) {
      // The errno only: the message would carry a local path to the model.
      const code = (error as { code?: unknown } | null)?.code;
      return `the pending confirmation could not be saved for the operator (${
        typeof code === 'string' ? code : 'write failed'
      }), so no code can be issued`;
    }
    return (
      'a one-time confirmation code is needed for this plan. Ask the human operator to run ' +
      `\`${subcommandHint(confirmLaunchCommand, 'confirm')} ${record.planId}\` in their own ` +
      'terminal, check what it shows, and give you the code; then repeat this call with ' +
      'the same arguments and confirm_token set to that code. Do not run the command yourself'
    );
  }

  return async (secret, supplied, binding) => {
    if (processFailures >= MAX_CODE_FAILURES_PER_PROCESS) {
      return 'too many wrong confirmation codes; confirmation by code is off until the server restarts';
    }
    if (binding?.payloadDigest === undefined || !isSafePlanId(binding.planId)) {
      return 'this write is not bound to a plan a confirmation code can be issued for';
    }
    const known = pending.get(binding.planId);
    const now = binding.now();
    if (binding.expiresAt <= now) {
      pending.delete(binding.planId);
      await removePending(dir, binding.planId);
      return 'the plan has expired, and its confirmation code with it; preview the write again';
    }
    // Pattern masking plus the HMAC key itself: the file must hold no credential.
    const redactor = createRedactor({ secrets: [secret] });
    const record: PendingConfirmation = {
      planId: binding.planId,
      tool: binding.tool,
      tier: binding.tier,
      pageId: binding.pageId ?? null,
      summary: redactor.redactString(binding.summary),
      evidence: redactEvidence(binding.evidence ?? [], redactor),
      payloadDigest: binding.payloadDigest,
      createdAt: binding.createdAt,
      expiresAt: binding.expiresAt,
      // Unknown to the model, so a code it has seen is no offline test of a
      // guessed FB_CONFIRM_TOKEN.
      nonce: known?.record.nonce ?? randomBytes(16).toString('hex'),
    };
    if (known === undefined) {
      pending.set(record.planId, { record, failures: 0, used: false });
      return issue(secret, record, now);
    }
    if (known.used) {
      return 'the confirmation code for this plan was already used; preview the write again';
    }
    if (known.failures >= MAX_CODE_FAILURES_PER_PLAN) {
      return 'too many wrong confirmation codes for this plan; preview the write again';
    }
    if (supplied === undefined) return issue(secret, known.record, now);
    // No await between the check and the bookkeeping: one code, one approval.
    // Computed over THIS call's record, so another payload needs another code.
    if (codeMatches(supplied, confirmationCode(secret, record))) {
      known.used = true;
      await removePending(dir, record.planId);
      return undefined;
    }
    known.failures += 1;
    processFailures += 1;
    if (known.failures >= MAX_CODE_FAILURES_PER_PLAN) {
      await removePending(dir, record.planId);
      return 'the confirmation code did not match, and this plan has no attempts left; preview the write again';
    }
    return `the confirmation code did not match this plan (${String(
      MAX_CODE_FAILURES_PER_PLAN - known.failures,
    )} attempts left)`;
  };
}

/**
 * Build a `Confirmer` (the F13/I1 seam). Wave-3 write-gating (F13) confirms
 * `irreversible`/`spend` writes through the returned gate; I1's bootstrap
 * constructs it, passing:
 *   - `elicit`: the live client's elicitation capability, or omitted when the
 *     client does not advertise elicitation (CC-MCP-6);
 *   - `settings`: the resolved settings (for `confirmToken`, its mode and whether
 *     it is required);
 *   - `resolveOperatorToken`: a resolver that reads the operator token from the
 *     current tool call's arguments.
 * The gate has no `writeMode`/env input, so it cannot be bypassed by
 * `FB_WRITE_MODE` (B1).
 */
export function createConfirmer(deps: ConfirmerDeps): SessionConfirmer {
  const { settings, resolveOperatorToken } = deps;
  // Only an absent mode or an explicit `static` accepts the token itself; any
  // other value is held to the stricter code route.
  const codeRoute =
    settings.confirmTokenMode === undefined || settings.confirmTokenMode === 'static'
      ? undefined
      : createCodeRoute(settings.confirmDir ?? defaultConfirmDir());

  // SEC-03: the server cannot tell a person's answer from a client that accepts
  // every prompt by itself, so the operator can rule the prompt out. As with the
  // mode, any present value counts as the strict one.
  const tokenRequired = settings.confirmRequire !== undefined;

  /**
   * Why the token route was reached, when it was reached as a FALLBACK. Prefixed
   * onto the denial note so the caller can tell "the client has no elicitation"
   * from "the prompt was shown and blew up", which look identical otherwise.
   */
  function denialNote(reason: string, elicitFailure: string | undefined): string {
    return elicitFailure === undefined ? reason : `${elicitFailure}; ${reason}`;
  }

  /** What the caller can do about a static-token refusal when no prompt will come. */
  function tokenAdvice(hasExpected: boolean): string {
    if (!tokenRequired) return '';
    return hasExpected
      ? '. Ask the human operator for the FB_CONFIRM_TOKEN value, then repeat this call ' +
          'with the same arguments and confirm_token set to it'
      : '. Until the operator sets it and restarts the server, this write cannot be ' +
          'confirmed; do not retry';
  }

  async function viaOperatorToken(
    request: ConfirmationRequest,
    perCallToken: string | undefined,
    binding: PlanBinding | undefined,
    elicitFailure?: string,
  ): Promise<ConfirmationResponse> {
    const expected = settings.confirmToken;
    const hasExpected = typeof expected === 'string' && expected.length > 0;
    // The per-call token wins: it is the concrete authorization for THIS write,
    // whereas the resolver is a construction-time seam that may answer for a
    // different notion of "current call". Only a genuinely ABSENT argument falls
    // through — `??` would also fall through on `null` and `''`, and the write
    // gate threads this straight from a `confirm_token` a JSON-RPC caller wrote.
    // A caller who sends `"confirm_token": null` supplied no credential, and
    // must not thereby reach a resolver holding one that says yes: a wrong or
    // empty credential is a refusal, never an invitation to go looking for
    // another that might answer differently.
    const supplied =
      perCallToken === undefined ? await resolveOperatorToken?.(request) : perCallToken;
    const hasSupplied = typeof supplied === 'string' && supplied.length > 0;
    if (hasExpected && codeRoute !== undefined) {
      const refusal = await codeRoute(
        expected,
        hasSupplied ? supplied : undefined,
        binding,
      );
      return refusal === undefined
        ? { confirmed: true, method: 'operator_token' }
        : {
            confirmed: false,
            method: 'denied',
            note: denialNote(refusal, elicitFailure),
          };
    }
    if (hasExpected && hasSupplied && constantTimeEqual(expected, supplied)) {
      return { confirmed: true, method: 'operator_token' };
    }
    // Three distinguishable failures, because the fix differs for each: configure
    // FB_CONFIRM_TOKEN / pass `confirm_token` on the call / pass the RIGHT one.
    // None of them names or echoes a token value.
    const reason = !hasExpected
      ? 'no operator token is configured (set FB_CONFIRM_TOKEN)'
      : hasSupplied
        ? 'the supplied confirm_token did not match'
        : 'no confirm_token was supplied with this call';
    return {
      confirmed: false,
      method: 'denied',
      note: denialNote(`${reason}${tokenAdvice(hasExpected)}`, elicitFailure),
    };
  }

  const promptingThrough = (elicit: ElicitCapability | undefined): SessionConfirmer => ({
    withElicit: promptingThrough,
    async confirm(
      request: ConfirmationRequest,
      operatorToken?: string,
      binding?: PlanBinding,
    ): Promise<ConfirmationResponse> {
      if (tokenRequired) {
        return viaOperatorToken(
          request,
          operatorToken,
          binding,
          'FB_CONFIRM_REQUIRE=token is set, so a client prompt cannot approve this write',
        );
      }
      if (elicit) {
        try {
          const outcome: ElicitOutcome | undefined = await elicit(request);
          // Narrow the WIRE value rather than trust its declared type. This
          // object was decoded from a JSON-RPC response the client composed, and
          // no type checker stands between that payload and this field: copying
          // it through means `"no"`, `"false"` and `{}` — all truthy — confirm a
          // delete or a budget raise downstream. Only an explicit boolean `true`
          // is a human saying yes; anything else, including a client that
          // answered with nothing at all, is not.
          const note =
            typeof outcome?.note === 'string' ? condense(outcome.note) : undefined;
          return {
            confirmed: outcome?.confirmed === true,
            method: 'elicitation',
            // An empty note is dropped rather than echoed: after flattening,
            // whitespace-only text carries nothing a caller can act on.
            ...(note !== undefined && note.length > 0 ? { note } : {}),
          };
        } catch (error) {
          // Elicitation was advertised but failed to complete. Do NOT claim an
          // elicitation result; fall through to the operator-token path, whose
          // method is reported truthfully (still never a silent "just allow").
          // The reason is carried forward so the denial does not misreport a
          // failed prompt as a client that never had elicitation at all.
          return viaOperatorToken(
            request,
            operatorToken,
            binding,
            describeElicitFailure(error),
          );
        }
      }
      return viaOperatorToken(request, operatorToken, binding);
    },
  });
  return promptingThrough(deps.elicit);
}
