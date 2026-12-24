# Support

`facebook-mcp` is a single-maintainer, best-effort open-source project. Support
is provided through GitHub on a time-available basis. The target is a first
response **within 7 days**; that is an intention, not an SLA. Please use the right
channel below so issues stay searchable and triage stays sane.

## Before you ask

- **Anything about using the server** — start with the [README](README.md) and the
  [documentation index](docs/README.md).
- **Setup problems** — the
  [onboarding runbook](docs/runbooks/onboarding.md#it-didnt-work) has a table of
  symptoms, causes and fixes.
- **Facebook errors** — the [error catalog](docs/error-catalog.md) says what each
  error means and what to do.
- **Operator procedures** — the runbooks in
  [`docs/runbooks/`](docs/runbooks/README.md) cover credential rotation, halting
  writes, and clean uninstall.
- **What has been tried for real** — [`docs/verification.md`](docs/verification.md)
  says which parts have been checked against the live Graph API.
- **Diagnostics** — run the doctor / `facebook_whoami` flow first
  (`npx -y @ivanbaev/facebook-mcp doctor`); it reports token type, validity,
  scopes, expiry, and which tools will and won't work. Its output (with secrets
  redacted) is exactly what a good bug report needs.
- **"Why does it work this way?"** — the
  [design records](docs/README.md#design-records) hold the reasoning. They may be out
  of date.

## Where to get help

Everything goes through the
[issue forms](https://github.com/IvanBBaev/facebook-mcp/issues/new/choose), except
security. Issues are public.

- **Bugs** → [bug report](https://github.com/IvanBBaev/facebook-mcp/issues/new?template=bug_report.yml).
  Include the server version, Node version, OS, transport, and relevant
  **redacted** logs.
- **Questions** → [question](https://github.com/IvanBBaev/facebook-mcp/issues/new?template=question.yml).
  GitHub Discussions is not enabled on this repository, so issues are the place
  to ask.
- **Feature requests and ideas** →
  [feature request](https://github.com/IvanBBaev/facebook-mcp/issues/new?template=feature_request.yml);
  describe the problem and which tool area it touches.
- **"It works" or "it does not work" with a client or a real Page** →
  [verification report](https://github.com/IvanBBaev/facebook-mcp/issues/new?template=verification.yml).
- **Security vulnerabilities** → do **not** file a public issue. Follow
  [SECURITY.md](SECURITY.md).
- **Behaviour of another participant** → see how to report it privately in the
  [Code of Conduct](CODE_OF_CONDUCT.md#reporting).

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for the dev
workflow and the single check gate.

## What is committed to stay maintained

A single maintainer cannot promise the whole surface forever, so the scope of
that promise was fixed **before** launch rather than after enthusiasm ran out
(see the post-launch checkpoints in
[`docs/analysis/08-roadmap.md`](docs/analysis/08-roadmap.md)):

- The **minimum maintained core** is `core` + `reader` + `posts` + `insights`.
  These packages get bug fixes and Meta-changelog upkeep for as long as the
  project stays published on npm.
- `moderation`, `messages`, `ads` and `page_admin` ship on the same terms as
  everything else today, but they are the packages a scope reduction would touch first.
- The project is measured **once** against a pre-committed adoption bar. The first
  date was 2026-11-25. On 2026-10-30 it was replaced, because the project was
  listed in too few places for the result to mean much: the measurement now happens
  **30 days after the project is submitted to further MCP directories**, which has
  no date yet. The bar is at least 3 issues or pull requests from other people, a
  median of 100 npm downloads a week over 4 weeks, and more than 50 directory
  referrers or plugin installs. Issues and confirmed installs count for more than
  downloads. The full text is
  [decision V3-D1](docs/analysis/v3/03-owner-decisions.md#v3-d1-adoption-checkpoint-outcome).
- If the bar is not met, the declared outcome is a **downgrade to a personal
  tool**: the minimum core keeps being maintained, the rest becomes as-is unless
  the maintainer uses it. That is a reduction in support, not a deletion —
  nothing is unpublished and the MIT licence keeps every fork viable.

This is written down so you can plan around it. If a package outside the minimum
core is load-bearing for you, say so in an issue — usage that is visible is
usage that counts at the checkpoint.

## Maintenance and its end

One person maintains this project in their spare time, next to other work. No
number of hours is promised. When time is short, this is kept working first, in
this order:

1. Security fixes, for the latest release only (see [SECURITY.md](SECURITY.md#supported-versions)).
2. The pinned Graph API version, before Meta retires it.
3. The core Page tools: the minimum maintained core above.

New features and the other packages wait.

If the maintainer decides to stop, this is what happens:

- A notice at the top of the README says that the project is no longer maintained.
- The npm package is marked deprecated, so that every new install shows a warning.
  Nothing is unpublished, and installed versions keep working until Meta retires the
  Graph API version they use.
- The GitHub repository is archived: still public, but read-only, with no new issues,
  pull requests or security fixes.
- The code stays under the MIT licence, so anyone may fork it and continue under
  another name.

## If the maintainer is unavailable

The steps above need the maintainer. There is no deputy, and nobody else can publish
under this package name. Plan for that before you depend on the server:

- **What you installed keeps working.** The server needs no service run by this
  project, only Meta's API. It does target a fixed Graph API version, and Meta
  retires versions over time.
- **Pin the version** you tested (`npx -y @ivanbaev/facebook-mcp@<version>`), so
  that a new release never reaches you unreviewed.
- **You can stop all writes yourself** with the
  [kill-switch](docs/runbooks/kill-switch.md), and remove the server and its
  credentials with the [offboarding runbook](docs/runbooks/offboarding.md).
- **You can fork it.** The MIT licence allows you to continue it and publish it
  under another name.

[SECURITY.md](SECURITY.md#maintainer-access-and-recovery) covers what this means
for security fixes and how access to the accounts is recovered.

## Funding the maintenance

The project is MIT-licensed and free, with no paid tier and no commercial
support offering. Maintenance happens in the maintainer's own time, so tips are
welcome:

- **[GitHub Sponsors](https://github.com/sponsors/IvanBBaev)** — one-off or
  recurring, no platform fee.
- **[Ko-fi](https://ko-fi.com/ivanbbaev)** — quick one-off support, no account
  needed.
- **[Donatree](https://donatr.ee/ivanbbaev/)** — every donation method on one
  page, including local payment options.

To be explicit: **donating buys no priority and no SLA.** Sponsored and
unsponsored issues are triaged the same way. Starring the repository, writing a
reproducible bug report, or telling another Page admin about the project helps
just as much as money.

## Privacy: nothing phones home

This is worth restating because it shapes what "support" can even see. The
project is **local-first with no telemetry**: it collects nothing, sends nothing
to the maintainer, and reaches only three Meta hosts (`graph.facebook.com`,
`graph-video.facebook.com`, `rupload.facebook.com`) — never any endpoint owned by
this project. There is no usage data, no crash reporting, and no phone-home of
any kind. When you file an issue, **you** choose exactly what to share, and you
must redact tokens and secrets before sharing anything.
