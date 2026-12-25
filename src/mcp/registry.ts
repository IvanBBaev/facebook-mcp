// Tool registry: resolve the active tool set from settings (task F11, C5).
//
// `createRegistry` takes the INJECTED `PackageSpec[]` (I1 aggregates the real
// tool packages) plus resolved {@link Settings} and produces the final, ordered
// `ToolSpec[]` the MCP server registers, with each spec's `package` field
// stamped from its owning package. Selection policy:
//
//   1. `settings.toolPackages === undefined` ⇒ the default profile expansion
//      (`packages.ts` DEFAULT_PROFILE); otherwise the explicit list is expanded
//      (profiles + packages, one namespace) — unknown names throw (CC-CFG-3).
//   2. `FB_PACKAGES_DENY` removes whole packages; `core` is always-on and is
//      re-added AFTER deny, so it can never be dropped.
//   3. `FB_PACKAGES_READONLY` drops every write-tier tool from the named
//      packages (read-only posture for unattended untrusted-content ingestion —
//      doc 05 §6). Deny wins over readonly (a denied package contributes nothing).
//
// A deprecated name (`ToolSpec.aliases`, C06) follows its tool through all three
// steps: it is available exactly when the tool is, and it resolves to the tool's
// own spec, so nothing downstream can treat the two names differently.
//
// No runtime Zod here — the registry only ever sees `ToolSpec.inputSchema` as an
// opaque `ZodTypeAny` (Arch nit: Zod is quarantined to `define.ts` and `aliases.ts`).

import type {
  PackageName,
  PackageSpec,
  Settings,
  ToolSpec,
  WriteMode,
} from '../core/index.js';
import { aliasListing } from './aliases.js';
import {
  DEFAULT_PROFILE_PACKAGES,
  expandSelection,
  sortByCanonical,
} from './packages.js';

/** Both spellings: the operator may have set either one. */
const DENY_SETTING = 'FB_TOOL_PACKAGES_DENY (formerly FB_PACKAGES_DENY)';
const READONLY_SETTING = 'FB_TOOL_PACKAGES_READONLY (formerly FB_PACKAGES_READONLY)';

/** The `core` package is always enabled (doc 06 "Package `core` (always on)"). */
const ALWAYS_ON: PackageName = 'core';

/** Thrown for a wiring fault: a selected package is missing, or a name collides. */
export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryError';
    Object.setPrototypeOf(this, RegistryError.prototype);
  }
}

/** Every name a tool answers to: its own, then its aliases. */
function namesOf(tool: ToolSpec): readonly string[] {
  return [tool.name, ...(tool.aliases ?? [])];
}

/** The resolved tool set plus by-name lookup. */
export interface ToolRegistry {
  /** Final, ordered specs (canonical package order; each `package` stamped). */
  readonly tools: readonly ToolSpec[];
  /** What `tools/list` advertises: {@link tools}, then one entry per alias. */
  readonly listing: readonly ToolSpec[];
  /** The aliases of the resolved tools, each with the canonical name it runs. */
  readonly aliases: ReadonlyMap<string, string>;
  /**
   * Every injected name, alias or not, that the configuration leaves out, with the
   * setting responsible (ARC-13). Such a name is not a typo: "unknown tool" would
   * send the model hunting for a spelling, while the fix is an operator's setting.
   */
  readonly disabled: ReadonlyMap<string, string>;
  /** Resolved package names, canonical order (informational / doctor). */
  readonly packageNames: readonly PackageName[];
  /**
   * Look a tool up by its name or an alias; `undefined` if not in the resolved set.
   * An alias returns the canonical spec: use `spec.name`, never the requested name.
   */
  get(name: string): ToolSpec | undefined;
  /** Whether `name` is a tool in the resolved set, or an alias of one. */
  has(name: string): boolean;
  /**
   * The write mode that governs `name` — see {@link effectiveWriteMode} for how
   * `PackageSpec.writeModeDefault` and `settings.writeMode` combine. An unknown
   * tool falls back to `settings.writeMode`; that arm is unreachable through the
   * bootstrap, which resolves the spec first and errors on a name it does not
   * have. The bootstrap builds one {@link WriteGate} per distinct result.
   */
  writeModeFor(name: string): WriteMode;
}

/**
 * Fold a package's declared default into the operator's `FB_WRITE_MODE`.
 *
 * Two claims have to hold at once, and which one applies turns on whether the
 * operator actually SET the variable:
 *
 * - `FB_WRITE_MODE` is a global kill switch. An operator who typed it has spoken
 *   about every package, so it wins outright — `FB_WRITE_MODE=plan` forces plan
 *   even on `moderation`, which ships `'apply'`.
 * - A package default is what governs an operator who said nothing. That is the
 *   whole point of `moderation`'s `writeModeDefault: 'apply'` (A6 / UX #6):
 *   hiding a comment is reversible, high-volume work that must not stack a plan
 *   preview on every call. Folding it into the compiled-in default with a
 *   most-restrictive rule would make the declaration permanently inert, since a
 *   package default of `'apply'` can only ever loosen.
 *
 * Loosening is bounded by design: the `irreversible` and `spend` tiers ignore the
 * write mode entirely (C4) and still demand an explicit `apply` plus a `plan_id`
 * plus out-of-band confirmation. What a package default can reach is exactly the
 * `reversible` tier.
 */
export function effectiveWriteMode(
  globalMode: WriteMode,
  packageDefault: WriteMode | undefined,
  globalExplicit = false,
): WriteMode {
  if (globalExplicit) return globalMode;
  return packageDefault ?? globalMode;
}

/**
 * Resolve the active tool set from the injected packages and settings.
 *
 * @param packages The available packages (injected by I1; never the real tool
 *   modules imported here — that would violate the `mcp -> tools` layer rule).
 * @param settings Resolved {@link Settings}; reads `toolPackages`, `packagesDeny`,
 *   `packagesReadonly`.
 * @throws PackageSelectionError if any selection/deny/readonly token is unknown.
 * @throws RegistryError on duplicate package names, a selected-but-unregistered
 *   package, or a duplicate tool name or alias across the injected packages
 *   (selected or not — the check is config-blind).
 */
export function createRegistry(
  packages: readonly PackageSpec[],
  settings: Settings,
): ToolRegistry {
  // Index the injected packages; a duplicate name is a wiring fault.
  //
  // Tool names are claimed here, across EVERY injected package, before any
  // selection, deny or read-only drop. A duplicate tool name is a packaging
  // fault, and a packaging fault has to fail identically in every deployment —
  // not only in the ones whose config keeps both twins alive. Checked over the
  // resolved set only, a collision with `ads` (off by default) boots a default
  // install clean and passes `doctor`, then crashes the first deployment that
  // enables `ads`; one twin named in FB_PACKAGES_DENY or FB_PACKAGES_READONLY
  // hides it the same way.
  const specByName = new Map<string, PackageSpec>();
  const claimedBy = new Map<string, string>();
  for (const pkg of packages) {
    if (specByName.has(pkg.name)) {
      throw new RegistryError(
        `duplicate package name '${pkg.name}' in injected packages.`,
      );
    }
    specByName.set(pkg.name, pkg);
    for (const tool of pkg.tools) {
      for (const name of namesOf(tool)) {
        const owner = claimedBy.get(name);
        if (owner !== undefined) {
          const role = name === tool.name ? '' : `, here as an alias of '${tool.name}'`;
          throw new RegistryError(
            `duplicate tool name '${name}' (packages '${owner}' and '${pkg.name}'${role}).`,
          );
        }
        claimedBy.set(name, pkg.name);
      }
    }
  }

  // 1. Base selection: default profile, or the explicit list (unknown ⇒ throws).
  const selectedRaw =
    settings.toolPackages === undefined
      ? [...DEFAULT_PROFILE_PACKAGES]
      : expandSelection(settings.toolPackages, 'FB_TOOL_PACKAGES');

  // 2. Deny (unknown deny names also throw), then force `core` back on.
  const denied = new Set<PackageName>(
    expandSelection(settings.packagesDeny, DENY_SETTING),
  );
  const selected = new Set<PackageName>();
  for (const name of selectedRaw) {
    if (!denied.has(name)) {
      selected.add(name);
    }
  }
  selected.add(ALWAYS_ON); // always-on: survives deny.

  // 3. Read-only packages: their write-tier tools are dropped.
  const readOnly = new Set<PackageName>(
    expandSelection(settings.packagesReadonly, READONLY_SETTING),
  );

  const tools: ToolSpec[] = [];
  const aliasListings: ToolSpec[] = [];
  const aliases = new Map<string, string>();
  const byToolName = new Map<string, ToolSpec>();
  const writeModeByToolName = new Map<string, WriteMode>();
  const packageNames: PackageName[] = [];

  for (const name of sortByCanonical(selected)) {
    const pkg = specByName.get(name);
    if (pkg === undefined) {
      throw new RegistryError(
        `package '${name}' is selected but not registered; injected packages: ` +
          `${[...specByName.keys()].join(', ') || '(none)'}.`,
      );
    }
    packageNames.push(name);
    const dropWrites = readOnly.has(name);
    // Constant per package, so it is resolved once rather than per tool.
    const packageWriteMode = effectiveWriteMode(
      settings.writeMode,
      pkg.writeModeDefault,
      settings.writeModeExplicit === true,
    );
    for (const tool of pkg.tools) {
      // A read-only package keeps a tool only when BOTH of the spec's
      // independent read-only signals say so. `defineTool` cross-checks them at
      // authoring time, but the registry does not consume `defineTool` — it
      // consumes an INJECTED `PackageSpec[]` that it never re-validates. A write
      // tool that lost its `writeTier` (added later, copy-pasted off a read
      // tool, hand-built) still announces `readOnlyHint:false` to the client and
      // still mutates. Keyed on `writeTier` alone, FB_PACKAGES_READONLY fails
      // OPEN on exactly that fault: the operator asked for a deployment that
      // cannot write and gets a mutating tool served. A containment control has
      // to drop on the UNION of the signals — a missing field may cost a tool,
      // never the guarantee.
      const declaresWrite =
        tool.writeTier !== undefined || tool.annotations.readOnlyHint !== true;
      if (dropWrites && declaresWrite) {
        continue;
      }
      const stamped: ToolSpec = { ...tool, package: pkg.name };
      for (const callable of namesOf(stamped)) {
        byToolName.set(callable, stamped);
        writeModeByToolName.set(callable, packageWriteMode);
      }
      for (const alias of stamped.aliases ?? []) {
        aliases.set(alias, stamped.name);
        aliasListings.push(aliasListing(stamped, alias));
      }
      tools.push(stamped);
    }
  }

  const disabled = new Map<string, string>();
  for (const pkg of packages) {
    const reason = packageNames.some((loaded) => loaded === pkg.name)
      ? `${READONLY_SETTING} drops the write tools of package '${pkg.name}'`
      : `package '${pkg.name}' is not loaded (FB_TOOL_PACKAGES does not select it, or ${DENY_SETTING} removes it)`;
    for (const name of pkg.tools.flatMap(namesOf)) {
      if (!byToolName.has(name)) disabled.set(name, reason);
    }
  }

  return {
    tools,
    listing: [...tools, ...aliasListings],
    aliases,
    disabled,
    packageNames,
    get: (name) => byToolName.get(name),
    has: (name) => byToolName.has(name),
    writeModeFor: (name) => writeModeByToolName.get(name) ?? settings.writeMode,
  };
}
