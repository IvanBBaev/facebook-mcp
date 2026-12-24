# Documentation

Documentation for people who run or use `facebook-mcp`. The
[project README](../README.md) is the entry point: what the server does, its setup, the
settings, the permissions and the full tool list.

Nothing here has been verified against a live Facebook Page yet; see
[verification status](verification.md).

## Get started

| You want to | Read |
| --- | --- |
| Install the server and make a first call | [Setup](../README.md#setup) in the README: the short form, five steps |
| Do the same with every step explained | [Onboarding](runbooks/onboarding.md): Meta app, scopes, `setup-token`, `doctor`, client config, a first safe write, and a table of problems and fixes |
| Copy a client config from a web page | [Documentation site](https://ivanbbaev.github.io/facebook-mcp/) |

## Run it day to day

| You want to | Read |
| --- | --- |
| Set an environment variable | [Environment variables](../README.md#environment-variables) in the README |
| See what a tool does and how risky it is | [Tools](../README.md#tools) in the README |
| Know which permissions a tool needs | [Permissions](../README.md#permissions-you-need-to-grant) in the README |
| Approve deletes, messages and ads spend when your client cannot prompt you | [Known limitations](../README.md#known-limitations) in the README |
| Do the regular maintenance (about every 4 weeks) | [App upkeep](runbooks/app-upkeep.md): Meta changelog, API versions, Data Use Checkup, token expiry, journal size, dependencies |
| Replace a token that is expiring | [Credential rotation](runbooks/credential-rotation.md) |
| Read insights that survive Meta's metric renames | [Stable insights schema](insights-schema.md): the stable keys, their status values and where the tools return them. Not in release 0.8.0 |

## When something goes wrong

| You want to | Read |
| --- | --- |
| Understand an error from a tool | [Error catalog](error-catalog.md): the error codes, what is retried, and what to do |
| Fix a setup that does not work | [It didn't work](runbooks/onboarding.md#it-didnt-work) in the onboarding runbook |
| Stop all writes now | [Kill-switch](runbooks/kill-switch.md) |
| Respond to a leaked token or app secret | [Credential rotation](runbooks/credential-rotation.md) |
| Ask a question or report a bug | [SUPPORT.md](../SUPPORT.md) |
| Report a vulnerability | [SECURITY.md](../SECURITY.md) |

## Decide whether to trust it

| You want to | Read |
| --- | --- |
| See what has been checked against the real Graph API | [Verification status](verification.md), and how to add a result |
| Know the security model and its limits | [SECURITY.md](../SECURITY.md) |
| Know what data is read, where it goes and what stays on disk | [PRIVACY.md](../PRIVACY.md) |
| Know what is maintained, and what happens if that stops | [SUPPORT.md](../SUPPORT.md#maintenance-and-its-end) |
| See what changed between versions | [CHANGELOG.md](../CHANGELOG.md); changes not released yet are in [`changes/unreleased/`](../changes/unreleased/) |
| Remove the server, its credentials and its local files | [Offboarding](runbooks/offboarding.md) |

## Contribute or release

| You want to | Read |
| --- | --- |
| Change the code or the documentation | [CONTRIBUTING.md](../CONTRIBUTING.md) and the [Code of Conduct](../CODE_OF_CONDUCT.md) |
| Run scripted checks against the real API | [Live smoke harness](../scripts/smoke/README.md): needs a test Page |
| Check by hand the three tools that need a second person | [Operator window](runbooks/operator-window.md): message, private reply, block |
| Test the setup with a newcomer | [Onboarding trial](runbooks/onboarding-trial.md): tester and observer protocol, 20-minute target |
| Cut or withdraw a release | [Release](runbooks/release.md) |

All runbooks are also listed in [runbooks/README.md](runbooks/README.md).

## Design records

These are working papers: plans, decisions and reviews, kept public for transparency.
They are **not product documentation** and may be out of date. Where they disagree with
the pages above, the pages above are right.

- [Analysis](analysis/README.md): the analysis written before the first line of code
  (2026-07). Later rounds: [v2](analysis/v2/README.md) and [v3](analysis/v3/README.md),
  which holds the current [roadmap](analysis/v3/04-roadmap-and-risks.md) and the
  [owner decisions](analysis/v3/03-owner-decisions.md).
- [Reviews](reviews/README.md): role reviews of that analysis (2026-07), and of the code
  at 0.8.0 ([v3](reviews/v3/README.md), 2026-10).
- [Tool descriptions](tool-descriptions.md): the rules and measurements used to shorten
  the tool texts for 0.9.
