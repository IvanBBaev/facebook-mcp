# D09 → integrator: descriptive display name (LEG-12) and board status

1. **Display name.** Decision LEG-12 keeps the package id and asks for a descriptive display
   name. "Facebook Pages MCP" still leads with the trademark. The value is in
   `scripts/metadata.config.mjs`, an integration-only file, so D09 did not change it.

   **Request:** set `identity.displayName` to `MCP server for Facebook Pages`, use the same
   words in `shortDescription` and in `alternateName` in `scripts/gen-site.mjs`, then run
   `npm run metadata`. The hand-written page title, the Open Graph titles in
   `docs/index.html` and the `aria-label` of `docs/assets/og-banner.svg` should follow.

2. **Board.** Mark D09 and I31 done in `docs/analysis/v3/05-parallel-task-breakdown.md`.
