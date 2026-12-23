// Public contract surface barrel for the `mcp` layer (tasks F11–F15).
//
// Re-exports the MCP-facing building blocks: the `defineTool` authoring helper,
// the package manifest + profile expansion, the tool registry, the result
// shaper, and the tainted-UGC / out-of-band confirmation seam. The `tools`
// layer and the server bootstrap import from `../mcp/index.js`. This barrel is
// owned by the integrator (task I1); vertical tasks add their export lines here
// as their modules land.

// F11 — defineTool authoring helper + package manifest + tool registry (C5).
export * from './define.js';
export { canonicalArguments, type CanonicalArguments } from './aliases.js';
export * from './packages.js';
export * from './registry.js';

// F12 — MCP result shaper: recursive token/paging strip, structure-aware
// truncation, server-owned envelope shaping (C3/CC-MCP-4/CC-MCP-7).
export * from './result.js';

// F13 — tiered plan-and-apply write gating + non-blocking rotating journal (C4).
export {
  createWriteGate,
  authorize,
  computeDivergence,
  WriteGateError,
  PLAN_IN_PROGRESS_MESSAGE,
  PLAN_TTL_MS,
  TAINT_LATCH_WARNING,
  type WriteGate,
  type WriteGateDeps,
  APPLIED_VERDICT,
  REFUSED_VERDICT,
  ATTEMPTED_VERDICT,
  type WriteAction,
  type WriteOutcome,
  type WriteResultVerdict,
  type GateDecision,
  type AuthorizeInput,
  type WriteGateErrorCode,
} from './write-mode.js';
export {
  createJournal,
  rotatedJournalPath,
  JOURNAL_MAX_BYTES,
  type JournalDeps,
} from './journal.js';
export {
  createActivityStateStore,
  ACTIVITY_STATE_VERSION,
  type ActivityStateDeps,
} from './activity-state.js';

// F14 — stdio + Streamable HTTP transports (stdout purity, loopback fail-closed) (C12).
export {
  startTransport,
  type ConnectableServer,
  type TransportDeps,
  type TransportHandle,
  type TransportAddress,
} from './transport.js';

// F15 — tainted-UGC envelope + out-of-band confirmation seam (B1).
export * from './taint.js';
export * from './confirm.js';

// F16 — pre-flight doctor diagnostic (permission × package usability matrix).
export * from './doctor.js';

// R05 — guided `setup-token` onboarding (classify → exchange → Page → env file).
export * from './setup-token.js';

// v2 insights F5 — local file exports (CSV/JSON, atomic, no overwrite).
export * from './export-file.js';
