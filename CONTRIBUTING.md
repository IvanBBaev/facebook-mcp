# Contributing to facebook-mcp

Thanks for your interest. This is a single-maintainer, documentation-first
project; contributions are welcome as long as they respect the design principles
in the [README](README.md) and the pre-implementation corpus in
[`docs/analysis/`](docs/analysis/README.md). Read those first — most "why is it
built this way?" questions are answered there.

Please keep changes small, focused, and green against the single check gate
described below. By taking part you agree to the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Ways to help

- **Tell us what works.** Nothing here has been verified against a live Page yet.
  A [verification report](https://github.com/IvanBBaev/facebook-mcp/issues/new?template=verification.yml)
  from your own Page or MCP client is the most useful contribution right now, and
  it needs no code. See [docs/verification.md](docs/verification.md).
- **Report a bug or a confusing step** in the documentation, using the
  [issue forms](https://github.com/IvanBBaev/facebook-mcp/issues/new/choose).
- **Send a small fix.** A bug fix or documentation fix can go straight to a pull
  request.
- **Propose something larger first.** Open a feature request before you write a
  new tool, a new dependency or a change to a tool's arguments or results. The
  contracts are being reworked for 0.9, so it may already be planned or blocked.

## What to expect from the maintainer

One person maintains this project in their own time.

- **First response:** the target is **within 7 days** for issues and pull requests.
  It is a target, not a guarantee. If you have heard nothing after that, a comment
  on the thread is welcome.
- **Review:** the first response may be short; a full review can take longer.
- **If your pull request is superseded** (the same problem gets fixed another
  way), you get a comment that says what was used, links the commit, and explains
  why. The changelog credits you when your report or code led to the change.

## Prerequisites

- **Node.js ≥ 22.** The floor is enforced by `engines` in `package.json` and
  pinned in `.nvmrc` (`22`). CI runs on Node 22, 24, and 26, plus a Windows leg
  on Node 22.
- **npm** (the repository ships a committed `package-lock.json`; use `npm ci` for
  reproducible installs).
- No global tooling is required — TypeScript, ESLint, Prettier, and the test
  runner are all dev dependencies.

## Repository layout

```
bin/        launcher (facebook-mcp.mjs) with a Node-version guard
src/
  core/     config, settings, auth + per-page token resolver, HTTP client, host
            allowlist, errors, logging, the value-based redaction choke-point
  api/      Graph API domain functions (pages, posts, media, comments, …)
  mcp/      define/registry/packages, result shaper, write gate + journal,
            doctor, taint/confirm seams, transport
  tools/    tool definitions per package (data, not code)
  cli/      operator subcommands (setup-token, confirm)
  server/   process entry: bootstrap and request handlers; src/index.ts is its facade
  contract/ tests that compare tools/list and sample results with test/contract/
  conformance/ tests of the MCP specification, with the known deviations
  testing/  test harness (network fence, withEnv/withFetch helpers)
scripts/    generators, repository gates, fixture recorder, live smoke harness
changes/    changelog fragments of unreleased changes (changes/unreleased/)
docs/       runbooks, verification status, analysis corpus and reviews
test/       fixtures and the golden contract files
```

## The check gate

`npm run check` is the **single** gate. Run it before you push; CI runs the same
command on every push and pull request. It executes, in order:

| Step                       | Command                  | What it enforces                                                               |
| -------------------------- | ------------------------ | ------------------------------------------------------------------------------ |
| `guard:no-install-scripts` | inline script            | The package declares no script that runs at install time                       |
| `typecheck`                | `tsc --noEmit`           | Strict TypeScript, no type errors                                              |
| `lint`                     | `eslint .`               | Lint rules, including the layering rule below                                  |
| `format:check`             | `prettier --check .`     | Prettier-enforced formatting                                                   |
| `build`                    | `tsc`                    | Emits `build/` (tests run against the built output)                            |
| `test:coverage`            | `node --test` under `c8` | All `*.test.ts` pass with the network fence active, and no file loses coverage |

If any step fails, the gate fails. Fix the cause rather than skipping the step.

To auto-fix formatting: `npm run format`. If the coverage step says your change
**raised** a file's coverage, record it with `npm run coverage:ratchet -- --write`
and commit the result.

CI also runs checks that are not part of `npm run check`. Two of them are
quick to run yourself:

| Command                                 | What it enforces                                           |
| --------------------------------------- | ---------------------------------------------------------- |
| `npm run metadata:check`                | Generated files match the code (next section); build first |
| `node scripts/fold-changes.mjs --check` | Changelog fragments are well-formed                        |

The rest is an audit of the production dependencies, an `npx` cold start on
Linux, macOS and Windows, and a build of the `.mcpb` bundle.

## Generated files

Tool names, descriptions, scopes, environment variables and versions are written
once, in the code or in `scripts/metadata.config.mjs`. The following are generated
from there, so never edit them by hand:

- the blocks between `BEGIN GENERATED` and `END GENERATED` in `README.md`,
  `docs/index.html` and `docs/runbooks/onboarding.md`;
- `manifest.json`, `server.json`, `.claude-plugin/`, `.env.example`,
  `docs/error-catalog.md` and the version and description fields of `package.json`.

After you change a tool, a setting or a permission, run `npm run metadata` and
commit what it rewrote. If you changed what a client sees in `tools/list`, or a
sample result, the contract tests fail until you update the golden files on
purpose; [test/contract/README.md](test/contract/README.md) explains how.

## Architecture rule: layers point leftward only

The codebase is a lint-enforced stack of five layers; `tools` and `cli` share one:

```
core ← api ← mcp ← { tools, cli } ← server
```

Imports may only point **leftward** — `tools` may import from `mcp`, `api`, and
`core`; `mcp` may import from `api` and `core`; `api` may import from `core`;
`core` imports from nothing above it. In addition:

- `tools/` and `cli/` (operator subcommands such as `setup-token`) are siblings.
  `cli` may import `core`, `api` and `mcp`, like `tools`; neither imports the
  other.
- `server/` (process entry, bootstrap, request handlers; `src/index.ts` is its
  entry facade) is the top layer and may import every layer below it. Nothing
  else imports `server/` or `src/index.ts`.
- Only `server/` and `mcp/transport.ts` import `@modelcontextprotocol/sdk`, types
  included.
- Test support (`src/testing/`, `src/core/fakes/`) is not published, so only tests
  and test support import it.

This is enforced by ESLint (`import-x/no-restricted-paths` plus both
`no-restricted-imports` rules), so a wrong-direction import fails `npm run check`, not
just review. In particular, `tools` must **never** import `core/http` directly —
all Graph traffic goes through the `api` layer.

Keep the layers' responsibilities intact: domain HTTP logic lives in `api`,
MCP-facing plumbing (result shaping, write-mode gating, the journal) lives in
`mcp`, and tool definitions in `tools` are declarative `ToolSpec` data.

## Coding conventions

- **ESM / NodeNext.** Relative imports carry explicit `.js` extensions (e.g.
  `import { redact } from './redact.js'`), because the build emits ESM and Node
  resolves the emitted `.js`, not the `.ts` source.
- **Strict TypeScript,** including `noUncheckedIndexedAccess`. Prefer narrow
  types and exhaustive handling over `any` and non-null assertions.
- **Prettier owns formatting** (`singleQuote: true`, `printWidth: 90`). Do not
  hand-format; run `npm run format`.
- **No new runtime dependencies** without discussion — the runtime dependency
  budget is deliberately tiny (`@modelcontextprotocol/sdk`, `zod`, `dotenv`).
- **Secrets never touch code, logs, or fixtures.** Every log line, error, and
  tool result passes through the value-based redaction choke-point; never add a
  path that bypasses it, and never commit a real token (see the network fence
  below).

## Tests

- Tests are **colocated** next to the code they cover as `*.test.ts` and use
  `node:test` + `node:assert/strict`.
- The suite runs against the **built output** (`build/**/*.test.js`), so build
  before testing.
- **Network fence.** Tests run under `--import ./build/testing/network-fence.js`,
  which throws on any real network call. Tests must never hit the network; use
  the `withFetch` recording mock and the synthetic/sanitized fixtures under
  `test/fixtures/`. Live-only checks belong in `scripts/smoke/` (gated behind an
  explicit smoke flag), outside the test glob — never in the unit suite.

### Running a single test file

Build first, then point the runner at the compiled test:

```bash
npm run build
node --import ./build/testing/network-fence.js --test build/core/redact.test.js
```

(Use the `build/…/*.test.js` path — not the `src/…/*.test.ts` source — because
tests execute against the emitted output.)

## Commits and pull requests

- Keep PRs **small and focused** — one concern per PR is far easier to review.
- Run `npm run check` locally and make sure it is **green** before opening the
  PR; CI will run it again on Node 22/24/26 and Windows.
- Run `npm run metadata:check` too, and commit the generated files if they changed.
- **Add a changelog fragment** if a user would notice the change: one new file in
  `changes/unreleased/`, named after your branch or topic in lower case (for example
  `page-video-limits.md`). The format is in
  [changes/unreleased/README.md](changes/unreleased/README.md). Do not edit
  `CHANGELOG.md`; it is assembled at release time. If you are unsure, leave the
  fragment out and say so in the pull request.
- Write clear, imperative commit messages with a type and an area, for example
  `fix(api): strip nested paging tokens from the result shaper`. In a squash merge
  the pull request title becomes the commit subject, so give it the same form. (Commits
  that start with an ID such as `C03:` are the maintainer's planned tasks; you do
  not need one.)
- **Human co-authors are welcome.** Add a `Co-authored-by:` trailer for each person
  who worked on the change. Do not add trailers or notes that credit an AI tool.
- Pull requests from external contributors are squash-merged; maintainer task
  branches are merged with a merge commit.
- Respect the layer rule and update docs when you change behavior (see the PR
  template's docs-updated checkbox).
- If you find a **security** issue, do **not** open a public issue or PR — follow
  [SECURITY.md](SECURITY.md) instead.

## Getting help

See [SUPPORT.md](SUPPORT.md) for where to ask questions and file bug reports and
feature requests.
