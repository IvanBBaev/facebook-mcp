# D04 → integrator: pull request template

`.github/PULL_REQUEST_TEMPLATE.md` was not in D04's file set and is out of date:

- the layer rule reads `core ← api ← mcp ← tools`; it should read
  `core ← api ← mcp ← tools ← cli ← server`;
- the `npm run check` line omits the install-script guard and the coverage step;
- it has no checkbox for `npm run metadata:check` or for a changelog fragment in
  `changes/unreleased/`.

When GitHub Discussions is enabled (U-A8), update the "Questions" entry in `SUPPORT.md` and add a
contact link to `.github/ISSUE_TEMPLATE/config.yml`.
