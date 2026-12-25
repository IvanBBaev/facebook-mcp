// The write-gate port (D-ARC-6): what a tool handler hands to the gate and gets
// back. Types only; the gate itself is `createWriteGate` in `mcp/write-mode.ts`.

import type { ResolvedPage } from './graph.js';
import type {
  ApplyResult,
  JournalOutcome,
  PlanId,
  PlanPreview,
  WriteEvidence,
  WriteTier,
} from './write.js';

/** What a tool may supply: facts, or a function of the captured before-state. */
export type EvidenceSource =
  readonly WriteEvidence[] | ((beforeState: unknown) => readonly WriteEvidence[]);

/**
 * What a resolved `perform` actually achieved, as judged by the action that ran
 * it. Two fields rather than one because they answer different questions:
 * `outcome` is what the audit trail records, `applied` is what the caller is
 * told — an ambiguous write is journaled `attempted` while still being reported
 * as unconfirmed.
 */
export interface WriteResultVerdict {
  readonly outcome: JournalOutcome;
  readonly applied: boolean;
}

/**
 * Everything the gate needs to preview OR perform one write. The tool handler
 * builds this from its validated input and its capability context, then calls
 * {@link WriteGatePort.execute} once; the gate decides which branch to run.
 */
export interface WriteAction<T = unknown> {
  /** Tool name, e.g. `facebook_delete_post`. */
  readonly tool: string;
  readonly tier: WriteTier;
  readonly pageId?: string;
  /** The validated params this write is bound to (compared at apply time). */
  readonly params: Readonly<Record<string, unknown>>;

  // --- gating inputs (from the tool's `apply` / `plan_id` args) ---
  readonly apply?: boolean;
  readonly planId?: PlanId;
  /**
   * Demand plan-id binding for this one call even though its tier would not.
   * Set it per call, not per tool: `facebook_create_post` needs it when
   * `published:true` and not when the post is a draft or scheduled. See
   * `AuthorizeInput.requirePlanId` (`mcp/write-mode.ts`) for why the tier stays as it is.
   */
  readonly requirePlanId?: boolean;
  /**
   * This write speaks for the Page to an audience — a DM, a public reply or
   * comment, a comment edit, publish-now, a Page profile field, an attachment
   * fetched by URL, `block_user` (SEC-01). Orthogonal to the tier, so a lane
   * does not re-tier to declare it. Once untrusted content has entered the
   * session (`WriteGateDeps.sessionTainted`) an outbound write is
   * plan-bound and out-of-band confirmed whatever its tier; before that it
   * behaves exactly as an unmarked write. Omitted ⇒ not outbound.
   */
  readonly outbound?: boolean;
  /**
   * The operator token supplied with THIS call (the gated tools' `confirm_token`
   * argument). Handed to the {@link Confirmer} as a separate argument, never
   * folded into the `ConfirmationRequest` — that object is forwarded to the
   * client by the elicitation path, and a secret must not travel with it. Also
   * never journaled: the journal entry takes only `params`/`metadata`, and
   * this is neither.
   */
  readonly confirmToken?: string;

  // --- preview content (plan mode) ---
  readonly summary: string;
  readonly warnings?: readonly string[];
  readonly resolvedPage?: ResolvedPage;
  /** Overrides the generic anti-hallucination line (e.g. "The post was NOT published."). */
  readonly notPerformedNotice?: string;

  /**
   * Reads the current world state for divergence detection. Called in plan mode
   * to capture the before-state, and again at apply time to compare. A read, not
   * a mutation — safe in plan mode. Omit for create-style writes with no prior
   * state.
   */
  readonly readState?: () => Promise<unknown>;
  /**
   * Extra preview warnings derived from the before-state `readState` just
   * captured — for a caveat that only the read can reveal (a bulk snapshot in
   * which some ids could not be read, say). Called in plan mode only, after
   * {@link readState} and only when it returned a state; appended after
   * {@link warnings}. Omitted ⇒ no change.
   */
  readonly stateWarnings?: (beforeState: unknown) => readonly string[];
  /**
   * What the human approving this write is shown beside {@link summary}
   * (SEC-03): server-read facts, or a function of the state `readState` captured
   * (`undefined` without one). Read in plan mode only and stored with the plan,
   * so the apply call cannot change it. If it throws, the preview fails.
   */
  readonly evidence?: EvidenceSource;

  // --- apply mode ---
  /** Performs the actual Graph mutation. Invoked ONLY after the gate authorizes. */
  readonly perform: () => Promise<T>;
  /**
   * Classifies a `perform` failure for the journal. Return `'attempted'` when the
   * request reached the wire but the outcome is ambiguous (C2 / CC-LIFE-2).
   * When omitted, a `GraphApiError` is journaled `'failed'` unless the http layer
   * stamped it `ambiguous`; anything else (a cancellation) is `'attempted'`.
   */
  readonly classifyOutcome?: (err: unknown) => Exclude<JournalOutcome, 'applied'>;
  /**
   * The success-path counterpart of {@link classifyOutcome}. A `perform` that
   * RESOLVES is not evidence that anything changed: a bulk verb runs its ids one
   * at a time and returns its per-id outcome array normally even when every id
   * failed. The gate cannot see that — the result is opaque to it — so without
   * this hook it journals `applied` for a batch that mutated nothing, and the
   * journal is precisely what an operator reconciles a mutation against
   * (CC-LIFE-2). Omitted ⇒ `APPLIED_VERDICT`, so an action that does not
   * opt in behaves exactly as before.
   */
  readonly classifyResult?: (result: T) => WriteResultVerdict;
  /** Structured metadata for the journal entry (redacted; no tokens/PII). */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** What {@link WriteGatePort.execute} returns: a dry-run preview or an apply result. */
export type WriteOutcome<T = unknown> =
  | { readonly kind: 'preview'; readonly preview: PlanPreview }
  | { readonly kind: 'result'; readonly result: ApplyResult<T> };

/**
 * The write gate as a tool sees it on `ToolContext.writeGate` (D-ARC-6). Every
 * mutation goes through `execute`; `createWriteGate` in `mcp/write-mode.ts` is
 * the implementation.
 */
export interface WriteGatePort {
  /** Preview or perform one write, per the tier/mode/plan gating. */
  execute<T = unknown>(action: WriteAction<T>): Promise<WriteOutcome<T>>;
}
