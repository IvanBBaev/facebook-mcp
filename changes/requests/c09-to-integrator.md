# C09 → integrator: the default confirm mode in 1.0

- **Owner decision for 1.0:** an unset `FB_CONFIRM_TOKEN_MODE` means `static`, so existing
  installs keep working. SEC-02 recommends static only on request; that is a one-word change of
  the default in `src/core/settings.ts` and breaks those installs.
