# Request: R15 → integrator — files outside the release rail

R15 pinned the Claude plugin to the release tag and version, and wrote the merge
method into `docs/runbooks/release.md`. Three follow-ups are in files it does not own.

## 1. README: the plugin paragraph is now wrong

**File:** `README.md`, section "(a) Via npx", the paragraph that starts "The plugin
route has not been walked end-to-end yet".

**Change.** Replace the text after the first sentence with: "The marketplace lists
the plugin from the latest release tag, and the plugin starts
`npx -y @ivanbaev/facebook-mcp@<version>` pinned to that release."

**Reason.** It says the marketplace reads the plugin from `main` and starts it
without a version pin. OPS-03 / D-OPS-3 changed both. The new text is true for the
pin from the first release after R15: the `v0.8.0` tag still has the unpinned
`plugin.json`.

## 2. CONTRIBUTING: merge method (D-OPS-6)

**File:** `CONTRIBUTING.md`, "Commits and pull requests" (D04).

**Change.** Add: "Pull requests from external contributors are squash-merged;
maintainer task branches are merged with a merge commit."

## 3. CI: check fragments on every PR (OPS-13)

**File:** `.github/workflows/ci.yml`, job `metadata`.

**Change.** Add `- run: node scripts/fold-changes.mjs --check` after
`metadata:check`.

**Reason.** The release gate now refuses unfolded fragments, but a malformed one is
still found only when the release task folds them. SUMMARY §5 does not assign OPS-13
to R15, so `ci.yml` was left alone.
