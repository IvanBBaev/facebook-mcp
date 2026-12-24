# Verification status

What has been checked against the real Meta Graph API, by whom and when. The
short answer today: **nothing yet**. This page exists so that you do not have to
infer it from the size of the test suite, and so that a result has a place to go.

Status as of **2026-12-23**, for release 0.8.0 and the current `main`.

## What the words mean

| Term                    | Meaning                                                                                                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Automated tests**     | The code does what the fixtures say. The tests run against fakes and hand-written fixtures, with the network blocked. No fixture is a recording of a real response. |
| **Live report**         | Someone described what the real API did. Useful evidence, but not a check of the code as it is now.                                                               |
| **Verified live**       | A named version ran the listed tools against a real Page (or ad account), the outcome was checked on Facebook, and a public issue or commit records it.           |

A result counts only for the server version and Graph API version it names. A
package is not "verified" because some of its tools were: the entry lists the
tools that ran.

## Packages

| Package      | Automated tests | Verified live     | Date | By | Tools covered | Evidence |
| ------------ | :-------------: | ----------------- | ---- | -- | ------------- | -------- |
| `core`       | yes             | Not verified live | —    | —  | —             | —        |
| `reader`     | yes             | Not verified live | —    | —  | —             | —        |
| `posts`      | yes             | Not verified live | —    | —  | —             | —        |
| `insights`   | yes             | Not verified live | —    | —  | —             | —        |
| `moderation` | yes             | Not verified live | —    | —  | —             | —        |
| `messages`   | yes             | Not verified live | —    | —  | —             | —        |
| `ads`        | yes             | Not verified live | —    | —  | —             | —        |
| `page_admin` | yes             | Not verified live | —    | —  | —             | —        |

The [README tool table](../README.md#tools) lists the tools in each package.

## Setup, clients and transports

| Path                                                                | What automation covers                                                                                                          | Verified by a person against Meta |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `setup-token` and `doctor`                                          | Unit tests against fakes                                                                                                        | Not verified live                 |
| Standard Access without App Review ([onboarding](runbooks/onboarding.md)) | Nothing; the claim comes from Meta's documentation                                                                        | Not verified live                 |
| System-User token                                                   | Unit tests against fakes                                                                                                        | Not verified live                 |
| Start with `npx`                                                    | A CI job packs the server, starts it on Linux, macOS and Windows, and requires `initialize` and a non-empty `tools/list`. No client, no Meta call | Not verified live                 |
| Claude Desktop, Claude Code, VS Code, Cursor, other clients         | Nothing client-specific; the stdio handshake is tested                                                                          | Not verified in any client        |
| `.mcpb` bundle, Claude Code plugin                                  | A CI job builds the bundle; nothing installs it                                                                                 | Not verified                      |
| HTTP transport                                                      | Tests against a real local server, with Graph faked                                                                             | Not verified live                 |
| Onboarding by someone new to the project ([trial](runbooks/onboarding-trial.md)) | Nothing                                                                                                            | No trial recorded                 |

## Live reports so far

Both came from one outside contributor, were opened on 2026-08-30 and describe
Graph API v25.0. Each one exposed a defect. The fixes shipped in 0.8.0 and are
covered by automated tests only: nobody has recorded running the fixed code
against the live API, and the server has since moved to Graph API v26.0.

| Report                                                             | What the live API showed                                                                                          | State                                                     |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| [PR #40](https://github.com/IvanBBaev/facebook-mcp/pull/40)        | `facebook_get_page` failed on a real Page, because it asked for a field Graph does not have (`video_upload_limits`) | Field removed in 0.8.0; the fix is not verified live      |
| [PR #41](https://github.com/IvanBBaev/facebook-mcp/pull/41)        | The insights summary added up daily follower counts, so a week from 881 to 882 followers read as 6166          | Summaries redesigned in 0.8.0; the fix is not verified live |

## Known open questions

Places where the code follows Meta's documentation, or a guess, and only a live
call can settle it:

- Whether the chunked video upload behind `facebook_create_video_post` is
  accepted. It combines parts of two documented upload methods.
- Which insights metric names Meta serves. The names marked ⚠ in the
  [insights schema](insights-schema.md#names-not-confirmed-live-) are the doubtful
  ones.
- Whether a Reel can be deleted through `facebook_delete_post`.
- Whether a photo can be scheduled into an album.
- How Meta treats the bid strategy and targeting that `facebook_boost_post`
  sends.

The [live gate](../scripts/smoke/README.md#live-gate) lists every check with an
id, the way to run it, when it passes and what it blocks. None has been run.

## Add a result

**You use the server on your own Page or in your own client.** Open a
[verification report](https://github.com/IvanBBaev/facebook-mcp/issues/new?template=verification.yml).
"It did not work" is as useful as "it worked". Reading tools are enough; you do
not need to publish anything. Never include tokens, the App Secret, or names and
messages of other people.

**You work from a source checkout and have a test Page.** The
[live smoke harness](../scripts/smoke/README.md) runs scripted checks against the
real API and cleans up after itself where it can. It covers only part of the
tools: `npm run smoke:plan` shows what would run, offline. For sending a message,
a private reply and blocking a person, see the
[operator window](runbooks/operator-window.md) runbook.

**Updating this page.** The maintainer adds a row from a report only when it
names the server version, the Graph API version, the date and the tools, and says
how the outcome was checked. The "By" column holds the reporter's GitHub name, or
"anonymous" if they prefer. A failed run is recorded too. Older entries stay
when a new version is released; they are evidence for the version they name.
