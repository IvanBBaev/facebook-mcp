# 05 — Parallel task breakdown (v3 dispatch board)

Written 2026-10-28. This splits the road from 0.8 to 3.0 ([doc 04](04-roadmap-and-risks.md))
into tasks that run **in separate branches at the same time without touching the same files**.
Each task has:

- a stable ID;
- an exclusive file set;
- explicit dependencies;
- a definition of done.

It follows the format of the v1 board ([../11-parallel-task-breakdown.md](../11-parallel-task-breakdown.md)).
Waves order *development*. Phase gates in doc 04 order *releases*.

## 1. Coordination rules (binding for every task)

1. **One task = one branch = one worktree.**
   - Branch: `task/<id>-<slug>`, e.g. `task/c01-error-envelope`.
   - Worktree: `git worktree add ~/Development/_branches/facebook-mcp-<id> -b task/<id>-<slug>`.
   - Never inside `~/Development` directly, never `../`.
   - When merged: `git worktree remove` it and `git branch -d` the branch in the same session.
   - A branch lives for at most one wave.
2. **Exclusive file ownership.** A task edits only the files in its *Owns* column (including
   their colocated `*.test.ts`). It may create new files only under the paths it owns. It
   reads anything.
   - Needs a change in a file it does not own → stop and file a request with the owner (§6).
     Never edit the file "just a little".
3. **Integration-only files.** These files belong only to I-tasks:

   | File | Why it is shared |
   |---|---|
   | `package.json`, `package-lock.json` | dependencies, scripts, engines, `exports` |
   | `src/index.ts` → after I01: `src/server/*` | bootstrap, wiring |
   | `src/tools/index.ts` | package barrel (one `export` line per package) |
   | `src/mcp/packages.ts` | profiles |
   | `src/core/types/packages.ts` (`PACKAGE_NAMES`, `PackageSpec`; split out of `src/core/types.ts` by X08) | package contract |
   | `eslint.config.js`, `tsconfig*.json`, `.prettierrc*` | gate config |
   | `.github/workflows/*`, `.nvmrc` | CI, runtime |
   | `scripts/metadata.config.mjs`, `src/metadata.test.ts` | version and metadata source of truth |
   | `CHANGELOG.md` | folded from fragments at release time |

   Before a release, the I-task that cuts it changes only the version in `scripts/metadata.config.mjs`.
4. **Generated files are never hand-merged.** These files are regenerated, not merged:
   - the README tool tables;
   - `manifest.json`, `server.json`, `.env.example`;
   - [../06-tool-catalog.md](../06-tool-catalog.md) where it is generated.

   On a conflict, take either side, run `npm run metadata`, and commit the regenerated output.
5. **Expand → migrate → contract.** A cross-cutting change never edits every caller in one branch.
   1. **Expand.** A C-task (contract) adds the new helper, type or schema in files it owns, with
      tests. It does not migrate callers. After merge, its exported API is **frozen** for the wave.
   2. **Migrate.** One L-task per lane adopts the contract in that lane's own files. The lanes
      run in parallel.
   3. **Contract.** A later task removes the old helper, once the lanes have merged and nothing
      uses it any more.
6. **Facade rule for splits.** A file split into a directory keeps its old path as a thin
   re-export facade. For example, `src/tools/posts.ts` becomes
   `export * from './posts/index.js'`. Then `src/tools/index.ts` and every importer stay
   unchanged, and splits never conflict with the wiring.
7. **Cross-lane imports are read-only.** Some lanes import from others:
   - `messages` imports `activity` and `labels`;
   - `saved-replies` is imported by `messages` and `moderation`;
   - `report` imports `insights`;
   - `ads-create` and `ads-shared` import `ads`.

   An exported symbol used by another lane is frozen during the wave. If it must change, add a
   new export and leave the old one; the owning lane's next task removes it.

   The list above is not complete: the Architect review of 2026-10-29 (ARC-01) counted about 16
   cross-lane edges in the import graph, and media upload (`media-photos.ts`) is shared by three
   lanes. The `lane-graph.json` gate (R14) makes the real edge list explicit, and the shared
   media-source code is in the C-owned `src/api/media-source.ts` (C07).
8. **Fragments instead of shared lists** (introduced by I00):
   - **CHANGELOG:** each task writes `changes/unreleased/<task-id>.md`. The release I-task folds
     them into `CHANGELOG.md` and deletes them.
   - **Annotations:** the frozen `ANNOTATION_MANIFEST` in `src/mcp/annotations.test.ts` becomes
     one fragment per package, `src/mcp/annotations/<pkg>.ts`, owned by that package's lane.
     The test only concatenates them.
9. **Only I-tasks change dependencies, the Node version or the CI.** A task that needs a new
   dependency asks for it (§6). No task adds a dependency inside its own branch.
10. **Feature freeze from wave 0 to the 0.9 tag** (the contract release, formerly "1.0"; see
    V3-D13). New tools wait for wave 5 (A-tasks). Bug fixes are allowed in the lane that owns the
    file; R01 and R02 (0.8.1) are such fixes.
11. **Commit and push.** Commit on the task branch when the definition of done is green. Merge
    into `main` happens through the integrator (§5). Nothing is pushed unless the owner asks.

## 2. Definition of done (every task)

- [ ] `npm run check` green in the task worktree:
  - guard
  - typecheck
  - lint (layers `core ← api ← mcp ← { tools, cli } ← server`)
  - format
  - build
  - tests
- [ ] `npm run metadata:check` green (if it fails only on generated files, run `npm run metadata`).
- [ ] Colocated tests for every new or changed behaviour. Coverage is not lowered: compare
  `npm run check` gates it with the per-file ratchet against `scripts/coverage-baseline.json`
  (R11, D-QA-2); record a gain with `npm run coverage:ratchet -- --write`.
- [ ] Docs tasks (type D, §12): every link resolves and no statement claims more verification
  than [`docs/verification.md`](../../verification.md) records.
- [ ] Only files from the *Owns* column are changed: `git diff --name-only main...` ⊆ the
  ownership set plus the task's CHANGELOG fragment.
- [ ] Facade paths unchanged; no import path of another lane broken.
- [ ] `changes/unreleased/<task-id>.md` present (from wave 1 on), plus the annotation fragment
  if a tool's annotations changed.
- [ ] Staged diff checked for secrets (tokens, app secrets, `.env*`). If one is found, stop and
  report; never commit it.
- [ ] No harness files (`CLAUDE.md`, `WORKLOG.md`, `.claude/`, `docs/ai/`) in the diff.
- [ ] Rebased on the current `main` just before merge; the gate is green again after the rebase.

## 3. Lanes (file ownership by package)

A **lane** is the set of files of one tool package plus its API module(s). The L-tasks of a wave
are one per lane, and they never overlap.

| Lane | Tool files (`src/tools/`) | API files (`src/api/`) | Other owned files |
|---|---|---|---|
| `core` | `core.ts` | — | `src/mcp/annotations/core.ts` |
| `reader` | `reader.ts`, `activity.ts` | `posts-read.ts`, `activity.ts` | `src/mcp/annotations/reader.ts` |
| `posts` | `posts.ts` (facade), `posts/*` | `posts-write.ts`, `media-photos.ts`, `media-video.ts`, `media-reels.ts`, `albums.ts`, `stories.ts` | `src/mcp/annotations/posts.ts` |
| `insights` | `insights.ts`, `report.ts`, `insights-export.ts` | `insights.ts`, `insights-batch.ts`, `page-report.ts` | `src/mcp/annotations/insights.ts` |
| `moderation` | `moderation.ts` (facade), `moderation/*`, `moderation-settings.ts`, `saved-replies.ts` | `comments.ts`, `comment-triage.ts`, `page-settings.ts` | `src/core/saved-replies.ts`, `src/mcp/annotations/moderation.ts` |
| `messages` | `messages.ts`, `labels.ts`, `message-attachment.ts` | `messaging.ts`, `labels.ts` | `src/mcp/annotations/messages.ts` |
| `ads` | `ads.ts` (facade), `ads/*`, `ads-create.ts`, `ads-shared.ts` | `ads-*.ts` (all ten) | `src/mcp/annotations/ads.ts` |
| `page-admin` | `page-admin.ts` | `page-profile.ts` | `src/mcp/annotations/page-admin.ts` |

Lanes do **not** own these. Only C, P, X or I tasks change them, each named in its row:

- `src/tools/shared.ts`, `src/api/shared.ts`;
- every other file in `src/core/` and `src/mcp/`;
- `src/testing/`, `src/core/fakes/`;
- the root `*.test.ts` harnesses.

After X03 splits the doctor, each `src/mcp/doctor/<lane>.ts` probe file belongs to its lane.

Lanes `core` and `page-admin` are small, so one session may take both in the same wave. They
stay separate branches.

## 4. Waves

Sizes: **S** = a focused session, **M** = a full session, **L** = a large session (split on the fly).
*Depends* lists task IDs that must be merged into `main` first.

### Wave A — ship 0.8.0 (now)

| ID | Task | Owns | Depends | Size |
|---|---|---|---|---|
| U-A1 | Owner: approve push of the 42 commits and the 0.8.0 release; decide V3-D1 and V3-D11 | — | — | S |
| I-A1 | Land PR #41 per v2 D7 (additive half; credit the author) | the PR's files, rebased | U-A1 | S |
| I-A2 | Release 0.8.0: version in `scripts/metadata.config.mjs`, `npm run metadata`, CHANGELOG section, tag | integration files | I-A1 | S |
| U-A2 | Owner: listings (PulseMCP, Smithery, mcp.so, GitHub MCP registry), Claude plugin submission, announcement per `launch-marketing` | — | I-A2 | S |

### Wave 0 — enablers (no behaviour change; all parallel)

None of these changes behaviour. Each keeps `tools/list` byte-identical. Prove it with a
before/after snapshot of `tools/list` in the PR description.

| ID | Task | Owns | Depends | Size |
|---|---|---|---|---|
| I00 | Fragments: create `changes/unreleased/` with a README; split `ANNOTATION_MANIFEST` into `src/mcp/annotations/<pkg>.ts` fragments plus a loader; release-script step that folds fragments | `src/mcp/annotations.test.ts`, `src/mcp/annotations/*`, `changes/`, `scripts/` (new fold script only) | I-A2 | M |
| I01 | Split `src/index.ts` into `src/server/{bootstrap,errors,schema,elicitation,handlers}.ts`; `src/index.ts` becomes the entry facade; add the `server` zone to the ESLint layer map | `src/index.ts`, `src/index.test.ts`, `src/server/*`, `eslint.config.js` | I-A2 | L |
| X01 | Split `src/tools/posts.ts` (2,640 lines) into `src/tools/posts/{publish,lifecycle,media,queue,index}.ts` behind a facade | `src/tools/posts.ts`, `posts.test.ts`, `src/tools/posts/*` | I-A2 | M |
| X02 | Split `src/tools/moderation.ts` (2,447) into `src/tools/moderation/{comments,visibility,replies,blocking,index}.ts` behind a facade | `src/tools/moderation.ts`, `moderation.test.ts`, `src/tools/moderation/*` | I-A2 | M |
| X03 | Split `src/mcp/doctor.ts` (2,424) into `src/mcp/doctor/{index,runner,<lane>}.ts`, one probe file per lane | `src/mcp/doctor.ts`, `doctor.test.ts`, `src/mcp/doctor/*` | I-A2 | M |
| X04 | Split `src/tools/ads.ts` (1,709) into `src/tools/ads/{read,insights,control,index}.ts` behind a facade | `src/tools/ads.ts`, `ads.test.ts`, `src/tools/ads/*` | I-A2 | M |
| X05 | Move `src/mcp/setup-token.ts` (CLI) to `src/cli/setup-token/*`; keep a facade in `src/mcp/` | `src/mcp/setup-token.ts`, its test, `src/cli/*` | I-A2 | M |
| X06 | Extract the shared upload state machine from `media-{photos,video,reels}.ts` into a new `src/api/upload-session.ts`. **Expand only**: the media files stay as they are | `src/api/upload-session.ts` (+ test) | I-A2 | M |
| X07 | Narrow the `src/core/index.ts` barrel: add explicit named exports; mark the wildcard ones deprecated. No importer edits | `src/core/index.ts` | I-A2 | S |

Merge order inside the wave does not matter, except: I01 last, because it touches
`eslint.config.js`. If a new `src/cli` or `src/server` zone needs an ESLint entry, I01 adds both.

### Wave 1 — contracts (expand only; all parallel)

Each C-task adds a contract with tests and migrates **no** lane file. The doc it writes is the
lanes' spec.

| ID | Task | Owns | Depends | Size |
|---|---|---|---|---|
| C01 | **Unified error envelope.** One `ErrorResult` shape with a typed `code`; `graphErrorFields` keeps its signature but returns the new shape; catalogue in `docs/error-catalog.md` | `src/mcp/result.ts`, `src/server/errors.ts`, `src/tools/shared.ts` (error helpers only), `docs/error-catalog.md` | I01 | M |
| C02 | **List contract.** Helpers for pagination (omit `nextCursor` when done), `fields` as `string[]` (CSV accepted and flagged deprecated), `notes[]` builder | `src/tools/shared.ts` (list helpers section), `src/api/shared.ts` | I-A2 | M |
| C03 | **`outputSchema` builder.** Write-preview envelope schema (v2 D6) plus a helper for read tools to declare one | `src/mcp/define.ts`, `src/mcp/result.ts` (schema exports only) | C01 | M |
| C04 | **Settings collapse.** New env and token names with old names as aliases plus a deprecation note in `doctor` | `src/core/settings.ts`, `src/core/config.ts`, `src/mcp/doctor/runner.ts` | X03 | M |
| C05 | **Stable insights schema.** Server-owned metric map (`views`, `viewers`, `engagements`, `follows`, …) with `source_metric` and `status` | new `src/api/insights-schema.ts` (+ test), `docs/insights-schema.md` | I-A2 | M |
| C06 | **Tool aliases.** A tool definition may declare `aliases: string[]`; the registry lists each alias with a deprecated description and routes it to the same handler | `src/mcp/registry.ts`, `src/mcp/define.ts` (alias field only) | C03 | S |

`src/tools/shared.ts` is split between C01 and C02 by section. To avoid a conflict, C02 puts its
helpers in a new `src/tools/shared/list.ts` and re-exports it from `shared.ts` with one line.
C02 merges after C01.

An earlier uncommitted C01 attempt (2026-10-29, base `11e3d87`) is kept in `~/Development/_temp/branch-backups/20261030-0118/facebook-mcp-c01.uncommitted.patch` plus `facebook-mcp-c01.untracked.tgz`; it applied cleanly to `main` on 2026-11-06 and may save work. C02 and C04 were redone on 2026-11-07, so their backups are superseded.

`src/mcp/define.ts` is shared by C03 and C06, so C06 depends on C03.

### Wave 2 — lane adoption (one L-task per lane; all lanes parallel)

Every lane task does the same checklist, only in its own files:

1. Adopt C01: return the unified error envelope.
2. Adopt C02:
   - `fields` arrays;
   - pagination;
   - `notes[]` (keep `note` emitted and deprecated);
   - typed results for Meta-side refusals that hit this lane.
3. Adopt C03: `outputSchema` on every read tool of the lane, and the envelope schema on writes.
4. Renames per V3-D5 via C06 aliases, with the annotation fragment updated.
5. Lane-specific items in the table below.

| ID | Lane | Lane-specific items | Depends | Size |
|---|---|---|---|---|
| L2.core | core | `whoami` / `usage` recorded exceptions | C01–C04, C06 | S |
| L2.reader | reader | `get_activity_since` stays `idempotentHint: false` — the earlier item was unsafe (AUX-13); adopt the list-level taint envelope from C02 | C01–C03, C06 | M |
| L2.posts | posts | `create_story` stays irreversible with `destructiveHint: true` (OD-7). The upload-session work moved to L2.posts-upload (§12) | C01–C03, C06, X01 | M |
| L2.insights | insights | Adopt C05 in every insights tool and the report; insights renames | C01–C03, C05, C06 | L |
| L2.moderation | moderation | `send_private_reply` / `set_comment_visibility` renames | C01–C03, C06, X02 | M |
| L2.messages | messages | `send_message` `destructiveHint` fix; thread-ownership refusal typed (Conversation Routing / Meta Business Agent) | C01–C03, C06 | M |
| L2.ads | ads | Explicit `advantage_audience` — **done in R01 (0.8.1)**, it already applies on v26. `ad_set` spelling; `boost_post` arg; typed refusals (breakdown enablement, ASC/AAC writes); review-round items in §12 | C01–C03, C06, X04 | L |
| L2.page-admin | page-admin | — | C01–C03, C06 | S |

Merge order: any order. Each lane rebases on `main` before merge.

Wave 2 also has a *contract* step, done by the integrator after all lanes have merged:

| ID | Task | Owns | Depends | Size |
|---|---|---|---|---|
| C01b | Remove the old error helpers and branches that the lanes no longer use | `src/tools/shared.ts`, `src/server/errors.ts` | all L2.* | S |

### Wave 3 — release 1.0.0 (integration only)

| ID | Task | Owns | Depends | Size |
|---|---|---|---|---|
| I30 | Profiles: `core` → `default` (old name accepted as alias); re-home odd read tools | `src/mcp/packages.ts`, `src/core/types.ts` | all L2.* | S |
| I31 | `exports` map in `package.json`; `npm run metadata` | `package.json` | I30 | S |
| U30 | Owner: the live gate, see the table in `scripts/smoke/README.md` | — | I31 | M |
| I32 | Fold fragments into `CHANGELOG.md` (1.0 section with a deprecations table); version 1.0.0; tag | integration files | U30 | S |

### Wave 4 — 2.0 platform (spring 2027)

P01 runs **alone, under a code freeze**: no other branch is open. It swaps the SDK and zod, so
it touches many files mechanically. After it merges, P02–P05 and the lane removals run in
parallel again.

| ID | Task | Owns | Depends | Size |
|---|---|---|---|---|
| P01 | SDK v2 + zod 4: dependency swap; drop `toJsonSchemaCompat`, the `zod/v4` bridge and `TolerantCallToolRequestSchema`; exact SDK pin; `tools/list` snapshot | **everything** (freeze) | I32 | L |
| P02 | Stateless Streamable HTTP; remove `sessionIdGenerator` | `src/mcp/transport.ts` (+ test) | P01 | M |
| P03 | MRTR / `inputRequired` confirm; `FB_CONFIRM_TOKEN` kept as fallback | `src/mcp/confirm.ts`, `src/mcp/write-mode.ts` | P01 | M |
| P04 | Dual-era config (`legacy: 'stateless'`), conformance tests for 2025-11-25 and 2026-07-28 sessions | `src/server/*`, new `src/conformance/*` | P01 | M |
| P05 | Node ≥ 24: `engines`, `.nvmrc`, CI matrix | integration files | P01 | S |
| L4.<lane> | Remove the lane's 1.x deprecations: aliases, `note`, CSV `fields`, old arg names | the lane's files | P01 | S each |
| C04b | Default `FB_CONFIRM_TOKEN_MODE` becomes `code` (V3-D19); the old env names stay until 2.0 (V3-D26) | `src/core/settings.ts`, `src/core/config.ts` | P01 | S |
| I40 | Release 2.0.0 (before 2027-04-30) | integration files | P02–P05, all L4.*, C04b | S |

### Wave 5 — 2.x additive (parallel themes; one minor per theme)

| ID | Task | Owns | Depends | Size |
|---|---|---|---|---|
| A01 | Server `instructions` | `src/server/instructions.ts` | I40 | S |
| A02 | Schema-size budget test (`all` < 110 KB) | new `src/schema-budget.test.ts` | I40 | S |
| L5.<lane> | Description and schema diet to meet A02 | the lane's files | A02 | S each |
| A03 | `facebook://reference/*` resources and 2–3 prompts (V3-D8) | new `src/mcp/resources/*`, `src/mcp/prompts/*` | I40 | M |
| A04 | Ports: `PlanStore`, `JournalSink`, `UploadSessionStore`, `TokenStore` with in-memory adapters | new `src/core/ports/*`; `src/mcp/write-mode.ts`, `src/mcp/journal.ts` | I40 | M |
| A05 | Durable uploads (V3-D6 4a): file adapter for `UploadSessionStore` | new `src/core/adapters/*`; `src/api/upload-session.ts` | A04 | M |
| A06 | Page Integrity read tool | new `src/tools/page-integrity.ts`, `src/api/page-integrity.ts` (new package; wiring by I) | I40 | M |
| A07 | Messenger reactions and `reply_to` | messages lane | I40 | M |
| A08 | Boost objective `PROFILE_AND_PAGE_ENGAGEMENT`; creative-feature opt-outs | ads lane | I40 | M |
| A09 | Ads pin bump (≈ 2027-06) | `src/api/ads-*.ts` constants and ads fixtures | I40 | M |
| A10 | Verify MCP `logging/message` vs stderr against the deprecation | `src/core/log.ts` | I40 | S |
| I5x | Wire new packages (A06), release each minor | integration files | per theme | S |

A07 and A08 occupy their lanes. No other task in the same lane runs in parallel with them.

### Wave 6 — 3.0.0 (Q4 2027 – Q1 2028; before 2028-04-30)

| ID | Task | Owns | Depends | Size |
|---|---|---|---|---|
| U60 | Owner: confirm V3-D9 and the conditional items (SDK v3, result shape, HTTP-over-stdio) | — | ~2027-09-28 spec | S |
| B01 | Modern-only: `legacy: 'reject'`, `legacyShim: false`; remove the dual-era branches | `src/server/*`, `src/conformance/*` | U60 | M |
| B02 | Drop `FB_CONFIRM_TOKEN`: elicitation / MRTR or deny | `src/mcp/confirm.ts`, `src/mcp/write-mode.ts`, `src/core/settings.ts` | U60 | S |
| L6.<lane> | Remove the lane's 2.x deprecations | the lane's files | U60 | S each |
| B03 | SDK v3 swap, if released (same freeze rule as P01) | everything (freeze) | B01 | L |
| C60 + L6r.<lane> | Result-shape redesign, if the spec ships it: contract first, then lanes | as in waves 1–2 | B03 | L |
| B04 | Node ≥ 26: `engines`, `.nvmrc`, CI | integration files | U60 | S |
| I60 | Release 3.0.0 with the migration guide | integration files, `docs/migration-3.md` | all of wave 6 | S |

## 5. Merge protocol (integrator)

1. Merge only tasks whose *Depends* are already in `main`.
2. Order inside a wave:
   1. C/X/P tasks;
   2. lane tasks (any order);
   3. contract-step tasks (C01b, C04b);
   4. I-tasks.
3. Before each merge:
   - the branch is rebased on `main`;
   - `npm run check` and `metadata:check` are green on the rebased branch;
   - `git diff --name-only main...` is within the ownership set.
4. Generated-file conflict → `npm run metadata`, commit, continue (rule 4).
5. After the merge: remove the worktree, delete the branch, tick the task in §8.
6. A wave closes when all its tasks are merged. The next wave's branches are created from
   that `main`.

## 6. Change requests across ownership

If a task needs a change in a file it does not own:

1. Stop that part of the work. Write the request in `changes/requests/<from-id>-to-<owner-id>.md`
   (file, change, reason). Commit it on the task branch.
2. The owner task (or the integrator, for integration files) makes the change in its own
   branch. If the owner task is already merged, a new S-task is opened in the same wave.
3. The requesting task continues against the new `main` after a rebase.

Typical requests:

| Need | Owner |
|---|---|
| New dependency | I-task |
| New field in `PackageSpec` | I-task (`src/core/types.ts`) |
| Change in `tools/shared.ts` | C01 / C02 |
| New fake in `src/core/fakes/` | the C-task of the wave, or an I-task |
| A symbol from another lane | the owning lane (add a new export; never edit the old one) |

## 7. Conflict hotspots

| File | Owner | How others get a change in |
|---|---|---|
| `src/index.ts` / `src/server/*` | I01, then C01 (`errors.ts`), P04, B01 | request (§6) |
| `src/tools/index.ts` | I | request; a new package gets one line |
| `src/mcp/annotations.test.ts` | I00, then fragments by lane | edit your own fragment |
| `CHANGELOG.md` | release I-tasks | write `changes/unreleased/<id>.md` |
| `src/tools/shared.ts` | C01, C02 (split into `shared/list.ts`) | request |
| `src/mcp/define.ts` | C03 → C06 | request |
| `src/mcp/doctor.ts` | X03, then per-lane probe files | edit your lane's probe file |
| `src/core/settings.ts` | C04, C04b, C09, C14, B02 | request |
| `src/mcp/write-mode.ts`, `confirm.ts`, `taint.ts` | C08, C09, C11 — one at a time, in that order | request |
| `src/api/media-photos.ts` (media-source section) | C07, then `src/api/media-source.ts` | request |
| `.github/workflows/*`, `docs/runbooks/release.md` | R15, then release I-tasks | request |
| README tool tables, `manifest.json`, `server.json`, `.env.example` | generated | `npm run metadata` |

## 8. Dependency graph

```text
Wave A   U-A1 → I-A1 → I-A2 → U-A2
         R01  R02  D08;  U-A3, U-A7, U-A8, U-A9;  D08 → U-A2a–d
                         │
Wave 1a  R10  R11  R12  R13  R14  R15  R16  R17  R18                (before C01)
                         │
Wave 0   I00  I01  X01  X02  X03  X04  X05  X06  X07     (parallel)
                │              │
Wave 1   C02  C05   C01(I01) → C03 → C06   C04(X03)       (parallel)
                │
         C07  C08 → C09 → C11  C10  C12  C13  C14                       (wave 1 additions)
         ── 0.9.0 waits for U-A2 and U-A3; L2.posts-upload for C4 (V3-D15) ──
Wave 2   L2.core  L2.reader  L2.posts  L2.insights  L2.moderation  L2.messages  L2.ads  L2.page-admin
                                                   └──────────── all ────────────┘
                                                                  → C01b
Wave 3   I30 → I31 → U30a/U30b → U31 → I32 (0.9.0)
Wave 4   P01 (no freeze) → { P03 → P02  P04  P05  P06  L4.*  C04b } → I40 (1.0.0)
Wave 5   A01  A02 → L5.*  A03  A04 → A05  A06  A07  A08  A09  A10  → I5x (1.x)
Wave 6   U60 → { B01 → B03 → C60 → L6r.*,  B02,  B04,  L6.* } → I60 (2.0.0)
```

## 9. Dispatch checklist (per wave)

- [ ] The owner decisions that block this wave are recorded in [doc 03](03-owner-decisions.md).
- [ ] The `main` and `v*` rulesets and the `release` environment are present
  (`gh api repos/IvanBBaev/facebook-mcp/rulesets`).
- [ ] Wave 2 only: A01 is merged, and the lane keeps the byte budget of V3-D20. L2.posts-upload waits
  for live check C4. U-A2 and U-A3 gate the 0.9.0 tag, not the dispatch (V3-D15, amended).
- [ ] The previous wave is fully merged, and `main` is green.
- [ ] Number of parallel tasks ≤ the V3-D11 limit.
- [ ] Each task has a worktree under `~/Development/_branches/facebook-mcp-<id>` and a branch
  `task/<id>-<slug>`.
- [ ] Each agent got the briefing (§10).
- [ ] No two open tasks share a file in *Owns* (check the tables in §3–§4).
- [ ] After the wave: every worktree removed, every task branch deleted.

## 10. Agent briefing template

Each agent (or session) gets exactly this, and nothing else is in scope:

```text
Task: <ID> — <title>                      Wave: <n>
Branch: task/<id>-<slug>
Worktree: ~/Development/_branches/facebook-mcp-<id>
Owns (only these files, plus their colocated tests): <list>
Depends (already in main): <IDs>
Contract to follow: <doc or C-task output, e.g. docs/error-catalog.md>
Lane checklist: <the wave-2/4/6 checklist items for this lane>
Out of scope: every other file. For a change elsewhere, write changes/requests/<id>-to-<owner>.md and stop that part.
Done when: §2 definition of done is green. Commit on the branch; do not merge, do not push.
```

## 11. Task status

| Wave | Tasks | Merged |
|---|---|---|
| A | U-A1, I-A1, I-A2, U-A2; R01, R02, D08, U-A7 (governance), U-A9 | U-A1, I-A1, I-A2 (2026-10-28: PR #41 recorded as merged, superseded by `c7ce5b8`; zod ^4.6.7 for GHSA-mrhx-c7xc-m3w5; 0.8.0 on npm). R01 `99ae652`, R02 `ee54de1`, D08 `1df6e1f`, `release` environment gate `8bb78c4`, U-A9 analysed (2026-10-30). U-A5 `b59e372`, D01 `26777af`, U-A9a `a2d64f3`, I-A4 `11bdadf` (2026-10-31). D03 `4dea400`, D02 `0f2d3c0`, D04 `ae1791c`, D05 `909f678` (2026-12-23: verification status page, onboarding without secrets in shell history, contributor policy and issue forms, 0.8.0 summary header); D06 (2026-12-23, `78b58fb`, `8348432`, `2e3f3bf`: `scripts/check-doc-env.mjs`, `scripts/check-links.mjs`, and twelve notes on the setting names 0.8.0 reads, to be removed when the next release is cut). Open: U-A2, U-A3, rest of U-A7 |
| 0 | I00, I01, X01–X07 | All (2026-10-29; `tools/list` byte-identical to the 0.8.0 baseline). Deferred: split `runSetupToken` in `src/cli/setup-token/flow.ts` (825 lines); adopt `src/api/upload-session.ts` in the media upload paths (L2.posts); optional `release.yml` guard against unfolded `changes/unreleased/` fragments; lane ownership of the shared `src/mcp/annotations/messages.ts` fragment (saved replies + activity); remove the `src/mcp/setup-token.ts` facade and its ESLint override; split the large test files |
| 1a | R10–R18 | R13 (2026-10-31, `4dc5fed`: `scripts/measure-schema.mjs` + `scripts/schema-budget.json`, ceilings at the measured sizes, OD-4 targets reported); R16 (2026-10-31, `fd75e1e`: fixture `_meta` provenance + provenance lint, recorder stamps recordings, `test/fixtures/README.md`); R18 (2026-11-01, `0b72dca`: overrun boundary tests at `total` / `total + 1` in `media-video.test.ts` and `media-reels.test.ts`, mutant M15 killed); R14 (2026-11-01, `20f71ec`: `scripts/fitness.mjs` + `src/fitness.test.ts`; `lane-graph.json` with 16 cross-lane edges, orphan allowlist `upload-session.ts` / `insights-schema.ts` until wave 2, 17 files on the shrinking size allowlist, 56 tool-name literals in 19 files ratcheted); R11 (2026-11-07, `34795c5`: SDK pinned to exactly 1.32.1; `scripts/build-fresh.mjs` stale-build guard, per-test timeout 120 s, `timeout-minutes: 15` on every CI job, no-backoff default clock in `http.test.ts` (M01 fails in 10 s); coverage inside `npm run check` with c8 `all: true`, thresholds 98/90/98/98 and the per-file ratchet `scripts/coverage-ratchet.mjs` over 132 files, advisory on Windows; deferred: `spawnSync` timeouts in `src/fixture-shape-diff.test.ts`); R17 (2026-11-07, `2a17a9d`: the seven test files over 2,500 lines split into 41 topic parts under ~1,100 lines each plus `src/testing/harness/<area>.ts`, verbatim moves, per-suite test counts unchanged, size allowlist down from 17 to 10 files); R12 (2026-11-08, `f279c9e`: `src/guards.manifest.test.ts` statically pins 33 guard tests by file and title — both kills of the nine single-kill invariants, M01, M09, the M15 overrun boundaries and the Security #3/#4/#7 set; `src/guards.independent.test.ts` adds the second kill for M03, M06, M07, M11, M12, M13, M14, M17 at the tool/gate layer, M16's stays in `media-video.test.ts`); R10 (2026-11-08, `82ceb4e`: `test/contract/` goldens of `tools/list` for the default and `all` package sets plus 14 `tools/call` results — one read per package, write previews, refusal, ambiguous write, Graph failure, invalid input, CSV export; `src/contract/` compares over the real server, `UPDATE_CONTRACT=1` regenerates and is refused under `CI`; `baseline-0.8.0/` freezes the 0.8.0 `tools/list`); R15 (2026-12-23, `42173a3`: release rail publishes over OIDC only, no `NPM_TOKEN` fallback; `scripts/release-rail.mjs` refuses a tag whose commit is not on `main`, has no green `ci.yml` run or still has unreleased fragments; plugin and marketplace pinned to the release version; Dependabot grouping; resume mode repaired; runbook recovery plan. Unproven until a real release. Open: owner steps of U-A7 before the next tag; CI on `main` is red since 2026-11-07 and now blocks a release) |
| 1 | C01–C06, C07–C14, X08–X11 | C05 (2026-10-29, `2c8d8bd`); C02 + ext. (2026-11-07, `4b8aa0d` QA-13 parsePage tests, `5cbe4fb`: `src/tools/shared/list.ts` — `listPaging` omits `nextCursor` at the end, `notes[]` beside the deprecated joined `note`, `fieldsArg` `string[]` with the CSV string deprecated, OD-3 window helpers, OD-5 `taintedList`; expand only. Open: OD-5 Security co-sign before lanes adopt `taintedList`; truncation-safe paging requested from C01 in `changes/requests/c02-to-c01.md`; merged before C01); C04 + ext. (2026-11-07, `606dc04`: `FB_TOOL_PACKAGES_DENY` / `FB_TOOL_PACKAGES_READONLY` / `FB_HTTP_BEARER` with the old names as deprecated aliases (`deprecated-setting` warning, shown by the doctor; differing values = `setting-alias-conflict` error), `multiple-tokens` warning (CC-AUTH-9), SEC-04 `adsSpendCeilingProblem` contract, DX-12 docs + README migration note; edited integration-only `scripts/metadata.config.mjs` to add the env stanzas. Open: SEC-05 (`FB_APP_SECRET` required unless `FB_ALLOW_NO_APPSECRET=1`) and the barrel export for L2.ads requested in `changes/requests/c04-to-integrator.md`); X08 (2026-11-07, `acdc76f`: `src/core/types.ts` split verbatim into `src/core/types/{runtime,settings,graph,tool,packages,write,stores}.ts` + barrel, the old path a thin facade, no importer edits, exported names unchanged); C13 (2026-11-07, `fff1457`: `src/core/json.ts` — `isRecord`, `asRecord`, `asArray`, `numOr`, `intOr`, `strOr`, `parseJsonSafe`, pure and non-coercing; expand only, allowlisted as a fitness orphan until the L2.* lanes replace their local copies (ARC-08)); X09 (2026-11-07, `b4e6ee1`: `src/api/insights.ts` split verbatim into `src/api/insights/{limits,notes,deprecations,model,reshape,window,followers,read}.ts` + explicit barrel, the old path a thin facade, no importer edits, exported names unchanged; `src/api/insights/*` mapped to the insights lane, `insights.ts` off the file-size allowlist); X11 (2026-11-08, `2d0c530`: `src/api/ads-read.ts` split verbatim into `src/api/ads-read/{levels,account-id,effective-status,normalize,model,listings,account,insights,report-run}.ts` + explicit barrel, the old path a thin facade, no importer edits, exported names unchanged; `src/api/ads-read/*` mapped to the ads lane, `ads-read.ts` off the file-size allowlist); C14 (2026-11-08, `38b987a`: write-journal retention (LEG-02 parts 2–3) — `FB_JOURNAL_RETENTION_DAYS` (default 90, `0` = no age limit) in `core/config.ts` + `settings.ts`; `src/mcp/journal.ts` drops expired entries at the first append, daily and after rotation, under the rotation lock — the live file is rotated, never rewritten, and only the retained generation is trimmed; a failed pass is a stderr note; `PRIVACY.md` retention row updated, env tables regenerated); C11 (2026-11-08, `e3ee55d`: single tier declaration (QA-07, D-QA-4) — `defineTool` wraps the write gate of every tool that declares a `writeTier` (`bindDeclaredTier` in `src/mcp/write-mode.ts`), so a per-call tier from a lower gate class or above the declared worst case fails with `tier_mismatch` before anything is planned; a registry-wide test asserts every write tool is bound; tool surface unchanged. Taken ahead of C08 → C09 with neither claimed — they rebase onto it); C12 (2026-11-08, `254df10`: `destructiveHint` derivation (AUX-04) — `deriveDestructiveHint` in `src/mcp/annotations/index.ts`: destructive = tier `irreversible`/`spend` or the tool overwrites existing state (`OVERWRITES_EXISTING_STATE`); every manifest row must follow it, carry a reasoned override (`duplicate_ad_object`: additive PAUSED copy) or sit in the ratcheted `PENDING_DESTRUCTIVE_FIXES` list owned by its lane (L2.ads `boost_post`; L2.posts `create_story`; L2.moderation `edit_comment`, `set_moderation_settings`; L2.messages `send_message`, `save_reply`, `delete_saved_reply`; L2.page-admin `update_page_profile`); `tools/list` unchanged. Open: `facebook_usage` `openWorldHint` (L2.core) is outside the derivation); C08 (2026-11-08, `2130249`: outbound taint latch + secret refusal (SEC-01, SEC-06) — `createTaintLatch`/`carriesTaint` in `src/mcp/taint.ts`, set by the first tool result carrying an untrusted-content envelope and observed in `buildServer` (one latch per server, never reset); `WriteAction.outbound` + `WriteGateDeps.sessionTainted` in `src/mcp/write-mode.ts`: once tainted, an outbound write is plan-bound and OOB-confirmed whatever its tier (missing/throwing hook = tainted); `Redactor.containsSecret` (registered values in every wire form + `EAA…`/app-token shapes, no bare hex) and `executeWrite` refuses with `secret_in_payload` before plan or apply. Expand only: no tool sets `outbound` yet — wave-2 lanes opt in and spread `confirmableWriteArgs`. Open: latch scope per process vs per HTTP session; over-latching on quoted markers (see `changes/unreleased/c08.md`)); C07 (2026-12-23, `c547989`: `src/api/media-source.ts` — the shared local-path, URL and hashing guards moved verbatim out of `media-photos.ts`, which re-exports them; exported names unchanged. Open: wave-2 lanes import it directly; `media-video.ts` / `media-reels.ts` near-duplicates stay for L2.posts-upload); C01 + ext. (2026-12-23, `857cc68`, `08a2e5a`: `ErrorResult` with a string `code` (BREAKING) and Graph's number in `graphCode`; codes for invalid and unknown arguments and unknown or disabled tools, with `didYouMean`; truncation-safe paging (AUX-02); 190/452 and 190/458 rows. `graphErrorFields` keeps the old shape, deprecated, because `facebook_whoami` advertises it: lanes adopt `graphErrorResult`. Open: META-13 waits for live check D4); C09 (2026-12-23, `3740387`: `FB_CONFIRM_TOKEN_MODE=code` — a one-time HMAC code per plan from `facebook-mcp confirm <plan_id>`; the static token stays the default and is deprecated. Open: owner decision on the 1.0 default; the L2.posts `confirmation_denied` hint); C03 + ext. (2026-12-23, `61cc4f7`: `writeResultSchema`, `listResultSchema`, `readResultSchema`, `taintedSchema`, `errorResultSchema` in `src/mcp/define.ts`; `defineTool` mirrors the shaped text into `structuredContent`; overflow policy in `src/mcp/result.ts` (ARC-14); `WriteAction.evidence` (SEC-03) redacted, escaped, stored with the plan and covered by the per-plan code. Expand only. Open: `FB_CONFIRM_REQUIRE` has no owner; owner decision on which write tools declare the 896-byte envelope; `write-mode.ts` is at its size limit); C10 (2026-12-23, `07d6221`: `src/core/tool-names.ts`, 33 names; `error-matrix.ts` and `http.ts` migrated, literals 58 → 32; error results never point at a tool the deployment leaves out. Open: literals in `core/auth.ts` and `core/errors.ts` have no owner); X10 (2026-12-23, `fd3f5bf`: `media-video.ts` and `media-reels.ts` split verbatim into directories behind facades, exports unchanged); integration follow-ups I02 (`6c95c92`: open C02, C04, C09 and R15 requests closed) and I03 (`33c21bc`: `cross-spawn`, `hono`, `@hono/node-server` past published advisories); C06 + ext. (2026-12-23, `ea2c1aa`: `src/mcp/aliases.ts` — deprecated tool and argument names resolve to the canonical spec before the gate, journal and log; `logFields` validated against the arguments (ARC-10); disabled names in the registry (ARC-13). Expand only: no tool declares an alias yet. Open: ARC-13 gate factory, the `post_insights` fold); I04 (2026-12-23, `469d9ff`, `1d781bb`: `$schema` dropped from `tools/list`, evidence through previews, CI failures as public annotations, portable cover for the refused `chmod` in `journal.ts`, Windows separator in the result goldens. Open: the first Windows CI failure is unexplained; both CI fixes are unproven until a run on `main`); I05 (2026-12-24, `4c8841b`, `bee53a1`: C06 and D02–D05 requests closed — the schema budget counts aliases, README setup without secrets in shell history, balanced `<details>` in shortened release notes, pull request template). Wave 1 complete |
| 2 | A01, I06 (V3-D21, V3-D23), I07 (V3-D24), L2.* (8), C01b | I06 (2026-12-24, `238bef6`: `FB_APP_SECRET` required unless waived (BREAKING), `FB_CONFIRM_REQUIRE=token`, DSA subcodes match under any code; the C01, C03, C04, C08 and C09 integrator requests are closed); A01 (2026-12-24, `15db033`: server `instructions`, at most 2,000 bytes; lane guide `docs/tool-descriptions.md`); I07 (2026-12-24, `809a3da`: `apply:false` always previews; shared argument texts shortened, `all` 170,187 → 157,011 bytes). L2.insights `b0eb6ab`, L2.messages `eeb97e1`, L2.moderation `f4bc6c2`, L2.ads `cdd1591` (2026-12-24, integrated in I08 `ff07f3a`: string error codes, list-level envelopes (BREAKING), the V3-D5 renames through aliases, evidence in previews; every direct message asks a human; the journal keeps no reply text; `FB_ADS_BUDGET_CEILING` required for spend (BREAKING). Open: META-03 and META-04 wait for live check D3; the thread-owner refusal of the private reply; `facebook_get_posts_insights` has no period or window). `core` 120,107 and `all` 165,630 bytes, aliases included. L2.core `cce32ed`, L2.page-admin `af2f48b`, L2.reader `6f3879c`, L2.posts `806da92` (2026-12-24, integrated in I10: unified error envelope everywhere, string codes, one envelope per list (BREAKING); publishing writes and every profile edit are confirmed as V3-D25 says; `facebook_get_activity_since` keeps its mark when the result is cut). C01b (2026-12-24: `graphErrorFields` removed, slack back to 1,000; `core` 122,607 and `all` 168,357 bytes). Only L2.posts-upload is open; it waits for live check C4 |
| 3 | I30–I32, U30, I33–I35, C30, D07 | I34 `93f927b` and C30 `d6c5607` (2026-12-24: lint keeps the SDK behind `src/server/` and `src/mcp/transport.ts` and test helpers out of production code, the setup-token facade is gone; conformance baseline in `src/conformance/` for the four published MCP versions, with each known deviation recorded; P04 needs new cases for MCP 2026-07-28, which removes `initialize`, `ping` and HTTP sessions). I09 `1d2c4fd` (2026-12-24, found by C30: over HTTP the confirmation prompt went to the optional GET stream, so a client without one was never asked). I30 and I33 `3a3f73b`, I31 `d1408e9`, D07 first half `845496d` (2026-12-24: the write gate is on `ToolContext`, profile `core` is now `default`, every write tool is swept in plan mode, the package has no library entry point; the design records move later, V3-D26). I35 `2d85675` (live-gate table and boost smokes, rehearsed offline only). Open: U30, U31, I32 (owner) |
| 4 | P01–P06, L4.*, C04b, I40 | P06 `19bc0bf` (2026-12-24: pending plans sit behind `PlanStore` in `src/core/types/plan-store.ts`). TypeScript 7 evaluated 2026-12-24: not yet (V3-D28). P01 waits on its branch until 0.9.0 is tagged (V3-D27) |
| 5 | A01–A10, L5.*, I5x | — |
| 6 | U60, B01–B04, C60, L6.*, I60 | — |

The review round of 2026-10-29 added tasks to waves A, 1a, 1, 2, 3 and 4 (§12). Their state is
tracked in the same table: wave A rows R01, R02, D08 and the wave 1a / wave 1 additions.

## 12. Review-round tasks (2026-10-29)

The nine role reviews in [`docs/reviews/v3/`](../../reviews/v3/README.md) added the tasks below.
The full finding → task map, with the finding IDs and sizes, is
[SUMMARY §5](../../reviews/v3/SUMMARY.md#5-finding--task-map). The decisions they rely on are
recorded in [doc 03](03-owner-decisions.md#review-round-decisions-2026-10-30). Release labels
follow V3-D13 (0.9 = contracts, 1.0 = platform).

**New task type D (docs).** A D-task owns documentation files only (README sections that are not
generated, runbooks, `PRIVACY.md`, community files). It follows the same ownership and
definition-of-done rules; generated blocks stay with `npm run metadata`.

### Wave A / 0.8.x

| ID | Type | Owns / scope | State |
|---|---|---|---|
| R01 | L | `src/api/ads-targeting.ts`, `src/api/ads-copy.ts` and their tests: explicit `advantage_audience` | done 2026-10-30 (`99ae652`) |
| R02 | L | `src/tools/moderation/*`: free-text verbs plan-first; `hide`/`unhide`/`like` keep apply | done 2026-10-30 (`ee54de1`) |
| I-A3 | I | Release 0.8.1 (fold fragments, tag) | dropped 2026-12-24 (V3-D18): ships as 0.9.0 |
| I-A4 | I | Pages site under the metadata generator; `privacy_policies` in the manifest | done 2026-10-31 (`11bdadf`) |
| U-A2a–d | U | Directory submissions, plugin walk-through, one announcement, demo assets | owner |
| U-A3 | U | Thin live pass on the current `main` (META §7 A1, A3, C4, D3; spend cap ≤ 1 unit, V3-D27) | owner |
| U-A4 | U | Two-week dogfood log (`docs/ai/dogfood-log.md`, local) | owner |
| U-A5 | U | Response plan for an official Meta Pages MCP (V3-D16) | done — [04 §4](04-roadmap-and-risks.md#4-response-to-an-official-meta-mcp-u-a5) |
| U-A6 | U | Maintenance statement and sunset clause in `SUPPORT.md` | done 2026-12-24 (`845496d`); no hours promised |
| U-A7 | U | Release credential and governance: rulesets and `release` environment **done 2026-10-30**; delete `NPM_TOKEN`, verify the trusted publisher — owner | partly done |
| U-A8 | U | Repo hygiene: Dependabot PRs, milestones, Discussions, 0.8.0 release notes, #40/#41 | open |
| U-A9 | U | 2026-11-20 ad terms — analysis in [`10-ad-terms-2026-11-20`](../../reviews/v3/10-ad-terms-2026-11-20.md) | analysed |
| U-A9a | L | Ad terms follow-ups (L2.ads, size S–M): LEG-04 special-ad-category attestation on spend-tier creates (blocks 1.0); new create/copy paths set creative-enhancement and `advantage_audience` explicitly, asserted by a test (blocks 1.0); the operator-liability line in ads write-tool descriptions and the README; copy previews say the copy inherits the source's Advantage+ / creative settings | done 2026-10-31 (`a2d64f3`); `facebook_boost_post` takes `special_ad_category: "none"` |
| D01–D06, D08, D09 | D | README truth pass, onboarding, verification record, community files, CHANGELOG header, doc-env checker, `PRIVACY.md`, logo | D08 done 2026-10-30 (`1df6e1f`); D01 done 2026-10-31 (`26777af`); D02–D06 done 2026-12-23; D09 done 2026-12-24 (`a062469`, original mark; display name "MCP server for Facebook Pages") |

### Wave 1a (gates C01)

R10 golden snapshots · R11 exact SDK pin, runner hardening, coverage ratchet · R12 guard
manifest · R13 schema-budget ratchet · R14 fitness functions (lane graph, file-size soft gate) ·
R15 release-rail hardening (remove the `NPM_TOKEN` fallback, pin the marketplace ref, Dependabot
grouping) · R16 fixture tooling · R17 split the test files over 2,500 lines · R18 upload boundary
tests.

### Wave 1 additions

C07 shared `media-source.ts` · C08 outbound taint latch · C09 per-plan confirmation code ·
C10 `tool-names.ts` · C11 single tier declaration · C12 annotation derivation · C13 `json.ts` ·
C14 journal retention (90 days) · X08 split `core/types.ts` · X09–X11 split `insights.ts`,
`media-video.ts` / `media-reels.ts`, `ads-read.ts`. Extensions of C01–C04 and C06 are listed in
SUMMARY §5.

### Wave 2 additions

L2.posts-upload (new lane task: adopt `upload-session.ts` in the media paths, else revert X06;
D-META-2) · A01 `instructions` moved into wave 2 (V3-D8) · every lane owns its
`src/mcp/doctor/<lane>.ts` probe. Lane items are in the table in §4 and SUMMARY §5.

### Waves 3 and 4

U30 splits into **U30a** (live gate, 0.9 subset) and **U30b** (fixture capture, ads included) ·
**U31** onboarding trials on two clients · I33 write-safety sweep · I34 SDK import restriction ·
I35 boost smoke · C30 conformance baseline · D07 docs IA · P01 re-scoped without a code freeze ·
P02 depends on P03 · P06 `PlanStore` port · an I-task for the TypeScript 7 evaluation.

### 1.x follow-ups

M01 apply by `plan_id` · M02 taint page-authored text · M03 kill switch without a restart ·
M04 Graph usage view · M05 schema diet · M06 remove the `verifyTool` inference · M07 prompts and
resources (A03).
