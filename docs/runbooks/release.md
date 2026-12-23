# Runbook: cutting a release

## When to use this

You are shipping a version of `facebook-mcp` — to npm, to the GitHub Releases
page as a `.mcpb` bundle, and to the MCP Registry. Reach for this when:

- You are cutting a release. Before the **next** tag, the owner has to complete
  [Before the next tag](#before-the-next-tag-owner-only) once.
- A release failed part-way through and you need to know what is safe to re-run.
- An account, a device or the maintainer is unavailable (see
  [access and recovery](#access-and-recovery-solo-maintainer)).
- You need to **undo** a release (see [rollback](#rollback-deprecate-never-unpublish)).

**The rule this runbook exists to protect: nothing is ever published from a
laptop.** The only thing an operator does is push a tag. Everything else happens
in [`.github/workflows/release.yml`](../../.github/workflows/release.yml), which
reads no stored credential — npm and the MCP Registry both
authenticate the workflow itself through GitHub OIDC. `prepublishOnly` in
`package.json` enforces this from the other side: `npm publish` refuses to run
outside GitHub Actions.

---

## Before the next tag (owner only)

`release.yml` no longer has a token fallback. 0.7.0 and 0.8.0 were both published
with the `NPM_TOKEN` secret, so **Trusted Publishing has never been exercised for
this package**. If it is not configured, the next release stops at `npm-publish`
with `ENEEDAUTH`. Nothing is published in that case, but the release waits until
it is fixed. Do these once, in this order, and tick them off:

- [ ] **Verify the trusted publisher** on npmjs.com against the table in
      [npm trusted publisher](#npm-trusted-publisher), including the allowed action.
- [ ] **Delete the `NPM_TOKEN` repository secret** and check that none is left:
      `gh api repos/IvanBBaev/facebook-mcp/actions/secrets --jq .total_count` → `0`.
- [ ] **Revoke the token itself** on npmjs.com → _Access Tokens_. Deleting the
      GitHub secret does not invalidate the token.
- [ ] **CI is green on `main`.** The gate now refuses a commit whose `ci.yml` run
      did not succeed.
- [ ] After the first release that publishes over OIDC (check `_npmUser`, see
      [Verify](#verify-the-release-afterwards)): npmjs.com → package _Settings_ →
      _Publishing access_ → **Require two-factor authentication and disallow
      tokens**.

---

## One-time setup (do this once, before the first tag)

1. **The repository must be public.** npm provenance/attestations are only
   generated for public repositories, and free secret scanning + push protection
   assume one too. Flip visibility **before** the first tag, not after.

2. **`package.json` must be publishable.** npm refuses to publish while
   `"private": true` is set — it was carried through pre-release development and
   dropped for v0.7.0. If it ever comes back, the release gate fails loudly on it,
   so you cannot forget it — but fix it in a normal PR, not in a panic on top of a
   tag.

3. **`mcpName` must already be in `package.json`.** The MCP Registry verifies
   ownership by reading `mcpName` out of the *published npm tarball*. It cannot be
   added to a version that is already on npm, so a first publish without it costs
   you an extra release before the registry listing can work. The gate asserts it.

4. **The npm trusted publisher is configured** — see
   [npm trusted publisher](#npm-trusted-publisher).

5. **No publish secret exists.** `Settings → Secrets and variables → Actions`
   contains no `NPM_TOKEN` and no Meta credential of any kind. The rail reads
   neither.

6. **GitHub Release assets need no setup** — the `github-release` job uses the
   built-in `GITHUB_TOKEN`, which is the only job in the workflow granted
   `contents: write`.

7. **Repository protection** (in place since 2026-10-30): the `release`
   environment requires the owner's approval and admits only `v*` tags; a ruleset
   on `main` blocks force-pushes and deletion; a ruleset on `v*` tags blocks
   moving or deleting a tag.

### npm trusted publisher

npmjs.com → package _Settings_ → _Trusted publisher_ → _GitHub Actions_, with
**exactly** these values (all fields are case-sensitive):

| Field                | Value           |
| -------------------- | --------------- |
| Organization or user | `IvanBBaev`     |
| Repository           | `facebook-mcp`  |
| Workflow filename    | `release.yml`   |
| Environment name     | `release`       |
| Allowed actions      | `npm publish`   |

- **Environment.** `npm-publish` runs in the `release` environment, so this value
  makes npm refuse a token from any run that did not go through the approval. An
  empty field also works, but gives that up.
- **Allowed actions.** Publishers created after 2026-09-03 allow only
  `npm stage publish` by default; `npm publish` has to be selected.
- Renaming the workflow file, the environment or the repository breaks publishing
  until this record is updated.
- A rehearsal does **not** test this binding: `npm publish --dry-run` only warns
  when it cannot authenticate. The first real tag is the test.

npm can bind a trusted publisher only to a package that already exists. This one
does. A **new package name** would need one manual, token-authenticated publish to
reserve it (`ALLOW_LOCAL_PUBLISH=1` overrides the `prepublishOnly` guard), with a
short-lived granular token that is revoked in the same sitting. That is the only
sanctioned publish from a laptop, and it never goes through this workflow.

---

## Per-release preconditions

Work through these on `main` **before** you tag. The gate re-checks every one of
them, but finding a problem here costs a commit; finding it after tagging costs a
tag deletion.

1. **CI is green on the commit you intend to tag.** `npm run check` on the Node
   22/24/26 matrix and the Windows leg, `metadata`, `audit`, `bundle` and the
   three-OS `cold-start` must have passed, and CodeQL should be clean. A tag push
   does not run `ci.yml`, so the gate looks up the `ci.yml` run of the tagged
   commit and refuses unless it **succeeded as a push to `main`**. Only the last
   commit of a push gets a run, so tag that one, and wait for the run to finish.
2. **The metadata surfaces agree.** `package.json`, `server.json`, the MCPB
   `manifest.json`, `.claude-plugin/plugin.json` and
   `.claude-plugin/marketplace.json` must all carry the same version,
   `server.json.name` must equal `package.json.mcpName`, and the npm
   package entry in `server.json` must name the same npm package. All of them are
   generated from `scripts/metadata.config.mjs` — regenerate with
   `npm run metadata` and never hand-edit an artifact. `npm run metadata:check`
   is the day-to-day guard (it runs both in CI and in the release gate).
3. **`CHANGELOG.md` has a `## [<version>]` section** for this release, written in
   Keep-a-Changelog style. The gate looks for the literal `## [<version>]` string
   and fails without it — release notes are written before the tag, never after.
   The gate also refuses while `changes/unreleased/` holds fragments or
   `## [Unreleased]` still has text: everything on the tagged commit ships, so it
   must be described in the release's own section.
   See [step 2 of the cut](#step-2--write-the-changelog-entry) for the exact
   heading format.
4. **The bundle packs locally.**
   ```bash
   npm run build
   node scripts/pack-mcpb.mjs
   ```
   prints the bundle path and its SHA-256. This is optional (CI does it too) but
   it is the fastest way to catch a broken `manifest.json`.
5. **Rehearse the whole rail** on the merged version bump, before you tag it:
   Actions → _Release_ → _Run workflow_ on `main`. This runs the real gate, a real
   bundle build and `npm publish --dry-run`; it publishes nothing and skips the
   GitHub Release and MCP Registry jobs. The CI, `main` and fragment checks only
   warn here, so read the warnings: on a tag they are errors. Run it **after** the
   bump, because npm refuses even a dry run of a version that is already published.
6. **The hand-pinned tools are still current.** Dependabot cannot see
   `NPM_VERSION`, `MCP_PUBLISHER_VERSION` and `MCP_PUBLISHER_SHA256` in
   `release.yml`. Raise them in a PR well before the release, not on the day.

### Weekly dependency triage

Dependabot opens grouped PRs once a week. Look at them the same week: merge what is
green, and close or fix what is red, so that a security PR never sits next to a pile
of ignored ones. Majors of `@types/node` and `typescript` are ignored on purpose
(`.github/dependabot.yml` says why). Security updates need _Settings → Code security
→ Dependabot security updates_ switched on.

---

## Cutting the release

### Step 1 — bump the version in the SSOT, not in `package.json`

**`package.json` does not own the version.** It is a generated surface, like
`server.json` and `manifest.json`. The single source of truth is
`identity.version` in
[`scripts/metadata.config.mjs`](../../scripts/metadata.config.mjs); the generator
stamps it into every surface.

This is why `npm version 1.0.0 --no-git-tag-version` is **wrong**: it edits
`package.json`, and the very next `npm run metadata` overwrites the field from the
still-unbumped SSOT — reverting the bump with no error and no diff to notice. A
`preversion` script now refuses `npm version` outright so the mistake cannot be
made silently.

Edit the SSOT, then regenerate:

```bash
# scripts/metadata.config.mjs
#   -  version: '0.9.9',
#   +  version: '1.0.0',
npm run metadata          # builds, then rewrites package.json, server.json,
                          # manifest.json, .claude-plugin/*, .env.example, README
npm run metadata:check    # must print no drift
node -p "require('./package.json').version"   # -> 1.0.0, and it stays 1.0.0
```

### Step 2 — write the CHANGELOG entry

**The gate hard-fails without it.** `release.yml` greps `CHANGELOG.md` for the
literal string `## [<version>]`, so the heading must be exactly that — a Keep-a-
Changelog release heading, not `## Unreleased`, not `## v1.0.0`, not `## 1.0.0`:

```markdown
## [1.0.0] - 2026-08-12

### Added
...
```

First fold the task fragments: `npm run changelog:fold -- --dry-run` to review,
then `npm run changelog:fold` — it merges `changes/unreleased/*.md` into
`## [Unreleased]` and deletes them (see `changes/unreleased/README.md`).

Move that text into a `## [<version>] - <date>` section, where the date is the day
the tag is cut, and leave `## [Unreleased]` empty above it. Keep the `Added` /
`Changed` / `Fixed` / `Removed` subheadings. Release notes are written before the
tag, never after — this is the last moment where writing them is cheap.

This section **is** the GitHub Release body: `bundle` extracts it, and GitHub
appends its generated list of merged pull requests and contributors. Repository
links are made absolute. A section over 100,000 characters is cut between entries
and ends with a link to the full CHANGELOG, because GitHub rejects bodies over
125,000. Put the breaking changes first.

### Step 3 — merge, then tag

**Merge method.** Task branches, the release cut included, are merged into `main`
with a **merge commit**, so the task's commits and their review history survive.
**Squash** only pull requests from external contributors. Do not rebase-merge.

```bash
# Commit steps 1-2 and merge to main as a normal PR. Then, from an up-to-date
# main, at the exact commit CI went green on:
git switch main && git pull --ff-only
git tag -a v1.0.0 -m "v1.0.0"
git push origin v1.0.0
```

The tag must be `v<version>` — the workflow triggers on `v*.*.*` and asserts
`tag == package.json.version`. Nothing else starts a release.

Push the tag as soon as CI is green on the merge: the marketplace entry on `main`
already points at `v<version>`, so installing the Claude plugin fails until the tag
exists.

**Approve the deployment.** After `gate` and `bundle` pass, `npm-publish` waits for
review in the `release` environment. Open the run in the Actions tab, choose
*Review deployments*, tick `release` and approve. Nothing is published until you
do; rejecting it stops the release before the registry is touched.

**The Claude plugin follows the tag.** `marketplace.json` lists the plugin from
`ref: v<version>`, and `plugin.json` runs `npx -y @ivanbaev/facebook-mcp@<version>`.
Both come from `identity.version`, so the bump in step 1 moves them and unreleased
work on `main` never reaches a plugin user. A release candidate cut on `main` moves
them too: until the final release, plugin installs and updates get the candidate.

**Prereleases publish to a prerelease dist-tag, automatically.** `v*.*.*` also
matches `v1.0.0-rc.1`, so the gate derives the npm dist-tag from the version
rather than letting `npm publish` default to `latest`: `1.0.0` → `latest`,
`1.0.0-rc.1` → `rc`, `1.0.0-beta.2` → `beta`, a numeric-only prerelease → `next`.
The gate logs the tag it chose; check that line if a release candidate ever needs
to be promoted (`npm dist-tag add <pkg>@<version> latest`). The same verdict marks
the GitHub Release: anything with a prerelease suffix is created with
`--prerelease`, so it never displaces the last stable release at the top of the
releases page (promote with `gh release edit v<version> --prerelease=false`).

**Verify by:** the *Release* workflow appears in the Actions tab within seconds of
the push, and its `gate` job logs `Tag v1.0.0 matches package.json 1.0.0`.

---

## What CI does, step by step

| Job              | Token it holds                | What it does                                                                                                                                                                          |
| ---------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gate`           | `contents: read`, `actions: read` | Asserts the trigger is a tag push, `tag == package.json` version, the package is publishable (`private` unset, `mcpName` present), every metadata surface agrees, the CHANGELOG has the section, the commit is on `main` with a successful `ci.yml` run, and no unreleased fragments are left; derives the npm dist-tag from the version — then runs the full `npm run check`, `npm run metadata:check` and `npm audit --omit=dev --audit-level=high`. |
| `npm-publish`    | `+ id-token: write`           | Installs the pinned `NPM_VERSION` (and asserts ≥ 11.5.1, since Node 22 ships npm 10), `npm ci`, `npm run build`, then `npm publish --provenance --access public --tag <derived>`. Authenticates over OIDC only; there is no token fallback. Runs after `bundle`. |
| `bundle`         | `+ id-token: write`, `attestations: write` | Builds, runs `scripts/pack-mcpb.mjs`, independently re-verifies the emitted SHA-256 with `sha256sum -c`, **attests the bundle's build provenance** (`actions/attest-build-provenance`), extracts the release notes from `CHANGELOG.md`, and uploads all three as a workflow artifact (kept 30 days). |
| `github-release` | `contents: write`, `attestations: read` | Downloads the artifact, re-verifies the checksum a second time, **re-verifies the provenance attestation with `gh attestation verify` before the asset can become public**, then creates the Release for the tag with the CHANGELOG section plus GitHub's contributor list (or refreshes the assets of an existing one) and attaches `*.mcpb` and `*.mcpb.sha256`. |
| `mcp-registry`   | `+ id-token: write`           | Downloads a **version-pinned** `mcp-publisher` and verifies it against a SHA-256 committed to *this* repo, waits until the new npm version is actually visible on the registry CDN, then `mcp-publisher login github-oidc && mcp-publisher publish`. |

Design notes worth knowing when you read a failed run:

- **One approval covers the release.** Only `npm-publish` names the `release`
  environment; `github-release` and `mcp-registry` need that job, so nothing is
  published before the approval. The exception is a `resume`: it runs from `main`,
  which the environment's tag policy would reject, and can only list a version that
  is already on npm.
- `github-release` and `mcp-registry` are the only jobs that can change anything
  outside npm. `github-release` is gated on `needs.gate.outputs.publish == 'true'`
  and `mcp-registry` on `needs.gate.outputs.registry == 'true'` — a
  `workflow_dispatch` rehearsal can never reach either.
- **Resuming a partly-failed release.** `npm publish` is the one step that cannot
  be repeated: a version exists on npm exactly once, so once it has succeeded the
  release cannot be re-cut — a re-tag dies on the npm step before it reaches
  anything else. **Re-running the failed jobs from the Actions UI is the first
  thing to try, and it usually works** (that is how 0.7.0's registry listing
  landed, once npm had finished propagating). Prefer it: a re-run replays the
  original run's context, which is what keeps the bundle's provenance attestation
  truthful. What a re-run cannot do is pick up a fix to `release.yml`, and GitHub
  stops offering it on older runs. For that case only:

  ```sh
  gh workflow run release.yml --ref main -f mode=resume -f tag=v1.2.3
  ```

  **`resume` recovers exactly one job: `mcp-registry`.** npm is left alone (the
  publish step is skipped), and `bundle` and `github-release` are
  skipped outright. That is narrower than it first looks like it should be, for a
  reason worth stating: `actions/attest-build-provenance` derives its statement
  from the run's own context and offers no ref override, so a bundle rebuilt
  during a resume — which is dispatched from `main` — would be attested as coming
  from `refs/heads/main` at main's HEAD while its bytes came from the tag's
  checkout. That is a signed, publicly verifiable claim that is false, and the
  rail will not make it. A failed `github-release` is therefore recovered by
  re-running that job, not by dispatching a resume.

  **`--ref main`, and the tag as an input — this is the whole point, not a
  detail.** `workflow_dispatch` runs the workflow file _as it exists at the ref
  you dispatch on_, so dispatching on the tag would run the rail as it was when
  that release was cut — for any release cut before a fix landed here, that is
  precisely the broken version you are recovering from. Dispatching from the
  default branch gets today's rail; every job then checks out `inputs.tag`, so
  the code that runs is current and the contents it publishes are the release's.
  The gate still asserts the tag matches the `package.json` it checked out, so
  nothing is weakened by the run starting from a branch.

  Two things a resume does differently, both deliberate. It gives npm one
  visibility check instead of the ten-minute propagation wait — the mode's whole
  premise is that the tarball is already public, so if it is not, waiting only
  delays the same answer. And it downgrades the production `npm audit` to a
  warning: that is the one gate step whose verdict can change without the tree
  changing, and blocking on an advisory filed _after_ a release would leave the
  registry listing permanently uncreatable for a tarball that is public anyway.
- **The MCP Registry is append-only.** A version can be listed exactly once;
  a second publish is rejected with `cannot publish duplicate version` (HTTP 400)
  and listings are immutable, like npm's. The publish step handles that response
  rather than retrying it: on a resume it is success (the listing already exists,
  which is what the run was for), and on a tag push it is a hard error, because it
  means the version was listed before this tag ran.
- No step is `continue-on-error`. A failure anywhere stops the rail; nothing is
  "published anyway".
- Every third-party action is pinned to a commit SHA with a `# vX.Y.Z` comment,
  and the npm upgrade inside the `id-token: write` job is pinned to an exact
  `NPM_VERSION` rather than `@latest`. Dependabot maintains the action SHAs;
  `NPM_VERSION`, `MCP_PUBLISHER_VERSION` and `MCP_PUBLISHER_SHA256` are bumped by
  hand, in a PR.
- **`mcp-publisher` is verified against a checksum that lives in this repo**, not
  against one fetched from the place the binary came from. `MCP_PUBLISHER_SHA256`
  in `release.yml` is the gate and a mismatch is a hard failure; the upstream
  `registry_<version>_checksums.txt` is still fetched, but only as a best-effort
  secondary cross-check that emits `::warning::` if it disagrees or cannot be
  reached. When you bump `MCP_PUBLISHER_VERSION`, re-pin the digest by hand —
  download the asset, hash it yourself, and put the result in the PR description
  so the review has something to check against.
- **Both shipped artifacts carry verifiable provenance.** The npm tarball gets it
  from `npm publish --provenance`; the `.mcpb` bundle gets a build-provenance
  attestation in `bundle`, which `github-release` re-verifies with
  `gh attestation verify` before attaching the asset. An unattestable bundle
  fails the release rather than shipping unsigned.
- `npm-publish` waits for `bundle`: a bundle that cannot be packed, attested or
  described stops the release before the one step that cannot be undone.

---

## Verify the release afterwards

Run these once the workflow is green.

```bash
# 1. The version is live and carries provenance attestations.
npm view @ivanbaev/facebook-mcp --json dist.attestations
#    -> an object with a "provenance" entry; `null`/absent means the tarball was
#       published without provenance and must be re-released.

#    The publisher is the workflow, not a person's account:
npm view @ivanbaev/facebook-mcp@1.0.0 _npmUser
#    -> GitHub Actions <npm-oidc-no-reply@github.com>. A personal account here
#       means the version did not come from the rail: treat it as an incident.

# 2. Signatures and attestations validate end to end.
npm audit signatures

# 3. Cold start from the registry, exactly as a new user gets it.
#    `--version` and `doctor` both exit on their own; any OTHER argument starts
#    the stdio server, which would hang this check.
npx -y @ivanbaev/facebook-mcp@1.0.0 --version
#    -> `facebook-mcp 1.0.0 (node v22…, …)`. Cross-check against the registry:
npm view @ivanbaev/facebook-mcp version
npx -y @ivanbaev/facebook-mcp@1.0.0 doctor
#    Then the full MCP handshake from a cold npm cache — the same check the
#    `cold-start` CI job runs on the packed tarball of every commit, here
#    against what the registry actually serves (no credential needed):
npm run cold-start -- --spec @ivanbaev/facebook-mcp@1.0.0
#    -> `initialize ok … facebook-mcp 1.0.0`, `tools/list ok — N tools`, `PASS`.

# 4. The bundle on the Release page matches the checksum next to it.
curl -fLO https://github.com/IvanBBaev/facebook-mcp/releases/download/v1.0.0/facebook-mcp-1.0.0.mcpb
curl -fLO https://github.com/IvanBBaev/facebook-mcp/releases/download/v1.0.0/facebook-mcp-1.0.0.mcpb.sha256
sha256sum -c facebook-mcp-1.0.0.mcpb.sha256

# 5. The bundle's provenance verifies against this repository. This is the check
#    a downstream user should run too — it proves the file came out of this
#    workflow, which a checksum published beside the file cannot.
gh attestation verify facebook-mcp-1.0.0.mcpb --repo IvanBBaev/facebook-mcp
#    -> "Loaded ... attestation" then a green verification summary naming the
#       release workflow. A failure here means the asset was not built by the
#       rail; do not distribute it and do not "fix" it by re-uploading.

# 6. The registry listing points at the new version.
curl -fsS "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.IvanBBaev/facebook-mcp"
```

**Verify by:** the npm page shows the green *Provenance* badge linking back to
this repository and the exact workflow run; `sha256sum -c` prints `OK`;
`gh attestation verify` passes against `IvanBBaev/facebook-mcp`; the MCPB bundle
installs in Claude Desktop and its doctor passes.

The bundle is deterministic: the same commit, lockfile **and Node/zlib** produce
byte-identical output. To compare hashes, run `node scripts/pack-mcpb.mjs` at the
tag on Linux with the Node version the release run logged. With another Node the
archive hash differs although the content is the same; compare the extracted files
instead.

---

## Rollback: deprecate, never unpublish

**Never run `npm unpublish`.** It is only allowed within 72 hours, it breaks every
consumer and lockfile that already resolved the version, and npm permanently
burns the `name@version` pair so you cannot re-publish a fixed build under it.

A release reaches five channels, and each is withdrawn separately:

| Channel        | Withdraw                                                          | Existing installs                                    |
| -------------- | ----------------------------------------------------------------- | ---------------------------------------------------- |
| npm            | `npm deprecate`, move `latest` (steps 1–2)                        | keep working, new installs print the warning         |
| GitHub Release | mark as pre-release, edit the notes (step 4)                      | —                                                    |
| `.mcpb` bundle | delete the asset from the Release (step 4)                        | keep the bad version until the user installs another |
| MCP Registry   | `mcp-publisher status --status deprecated` (step 5)               | depends on the client                                |
| Claude plugin  | only a new release moves it (step 3): it is pinned to the version | keep the bad version until the plugin updates        |

To withdraw a bad release:

1. **Deprecate it** with a message that says what to do instead:
   ```bash
   npm deprecate "@ivanbaev/facebook-mcp@1.0.0" \
     "Broken release - upgrade to 1.0.1. See https://github.com/IvanBBaev/facebook-mcp/releases/tag/v1.0.1"
   ```
   This and step 2 are the only npm commands run by a person. They need the owner's
   npm login and a second factor.
   Installs still work but print the warning; `npm view` shows it as deprecated.
2. **Move `latest` off it** if a good version already exists:
   ```bash
   npm dist-tag add "@ivanbaev/facebook-mcp@0.9.9" latest
   ```
3. **Ship the fix as a new version** (`1.0.1`) through this same rail. Do not try
   to re-tag or force-push `v1.0.0`; the tag is the audit record of what was
   published, and npm will reject a re-publish of the same version anyway.
4. **Mark the GitHub Release** as a pre-release and delete its bundle, so the
   `.mcpb` is not the first thing a new user downloads:
   ```bash
   gh release edit v1.0.0 --prerelease --notes "Withdrawn - use v1.0.1."
   gh release delete-asset v1.0.0 facebook-mcp-1.0.0.mcpb
   ```
5. **Deprecate the MCP Registry listing.** The entry is immutable, but its status
   is not. After `mcp-publisher login github`:
   ```bash
   mcp-publisher status --status deprecated --message "Use 1.0.1" \
     io.github.IvanBBaev/facebook-mcp 1.0.0
   ```
6. If the reason for the rollback was a **leaked credential**, this runbook is not
   enough — go to [credential-rotation.md](credential-rotation.md) first.

---

## Access and recovery (solo maintainer)

This project has one maintainer and, by decision, no deputy (D-OPS-4). npm, the
GitHub repository, the MCP Registry namespace and the plugin marketplace all depend
on the same person, so the plan is about recovering the accounts, not about handing
them over.

**Keep ready** (owner; check it before each minor release):

- [ ] Two-factor authentication on GitHub, npm and the mailbox both accounts use
      for recovery, each with **two** independent factors (for example a security
      key and an authenticator app on another device).
- [ ] The recovery codes of all three, stored **offline** in a place that survives
      the loss of the laptop and the phone. Never in this repository, a CI secret
      or a note synced by the same account.
- [ ] No npm access token exists. There is nothing to back up: the rail publishes
      over OIDC, and a new machine needs only `git` and a GitHub login.

**When something is lost:**

| Situation                     | What still works                                                | Do                                                                                                                                                                                       |
| ----------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Laptop or phone lost          | Everything published                                            | Sign in with a recovery code, remove the lost factor and sessions, add a new factor, generate new codes                                                                                  |
| npm account locked            | Releases, because the trusted publisher needs no npm login      | Use an npm recovery code, else npm support. `npm deprecate` and dist-tag moves are impossible until then, so withdraw a bad version by releasing a fixed one                               |
| GitHub account locked         | Published packages; `npm deprecate` from the npm account        | Use a GitHub recovery code, else GitHub support. No release is possible meanwhile                                                                                                         |
| An account is **compromised** | Treat every release since the compromise as suspect             | Regain the account, revoke sessions, tokens and SSH keys, remove unknown trusted publishers, collaborators and tags, compare `npm view … time` with the release runs, deprecate anything unexplained |
| Maintainer absent for long    | Published versions keep working; the server depends on no service run by the project | Nobody else can publish under this name. The licence is MIT: fork and publish under another name                                                                                     |

---

## Failure modes and fixes

**A pushed `v*` tag is final.** The tag ruleset blocks moving and deleting it.
Fixing a file therefore never "fixes" the tag: the fix is a new commit, and a new
commit needs a tag. Where the table says _re-tag_:

- **Default: use the next version.** Bump it, merge, and tag. Skipped numbers cost
  nothing. This is the only option once anything was published.
- **If nothing was published** (the run stopped in `gate`, `bundle` or the
  approval) and the number matters, the owner can disable the _release tags_ ruleset,
  run `git push --delete origin vX.Y.Z && git tag -d vX.Y.Z`, enable the ruleset
  again and tag the fixed commit.

| Symptom                                                                             | Cause                                                                                   | Fix                                                                                                                                                       |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gate`: _Tag vX.Y.Z declares version … but package.json says …_                     | Tagged the wrong commit, or forgot the version bump.                                     | Fix the version on `main`, re-tag. Nothing was published — the gate runs before every publish step. |
| `gate`: _package.json still has `"private": true`_                                  | Pre-1.0 guard never removed.                                                             | Remove the field in a PR, then re-tag.                                                                                                                     |
| `gate`: _package.json has no `mcpName`_                                             | Registry identity missing.                                                               | Add it **before** the first publish; it cannot be retrofitted onto a published version.                                                                    |
| `gate`: _server.json / manifest.json / plugin.json version != …_                    | Metadata drift — the classic five-surface failure.                                        | `npm run metadata`, commit, re-tag.                                                                                                                    |
| `gate`: _CHANGELOG.md has no `## [X.Y.Z]` section_                                  | Release notes not written, or the heading is `## Unreleased` / `## v1.0.0` instead of the literal `## [1.0.0]`. | Write/rename the section exactly as `## [X.Y.Z]`, commit, re-tag.                                                                       |
| `gate`: _… is not on main_                                                          | The tag points at a commit that was never merged.                                        | Merge it, wait for CI on `main`, re-tag the merged commit. |
| `gate`: _CI never ran on …_                                                         | The commit was not the last one of a push to `main`, so `ci.yml` has no run for it.      | Re-tag a commit that has a run. |
| `gate`: _CI is still in_progress on …_                                              | Tagged before CI finished.                                                               | Wait for CI, then re-run the failed job. The tag is fine. |
| `gate`: _CI concluded "failure" on …_                                               | CI is red on the tagged commit.                                                          | If it was a flake, re-run the CI run until it is green, then re-run the gate. Otherwise fix it on `main` and re-tag. |
| `gate`: _changes/unreleased/ still holds …_ / _[Unreleased] … is not empty_         | The fragments were not folded, or were folded and not moved into the release section.    | `npm run changelog:fold`, move the text, merge, re-tag. |
| `gate`: `metadata:check` reports drift                                              | A generated artifact was hand-edited, or the version was bumped in `package.json` instead of `scripts/metadata.config.mjs`. | Bump `identity.version` in the SSOT, `npm run metadata`, commit, re-tag. Never patch the artifact.                    |
| `gate`: `npm audit` exits non-zero                                                  | A high/critical advisory in the **production** tree.                                      | Fix it — bump the dependency, or drop it. This gate is not waived for a release; a release is the worst time to ship a known-vulnerable tree. (In `mode: resume` it is advisory only — the tarball it would block is already public.) |
| `npm run check`: _Policy violation: package.json declares install lifecycle script(s)_ | Someone added `preinstall`/`install`/`postinstall`/`prepare`.                          | Remove it. This package runs no code at install time; the post-install check is the user-run `doctor` subcommand.                                            |
| `npm version` refuses with _do not bump the version with npm version_               | Working as designed — `package.json#version` is generated.                                | Edit `identity.version` in `scripts/metadata.config.mjs`, then `npm run metadata`.                                                                          |
| Local `npm publish` refuses with _publishing happens in release.yml_                | `prepublishOnly` backstop. Working as designed.                                           | Push a tag instead. The only sanctioned override is the publish that reserves a new package name (see [npm trusted publisher](#npm-trusted-publisher)).                 |
| `npm-publish`: `ENEEDAUTH` / _Unable to authenticate_                               | Trusted publisher not configured, or its binding does not match this workflow.            | Compare npmjs.com with the table in [npm trusted publisher](#npm-trusted-publisher), including the allowed action, then re-run the job; nothing has been published yet. Do not add a token.           |
| `npm-publish`: _provenance requires `id-token: write`_ or _repository is private_   | Permissions changed, or the repo is not public.                                           | Restore `id-token: write` on the job / make the repo public. Provenance cannot be added later — re-release as a new patch version.                          |
| `npm-publish`: _You cannot publish over the previously published versions_          | The version already exists on npm (usually a partially-failed earlier run).                | The npm half already succeeded. Do **not** bump blindly — verify with `npm view <pkg>@<version>`, then recover the jobs that did not finish: re-run them from the Actions UI, or, if only the registry listing is missing, `gh workflow run release.yml --ref main -f mode=resume -f tag=vX.Y.Z`. |
| `bundle`: _no MCPB manifest found_                                                  | `manifest.json` is missing or not generated.                                              | `npm run metadata`, commit, re-tag.                                                                                                                    |
| `bundle`: _manifest declares server.entry_point "…" but that file is not in the bundle_ | The manifest points at a path `package.json#files` does not publish.                  | Fix the entry point or the `files` allowlist; a bundle without its entry point cannot start.                                                                |
| `bundle`: _build/index.js is missing_                                               | Packer ran without a build.                                                               | `npm run build` first (CI already does; locally it is on you).                                                                                             |
| `bundle`: attestation step fails with _missing id-token / attestations permission_  | The job's `permissions:` block was trimmed.                                                | Restore `id-token: write` **and** `attestations: write` on `bundle`. Do not remove the attestation step to get a green run — an unattested bundle is the thing this gate exists to stop. |
| `github-release`: `gh attestation verify` fails                                     | The asset does not match any attestation for this repo — a stale artifact, or a bundle that did not come out of this run. | Stop. Do not upload it. Re-run the workflow from `bundle` so the artifact and its attestation are produced together, and treat an unexplained failure as a supply-chain incident, not a flake. |
| `mcp-registry`: _mcp-publisher checksum mismatch_                                   | The downloaded binary does not match the `MCP_PUBLISHER_SHA256` pinned in `release.yml` — usually a `MCP_PUBLISHER_VERSION` bump without a digest re-pin. | Verify the asset by hand (download, `sha256sum`) and re-pin the digest in a reviewed commit. Never relax the check to unblock a release.                    |
| `mcp-registry`: `::warning::` about the upstream checksums file                     | Upstream `registry_<version>_checksums.txt` disagreed or could not be fetched. The in-repo digest still passed, so the job continued. | Not a failure, but not noise either: confirm the pinned digest is still the right one for that version before the next release.                             |
| `mcp-registry`: _… never became visible on npm_                                     | CDN propagation took longer than the 30 × 20 s (10 min) wait. A scope's **first** package is the slow case — 0.7.0 took 5m17s where a new version of an existing package is visible in seconds. | Wait until `npm view <pkg>@<version>` resolves, then `gh workflow run release.yml --ref main -f mode=resume -f tag=vX.Y.Z`. npm is unaffected.                                   |
| `mcp-registry`: _authentication failed_ / ownership not verified                    | `mcpName` missing from the published tarball, or `server.json.name` does not match it.     | Both must be right in the tarball itself — fix and release a new version.                                                                                  |
| `mcp-registry`: _cannot publish duplicate version_ on a **tag push**                | The registry already lists this version — it was listed before this tag ran.               | Stop and find out what listed it. Registry listings are immutable, so the tag cannot claim the version; publish a new one rather than trying to overwrite. (The same response during `mode: resume` is success, not a failure — the listing the run was sent to create exists.) |
| `github-release`: _release not found_ / tag mismatch                                | Tag was deleted or re-pointed while the run was in flight.                                | Restore the tag, then re-run `bundle` + `github-release` from the Actions UI. Do **not** reach for `mode: resume` — it skips both jobs on purpose (see [What CI does](#what-ci-does-step-by-step)). The upload itself is idempotent: `--clobber` when the Release already exists. |

**Safe to re-run:** every job except `npm-publish` can be repeated — `npm publish`
fails on an already-published version, and `mcp-registry` is append-only, so it
succeeds exactly once and rejects the second attempt. Re-running the failed jobs
from the Actions UI is the normal recovery path, not a last resort, and it is the
one that keeps the bundle's provenance attestation truthful. Reach for
`gh workflow run release.yml --ref main -f mode=resume -f tag=vX.Y.Z` only when
the missing piece is the registry listing **and** a plain re-run cannot fix it —
because the failure was a bug in `release.yml` itself, or because GitHub no
longer offers a re-run on that run.

---

## Related

- [`.github/workflows/release.yml`](../../.github/workflows/release.yml) — the rail itself.
- [`scripts/pack-mcpb.mjs`](../../scripts/pack-mcpb.mjs) — the deterministic bundler (`--help` for options).
- [CHANGELOG.md](../../CHANGELOG.md) — Keep-a-Changelog history; the gate reads it.
- [SECURITY.md](../../SECURITY.md) — why no Meta credential ever reaches CI.
- [credential-rotation.md](credential-rotation.md) — when a release is rolled back because something leaked.
- [`../analysis/10-v1-release-definition.md`](../analysis/10-v1-release-definition.md) — what each version number means.
