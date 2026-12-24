# Onboarding — zero to a working server

**When to use this.** You have never run `facebook-mcp` before and need a working
install against a Facebook Page you administer. Budget **20 minutes** to
the first tool call (Step 8); most of it is Meta's app UI, not this server.

This runbook covers one setup: **your own Meta app at Standard Access, used by
you, on a Page and ad account you administer.** Meta's documentation says App
Review is not required when everyone who uses the app has a role on it, and you
have one as the app's creator. Advanced Access and App Review matter only when
other people's Pages are involved. They are optional and not covered here.

Nothing in this runbook has been walked end-to-end against a live Page by the
project yet; [verification.md](../verification.md) records what has been. If a
step behaves differently for you, a
[verification report](https://github.com/IvanBBaev/facebook-mcp/issues/new?template=verification.yml)
helps the next reader.

---

## What you will end up with

An env file at the platform config path, mode `0600`:

| Platform    | Path                                                                         |
| ----------- | ---------------------------------------------------------------------------- |
| macOS/Linux | `$XDG_CONFIG_HOME/facebook-mcp/.env` (default `~/.config/facebook-mcp/.env`) |
| Windows     | `%APPDATA%\facebook-mcp\.env`                                                |

> **Windows honesty note.** `0600` has no exact NTFS equivalent. The server
> reports what protection it actually achieved rather than claiming a POSIX mode
> it did not set. On a shared Windows machine, treat the file as readable by
> anything running as you.

The file holds at most five keys — `FB_APP_ID`, `FB_APP_SECRET`,
`FB_ACCESS_TOKEN` (or `FB_SYSTEM_TOKEN`), `FB_PAGE_ID` and `FB_PAGE_TOKEN` — and
only the ones the run could actually resolve. The app secret and both tokens are
in it in clear text, so treat it as a secret; the parent directory is created
`0700` when it does not already exist.

Real environment variables always win over that file, so an MCP client that
injects `FB_*` in its own config overrides it.

---

## Step 1 — Create the Meta app (≈5 min)

Meta changes these screens often, so each item says **what you need to end up
with**. The button and menu names are a guide and may differ from what you see.

1. **An app that can request Page permissions.** Start at
   <https://developers.facebook.com/apps> → **Create app**. If you are asked for
   an app type, pick **Business**: the type cannot be changed later, and Consumer
   apps cannot hold the Page scopes. If you are asked for a use case instead, pick
   the one about managing a Page.
2. **The App ID and App Secret**, normally under App settings → Basic. Step 4
   needs both: the long-lived exchange is a server-side call that needs the pair,
   and without it `setup-token` stops at `exchange` and writes nothing. The secret
   is needed at runtime too: with it every call carries `appsecret_proof`, and
   releases after 0.8.0 do not start without it unless you accept that risk with
   `FB_ALLOW_NO_APPSECRET=1`. Turn on
   **Require App Secret** in the app's advanced security settings as well, and
   Meta refuses a stolen token that is used without that proof.
3. **The app offered in the Graph API Explorer.** If it is missing from the
   Explorer's app list, add the **Facebook Login for Business** product to it.

If what you see does not match:

| You see                                                | Do this                                                                                                     |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Use cases, and none mentions Pages                     | Look for an "Other" choice; it may lead to the app-type question. Pick **Business** there.                  |
| A question about connecting a Business portfolio       | You can skip it for now. Only Step 6 (System-User token) needs a portfolio.                                 |
| A prompt to start App Review or Business Verification  | Not needed for this setup. Continue without it.                                                             |
| A `pages_*` scope from Step 2 missing in the Explorer  | The app has no use case or product that includes it. Add one about Pages (or Messenger, for `pages_messaging`) in the app dashboard, then reload the Explorer. |

**Verify by…** the app appears in the Graph API Explorer's app list, and the
Explorer offers `pages_show_list` among its permissions.

---

## Step 2 — Choose your scopes

Grant only what the packages you actually enable need. `setup-token` refuses
only when a **setup-blocking** scope is missing; a missing package scope is a
warning naming the exact scope and the exact package, because the install still
works with a smaller tool surface.

<!-- BEGIN GENERATED: scopes -->

| Scope                     | Required by package                                                                  | Blocking?                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `pages_show_list`         | `core`, `reader`                                                                     | **yes** — without it `/me/accounts` returns nothing and no Page token can be derived |
| `pages_read_engagement`   | `core`, `reader`, `posts`, `insights`, `moderation`, `messages`, `ads`, `page_admin` | no                                                                                   |
| `pages_read_user_content` | `reader`, `moderation`, `messages`                                                   | no                                                                                   |
| `pages_manage_posts`      | `posts`                                                                              | no                                                                                   |
| `read_insights`           | `insights`                                                                           | no                                                                                   |
| `pages_manage_engagement` | `moderation`                                                                         | no                                                                                   |
| `pages_messaging`         | `moderation`, `messages`                                                             | no                                                                                   |
| `pages_manage_metadata`   | `moderation`, `messages`, `page_admin`                                               | no                                                                                   |
| `ads_read`                | `ads`                                                                                | no                                                                                   |
| `ads_management`          | `ads`                                                                                | no                                                                                   |

<!-- END GENERATED -->

`business_management` is deliberately **not** on that list: no package asks for
it, so neither `setup-token` nor `doctor` will ever mention it. It is a
Business-Settings permission you exercise in Step 6 to assign assets to a system
user, and it has no business riding on the runtime token.

The warnings cross-reference the packages *this install will run* — whatever
`FB_TOOL_PACKAGES` names at the moment you run `setup-token`, or the default
profile (everything except `ads`) when it is unset. So tick `ads_read` /
`ads_management` now if you plan to enable `ads` later; nothing will warn you
about them while the package is unselected.

This table is generated from the same source `doctor` uses, and CI fails if it
drifts. The README's
[Permissions you need to grant](../../README.md#permissions-you-need-to-grant)
lists the same scopes per package and per tool.

---

## Step 3 — Get a short-lived token from the Explorer (≈2 min)

1. Open the [Graph API Explorer](https://developers.facebook.com/tools/explorer/).
2. Select your app, choose a **User** token (not a Page token), and add the
   scopes from Step 2.
3. Generate the token and approve the dialog. If the dialog asks which Pages to
   share, include the Page you want to operate.
4. Copy the token. It expires in **1–2 hours** — that is fine, Step 4 exchanges it.

---

## Step 4 — Run `setup-token` (≈1 min)

The App Secret and the token must not end up in your shell history. Text you
type **as part of a command** does, including the `NAME='value' command` form,
and a command-line argument is also visible to every process on the machine
(`ps`). So let the shell ask for the values, and pass them through the
environment.

**macOS / Linux (bash or zsh).** Paste the whole block, then answer the three
prompts. The parentheses keep the values out of your session: they are gone when
the block ends.

```sh
(
  printf 'App ID: '; read -r FB_APP_ID
  printf 'App Secret (hidden): '; read -rs FB_APP_SECRET; echo
  printf 'Explorer token (hidden): '; read -rs FB_SETUP_TOKEN; echo
  export FB_APP_ID FB_APP_SECRET FB_SETUP_TOKEN
  npx -y @ivanbaev/facebook-mcp setup-token
)
```

**Windows PowerShell.** Run the lines one at a time. `Read-Host` input is not
saved in the command history, but it is shown on the screen; in PowerShell 7.1
or later add `-MaskInput` to hide it.

```powershell
$env:FB_APP_ID = Read-Host 'App ID'
$env:FB_APP_SECRET = Read-Host 'App Secret'
$env:FB_SETUP_TOKEN = Read-Host 'Explorer token'
npx -y @ivanbaev/facebook-mcp setup-token
Remove-Item Env:FB_APP_ID, Env:FB_APP_SECRET, Env:FB_SETUP_TOKEN
```

**From a source checkout,** run `npm run build` first and use
`node build/index.js setup-token` in place of the `npx` line.

To run it again with a flag from the table below, add the flag to the
`setup-token` line. Once the env file exists, the App ID and App Secret are read
from it, so you can leave those two answers empty.

If you already ran a command with a secret in it, remove that line from your
history file, and reset the App Secret in the app dashboard if anyone else can
read the file.

`setup-token --help` prints the usage without running anything. The report's
hints and its `Next step:` line name commands in the form you launched with
(`npx -y @ivanbaev/facebook-mcp …`, `facebook-mcp …` after a global install, or
`node build/index.js …` from a source checkout). Routine info logs are not
printed above the report; warnings and errors still are, and
`FB_LOG_LEVEL=debug` shows everything.

What it does, in order — these are the five step ids the report prints:

1. **input** — takes the token from `FB_SETUP_TOKEN`, or from a positional
   argument if you insisted. No token at all fails here, before any Graph call.
2. **classify** — `/debug_token`: type, app id, granted scopes, expiry. Refuses
   early, with the exact missing scope named, if the token cannot do the job.
3. **exchange** — `grant_type=fb_exchange_token` for a long-lived token
   (**~60 days**, not forever — see Step 6). *Skipped*, not failed, when Graph
   classifies the token as `SYSTEM_USER`: it is already the long-lived
   credential and is written verbatim as `FB_SYSTEM_TOKEN`.
4. **pages** — `/me/accounts` lists the Pages you administer and resolves the
   Page token for the one you selected. It reads **one page of at most 100
   results** and never follows `paging.next`, so with more Pages than that only
   the first window is considered — and the report says so rather than claiming
   a Page outside it does not exist.
5. **write** — writes the env file atomically at `0600` and prints **which keys**
   it wrote. Token values are never printed, logged, or echoed.

Useful flags:

| Flag                | Effect                                                          |
| ------------------- | --------------------------------------------------------------- |
| `--page=<id>`       | Pick the Page explicitly. Omit it and a *unique* Page — unique within the window the `pages` step listed — is auto-selected. Several Pages and no flag pins **none**: the server refuses to guess which Page you meant, and warns instead of failing. An id it cannot see *is* a failure, and the report lists the ids it can. |
| `--no-write` / `--dry-run` | Run everything and report what *would* be written. Nothing touches disk. |
| `--force`           | Overwrite an existing env file. The file is **replaced, never merged** — anything you hand-added to it is lost. |
| `--env-file=<path>` | Write somewhere else (useful for a per-project file).            |

The `=` is not optional. Flags are matched whole, so `--page 111` is read as an
unknown option (ignored, with a warning naming the option) *plus* a positional
token — and the run then tries to classify `111` as your access token. Every
argument that does not start with `-` is taken as the token.

Exit codes: `0` when no step failed, `2` when one did — the report names the step
and what to do about it. `1` is reserved for a process that could not produce a
report at all. Warnings never change the exit code: several Pages and no
`--page` still exits `0`, with an env file that has no Page pinned.

**Verify by…** the report's **Run** block says `status: completed` (the failure
word is `INCOMPLETE`) and its **Env file** block says `status: written`. The
`Next step:` line at the bottom is printed on every run, successful or not, so it
is not on its own a sign that anything worked.

---

## Step 5 — Confirm with `doctor`

```sh
npx -y @ivanbaev/facebook-mcp doctor
```

The report goes to stderr and the command exits `0` whatever it finds (add
`--strict` to make it a gate).
If the token check itself cannot reach Graph (network fault, a Meta 5xx or a
throttle), the report says `TOKEN NOT CHECKED` and the metric and ad-account
probes are shown as `skipped` rather than retried over the same connection —
fix the connection and re-run.

The doctor never throws for an auth or scope problem — it *reports*. Read the
permission × package matrix: every package you intend to use should be usable.
`ads` is **off by default**; enable it with `FB_TOOL_PACKAGES` and set
`FB_AD_ACCOUNT_ID` before the ad-account health line means anything.

**Verify by…** every package you plan to use shows as usable, and the token
expiry is the ~60-day one from Step 4 rather than the Explorer's 1–2 hours.

---

## Step 6 — Upgrade to a System-User token (recommended)

A long-lived user token still expires in ~60 days, and it dies when you change
your Facebook password. The **only** genuinely non-expiring credential is a
System-User token:

1. Claim the app into a **Business portfolio** (Business Settings → Apps → Add).
2. In the same Business Settings, create a **system user** with the *Admin* role.
3. Assign the **Page** — and the **ad account**, if you enable `ads` — as assets
   to that system user, with the tasks you need.
4. **Generate new token** for the system user, selecting the same scopes.
5. Run the Step 4 block again with `setup-token --force` and give it this token
   at the token prompt. `setup-token` recognises a `SYSTEM_USER` token, skips the
   exchange, writes it as `FB_SYSTEM_TOKEN` and re-pins the Page. `--force` is
   needed because the env file from Step 4 is already there. (You can instead
   add `FB_SYSTEM_TOKEN` to the env file in an editor; it takes precedence over
   `FB_ACCESS_TOKEN` and `FB_PAGE_TOKEN`.)

Meta still recommends the 60-day variant plus scheduled rotation — see
[credential-rotation.md](credential-rotation.md).

---

## Step 7 — Point your MCP client at it (≈3 min)

The server reads the env file from Step 4 on every start, so the client config
needs **no** `env` block. (If you add one, a non-blank value there overrides the
file; a blank one does not.) The server speaks stdio; stdout is reserved for the
protocol, so **all** diagnostics go to stderr.

**Claude Code:**

```sh
claude mcp add facebook -- npx -y @ivanbaev/facebook-mcp
```

That registers it for the current project directory; add `--scope user` for
every project. Start `claude` and run `/mcp` — `facebook` should be listed as
connected.

**Claude Desktop:** Settings → Developer → **Edit Config** opens
`claude_desktop_config.json` (macOS `~/Library/Application Support/Claude/`,
Windows `%APPDATA%\Claude\`). Merge in:

```json
{
  "mcpServers": {
    "facebook": {
      "command": "npx",
      "args": ["-y", "@ivanbaev/facebook-mcp"]
    }
  }
}
```

Save, then **quit Claude Desktop completely and start it again** — it reads the
file only at launch. Claude Desktop does not load your shell profile: if Node
comes from nvm / fnm / asdf and the server shows as failed, put the absolute
path from `which npx` in `command`.

For the `.mcpb` bundle, leave every credential field in its settings form blank
to use the env file.

Other clients: the README's **client compatibility matrix** lists where each one
keeps its config; the `command` / `args` pair is the same everywhere.

**Verify by…** the client lists the `facebook_*` tools.

---

## Step 8 — First tool call (≈1 min)

Ask the client, in plain words: *"Run facebook_whoami."* Approve the tool call
if the client asks.

**Verify by…** the result reports your token type (`USER` or `SYSTEM_USER`),
`valid: true`, the granted scopes and the acting Page. That is a working
install. A follow-up *"List my Facebook Pages"* (`facebook_list_pages`) is a
good second check.

---

## Step 9 — Your first safe write (≈5 min)

Most writes happen in two steps: the first call returns a **preview** and changes
nothing, and a second call with `apply: true` performs it. This step does that
once with an **unpublished draft**, which visitors do not see.

> **Not every tool previews first.** The `moderation` package applies at once by
> default for the actions that carry no text: hide, unhide, like, unlike, block
> and unblock. In release 0.8.0 and older, public replies, comments and comment
> edits also apply at once; they became preview-first after 0.8.0. To get a
> preview for **every** write, add the line `FB_WRITE_MODE=plan` to the env file
> and restart the client. Do this before you let an agent moderate a real Page.

1. **Preview.** Ask the client: *"With facebook_create_post, preview a post that
   says 'facebook-mcp test'. Set published to false. Do not apply it."* The
   result contains, among other fields:

   ```json
   {
     "status": "preview",
     "applied": false,
     "tool": "facebook_create_post",
     "tier": "reversible",
     "pageId": "<your page id>",
     "planId": "<plan id>",
     "summary": "Create a text post on Page <your page id> as an unpublished draft.",
     "notPerformedNotice": "This was a dry run — nothing was posted and no photo was uploaded.",
     "nextStep": "To perform it, call facebook_create_post again with the same arguments plus apply:true and plan_id:\"<plan id>\"."
   }
   ```

2. **Check it.** `pageId` is the Page you meant, and `summary` says *as an
   unpublished draft*. If it says *immediately*, stop: `published` was not set to
   `false`, and applying would publish the post. The plan expires after five
   minutes; after that, preview again.
3. **Apply.** Ask: *"Apply that plan."* The client repeats the call with the same
   arguments plus `apply: true` and the `plan_id`. Success is `status: applied`
   and a `postId` in the result. If the call times out or the result is not
   `applied`, do **not** repeat it. The draft may exist anyway, so look for it
   among the Page's drafts in Meta Business Suite first.
4. **Read it back.** Ask: *"Read that post with facebook_get_post."* A draft does
   not appear in `facebook_list_posts`.
5. **Clean up.** Ask: *"Preview deleting that post with facebook_delete_post"*,
   check the post id, then ask to apply it. Deleting is irreversible, so you must
   also confirm it yourself, outside the conversation:
   - If your client supports MCP elicitation, it shows you a prompt. Approve it.
   - If not, the call returns `confirmation_denied` and nothing is deleted. Set
     up one of the two confirmation routes in the README's
     [Known limitations](../../README.md#known-limitations), or delete the draft
     by hand in Meta Business Suite.

**Verify by…** the delete result says `status: applied`, or the draft is gone
from Meta Business Suite.

To publish for real, leave out `published: false`. A post that goes live
immediately always needs a `plan_id` from a preview of that same call, even with
`FB_WRITE_MODE=apply`.

---

## It didn't work

| Symptom                                                        | Cause                                                                    | Fix                                                                          |
| -------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `input` failed, "no short-lived token supplied"                | `FB_SETUP_TOKEN` was unset or blank and no token argument was given.      | Redo Step 3 and pass the token through the env var. Nothing was called and nothing was written. |
| `classify` failed, "Graph did not answer the token check"      | Graph was not reached (network, proxy, a Meta outage) — the token was never assessed. | Do not regenerate it. Fix the connection (and any `HTTPS_PROXY`) and rerun Step 4 while the Explorer token is still valid. |
| `classify` failed, "token is not valid"                        | The Explorer token already expired (1–2 hours).                          | Generate a fresh one and rerun Step 4.                                       |
| `classify` failed, `pages_show_list` missing                   | The scope was not ticked in the Explorer.                                 | Re-tick it, regenerate, rerun. This one is genuinely blocking.               |
| `classify` failed, "this is already a Page token"              | You copied a Page token, not a User token.                                | Choose a **User** token in the Explorer. (A Page token needs no exchange at all — set `FB_PAGE_TOKEN`, `FB_PAGE_ID` and `FB_APP_SECRET` by hand and run `doctor`.) |
| `exchange` failed, "cannot exchange without app credentials"   | `FB_APP_ID` / `FB_APP_SECRET` are not set.                                | Answer the first two prompts of the Step 4 block with the values from App settings → Basic, and rerun. Nothing was written — an unexchanged Explorer token would be dead within the hour. |
| `pages` OK, "0 Page(s) found; none selected"                   | The token holder has no role on any Page; or, for a System-User token, the Page is not assigned to it as an asset; or the token was generated for a different app than the one the Page runs through. `pages_show_list` is *not* the cause — `classify` already verified it. | Not a failure: the run exits `0` and the env file holds the runtime token, without `FB_PAGE_ID` / `FB_PAGE_TOKEN`. Fix the role or the asset assignment, then rerun with `--force`. |
| `pages` OK, "N Page(s) found; none selected"                   | More than one Page and no `--page=<id>`. The server refuses to guess which Page you meant. | Also not a failure: exit `0`, env file written with no Page pinned, and a warning saying so. Rerun with **both** `--page=<id>` and `--force` — the file this run just wrote is itself the "already exists" that would block the second run. |
| `pages` failed, "Page … is not among the Pages this token can see" | The `--page=<id>` you gave is not in the listing.                     | Use one of the ids the failure detail lists. If the summary instead says *first 100 Pages … Graph reported more*, your Page is outside the single window this flow reads: pin it by hand with `FB_PAGE_ID` / `FB_PAGE_TOKEN`. |
| `write` failed, "env file already exists"                      | An env file is already there and `--force` was not given.                 | Rerun with `--force` — but note it **replaces** the file, it does not merge. This is a failed step, so the run exits `2`. |
| The server exits at start, `[no-app-secret]`                   | `FB_APP_SECRET` is in neither the env file nor the client's `env` block.  | Add it (App settings → Basic), or set `FB_ALLOW_NO_APPSECRET=1` to run without `appsecret_proof`. `doctor` works meanwhile. |
| Everything green, but the client shows no tools                | The client was not restarted, injects its own env, or runs a different binary (Claude Desktop does not see an nvm-managed `npx`). | Restart the client fully; run `doctor` through the *same* command the client uses; use an absolute `command` path. |
| A write only returns a preview (`status: preview`)              | Plan mode, the default for `posts`, `messages`, `ads` and `page_admin`.    | That is intended. Check the preview, then repeat the call with `apply: true` and the returned `plan_id` (Step 9). |
| A delete, a direct message or an ads write returns `confirmation_denied` | The client cannot prompt you, and no `FB_CONFIRM_TOKEN` route is set up.   | See the README's [Known limitations](../../README.md#known-limitations). `FB_WRITE_MODE` never bypasses this. |
| A moderation action happened without a preview                 | `moderation` applies text-free actions at once by default.                 | Set `FB_WRITE_MODE=plan` in the env file and restart the client. |
| Ads tools missing entirely                                     | The `ads` package is off by default.                                      | Add `ads` to `FB_TOOL_PACKAGES` and set `FB_AD_ACCOUNT_ID`.                  |

## Related

- [../verification.md](../verification.md) — what has been checked against Meta.
- [credential-rotation.md](credential-rotation.md) — rotating or revoking a token.
- [kill-switch.md](kill-switch.md) — halting all write activity immediately.
- [offboarding.md](offboarding.md) — clean uninstall and local-state deletion.
- [../analysis/04-auth-and-security.md](../analysis/04-auth-and-security.md) —
  why the token strategy is what it is.
