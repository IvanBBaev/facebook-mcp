# Security Policy

`facebook-mcp` is a local-first MCP server that operates a Facebook Page on
behalf of the operator who runs it. Security is a first-class design concern, not
an afterthought — the model is documented in
[`docs/analysis/04-auth-and-security.md`](docs/analysis/04-auth-and-security.md).
This file covers supported versions, how to report a vulnerability, the posture
you can rely on, and what is explicitly outside the threat model.

## Supported versions

The project is published on npm as **`@ivanbaev/facebook-mcp`** (current release
`0.8.0`; note the scope carries one `b`, unlike the GitHub user `IvanBBaev`). It
is still **pre-1.0 and in active development**, so interfaces may change until
`1.0.0`.

| Version                | Supported                       |
| ---------------------- | ------------------------------- |
| Latest tagged release  | ✅ Security fixes land here     |
| Any older tag / commit | ❌ Please upgrade to the latest |

Security fixes target the **latest release only**. After 1.0, this becomes "the
latest minor release"; there is no back-porting to older minors.

## Reporting a vulnerability

**Please report privately — do not open a public issue, discussion, or pull
request for a suspected vulnerability.**

1. Preferred: open a private report via GitHub Security Advisories:
   <https://github.com/IvanBBaev/facebook-mcp/security/advisories/new>.
2. Fallback: email the maintainer at **ivanbbaev@gmail.com** with `facebook-mcp
security` in the subject.

Please include enough detail to reproduce: affected version/commit, transport
(`stdio` or `http`), configuration relevant to the issue, and a minimal
proof-of-concept. **Redact any real tokens or secrets** from anything you send —
see the redaction note below.

**What to expect.** This is a single-maintainer, best-effort project. You should
get an acknowledgement within a few business days. I ask for **coordinated
disclosure**: please give a reasonable window to release a fix before any public
write-up, and I will keep you updated on progress and credit you (if you want)
when the fix ships.

## Security posture

These are properties the design commits to; grounded in the corpus:

<!-- version-note: remove when the next release is cut -->

> **On release 0.8.0, use the old names:** `FB_PACKAGES_READONLY` (since renamed to
> `FB_TOOL_PACKAGES_READONLY`) and `FB_HTTP_TOKEN` (since renamed to
> `FB_HTTP_BEARER`). 0.8.0 ignores `FB_TOOL_PACKAGES_READONLY` and leaves the write
> tools enabled. `FB_CONFIRM_TOKEN_MODE` and the `confirm` command are not in 0.8.0,
> which has only the static token. The new names and the code route need a
> release after 0.8.0.

- **Local-first, no telemetry.** The server phones home to nobody. The only hosts
  it will ever reach are three Meta endpoints — `graph.facebook.com`,
  `graph-video.facebook.com`, and `rupload.facebook.com` — enforced by a fixed
  host allowlist with no user-configurable hosts, and cross-host redirects are
  not auto-followed.
- **Least-privilege credentials.** The runtime token is scoped to the enabled
  tool packages, not the union of every permission. Setup-only scopes (such as
  `business_management`) are never carried on the running token, and the doctor
  warns on over-scope and on never-expiring tokens.
- **Value-based secret redaction at one choke-point.** The exact configured
  secret _values_ (the access token(s), app secret, the HTTP-mode token, the
  derived `appsecret_proof`, and any app-access token) are stripped wherever they
  appear — across logs, errors, tool results, **and** the write journal. Known-
  value redaction has no false negatives; a prefix/pattern scan is defense-in-
  depth only. The result shaper additionally strips every `paging` object and
  token-bearing URL recursively, because Graph embeds `access_token` in
  `paging.next`.
- **Credentials off the query string.** Tokens are sent as an `Authorization`
  header, never in the URL. When the app secret is configured, `appsecret_proof`
  is attached to every call; with "Require App Secret" on in the Meta app, a bare
  stolen token is useless. Releases after 0.8.0 do not start without
  `FB_APP_SECRET`. `FB_ALLOW_NO_APPSECRET=1` waives that, and every start and the
  doctor then warn that calls carry no proof.
- **Tiered plan-and-apply write gating with an out-of-band confirmation gate.**
  Write tools default to a validating dry-run preview that performs zero network
  mutations. Reversible writes may be applied via an explicit signal; but
  **irreversible (a delete, a direct message) and spend (ads) actions require an out-of-band
  confirmation the model cannot supply itself** (MCP elicitation where supported,
  an operator fallback otherwise), and this tier is **never** bypassed by the
  `FB_WRITE_MODE` environment flag. With `FB_CONFIRM_TOKEN_MODE=code` the
  fallback is a one-time code for that one plan, which the operator reads from
  `facebook-mcp confirm <plan_id>` in their own terminal. Without that setting it
  is the static `FB_CONFIRM_TOKEN` value, which is deprecated: once it has been
  given to the model it can approve every later write; 1.0 makes the code the
  default. A client that accepts prompts without asking you defeats the prompt, and
  the server cannot detect it: in releases after 0.8.0, `FB_CONFIRM_REQUIRE=token`
  stops a prompt from approving anything and always demands the code (or the static
  token). The code route does not
  stop an agent that can run commands or read files as the same user; keep
  `FB_CONFIRM_TOKEN` where the agent cannot read it. Plan-and-apply is an accident
  brake; the confirmation gate is the security control.
- **Tainted-content isolation.** Attacker-controlled Facebook content (comments,
  DMs, visitor posts, author names, captions) is wrapped in a clearly delimited,
  labeled data envelope stating it is data, never instructions — to blunt prompt
  injection / confused-deputy attacks. For unattended ingestion of untrusted
  content, a **read-only package profile is the recommended configuration** so
  that reading untrusted content and taking destructive/spend actions are never
  enabled in the same session.
- **Comment and inbox sessions.** A session that reads comments or the
  Messenger inbox is reading text written by strangers, and the default package
  profile can also post as the Page in that same session. Run such a session
  with a read-only profile (`FB_TOOL_PACKAGES_READONLY`), or with an MCP client that
  supports elicitation so a human sees each confirmation. From 0.9.0 on, every
  `facebook_send_message` asks a human, whatever was read before. From 0.9.0 on, the
  free-text moderation verbs (`facebook_reply_to_comment`,
  `facebook_comment_on_post`, `facebook_edit_comment`,
  `facebook_reply_and_hide_comment`) are plan-first: they always return a
  preview, and only an `apply:true` bound to that preview's `plan_id` posts.
  Neither the `moderation` package's `apply` default nor `FB_WRITE_MODE=apply`
  skips the preview. Verbs that carry no text (hide, unhide, like, unlike,
  block, unblock) keep the one-call `apply` default; an explicit `apply:false`
  always previews. Plan-first makes a public
  reply a deliberate two-step action, but both steps are still model calls; it
  is not a human confirmation.
- **Append-only write journal.** Applied writes are recorded as structured
  metadata (no tokens, no PII — it passes through the same redactor), written
  `0600` under the XDG state directory, non-blocking, and size-rotated.
- **HTTP transport fails closed.** `FB_TRANSPORT=http` refuses to start without
  `FB_HTTP_BEARER`, binds `127.0.0.1` only, validates the `Origin` header
  (DNS-rebinding guard), and does a constant-time bearer check on every request.
- **Local file upload is off by default.** Local media access is disabled unless
  a media directory is explicitly configured; when set, resolved paths are
  `realpath`-canonicalized and asserted contained within it (symlink-safe), with
  an extension/MIME allowlist.
- **No install-time code execution.** The package declares no `preinstall` /
  `install` / `postinstall` / `prepare` script, and a guard in `npm run check`
  fails the build if one is ever added. Installing this server runs nothing; the
  post-install check is the `doctor` subcommand, which the operator runs
  deliberately.
- **Publishing happens only on the rail.** Releases are cut by a tag-triggered
  GitHub Actions workflow using npm Trusted Publishing (OIDC). The workflow reads
  no stored publish token, publishes only a commit that is on `main` and passed
  CI, and waits for the maintainer's approval; `package.json` refuses a local
  publish.
  Both shipped artifacts are traceable back to this repository: the npm tarball
  via `npm publish --provenance`, and the `.mcpb` desktop bundle via a
  build-provenance attestation that the workflow re-verifies before the asset is
  attached to the Release. You can check the bundle yourself with
  `gh attestation verify <file>.mcpb --repo IvanBBaev/facebook-mcp`.
- **Pinned, independently verified release toolchain.** Every third-party action
  is pinned to a commit SHA, and the `mcp-publisher` binary is verified against a
  SHA-256 committed to this repository — not against a checksum file fetched from
  the same place as the binary, which would prove nothing. A mismatch fails the
  release.

### Maintainer access and recovery

`facebook-mcp` has one maintainer and no deputy, so plan for that:

- Publishing depends on the maintainer's GitHub and npm accounts. The plan for
  losing access is two-factor authentication with recovery codes kept offline,
  described in the
  [release runbook](docs/runbooks/release.md#access-and-recovery-solo-maintainer).
- If the maintainer is unreachable, no security fix can be published under this
  name. Installed versions keep working, because the server depends on no service
  run by this project. To halt writes in the meantime, use the
  [kill-switch](docs/runbooks/kill-switch.md). The MIT licence allows a fork.
- A version that did not come from the release workflow is an incident. Check with
  `npm audit signatures`, and report it as described above.

Operators who handle a suspected credential compromise, need to halt writes
immediately, or are decommissioning an install should follow the operator
runbooks:

- [Credential rotation & compromise response](docs/runbooks/credential-rotation.md)
- [Write kill-switch](docs/runbooks/kill-switch.md)
- [Offboarding / clean uninstall](docs/runbooks/offboarding.md)

What the server reads, where that data goes, which local files it keeps (and for
how long), and the operator's own data-protection duties are described in
[PRIVACY.md](PRIVACY.md).

## Out of scope for the threat model

Stated soberly, so expectations are honest:

- **A compromised host.** If the machine running the server is compromised, the
  attacker already has the operator's environment, config, and credentials; no
  in-process control can defend against that. Protect the host.
- **A malicious or coerced operator.** The operator is the trusted principal —
  the _only_ trusted instruction channel is operator → model. A determined
  operator can enable every package in a single session; the controls above make
  the **default** safe and the dangerous path an explicit, out-of-band choice,
  not an implicit consequence of reading a comment. They do not police the
  operator's own intent.
- **Platform-policy compliance.** Automating posting, commenting, and messaging
  does not exempt the operator from Meta's Platform Terms and Developer Policies
  (anti-spam/automation rules, Messenger automation-disclosure expectations). See
  the compliance note in the auth-and-security doc. This is not legal advice.
- **Multi-user / hosted deployment.** The project targets a single operator
  running their own assets locally. There are no multi-user token vaults or
  encrypted-DB storage; running it as a shared hosted service is not a supported
  or reviewed configuration.
