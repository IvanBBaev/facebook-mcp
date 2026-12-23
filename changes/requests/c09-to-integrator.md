# C09 → integrator: hand-written prose and the smoke harness

- **`README.md`** ("Clients that cannot prompt need an operator token") and **`docs/index.html`**
  (the same passage): describe `FB_CONFIRM_TOKEN_MODE=code` and `facebook-mcp confirm` first, the
  static token as deprecated.
- **`scripts/smoke/`**: the harness forwards `FB_CONFIRM_TOKEN` as `confirm_token`, which only
  works in static mode. Have it refuse `FB_CONFIRM_TOKEN_MODE=code` up front (`plan.mjs`), or pin
  `static` in the server child's environment.
- **Owner decision for 1.0:** an unset `FB_CONFIRM_TOKEN_MODE` means `static`, so existing
  installs keep working. SEC-02 recommends static only on request; that is a one-word change of
  the default in `src/core/settings.ts` and breaks those installs.
