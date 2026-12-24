# L2.insights → integrator

- **Old tool names in shared files.** They still work through the aliases, so this is wording:
  `src/server/doctor.ts` ("Ask facebook_page_insights"), the comment in `src/tools/index.ts`,
  `scripts/smoke/smokes/insights.smoke.mjs` and `reels.smoke.mjs`, the hand-written
  `docs/analysis/06-tool-catalog.md`, and the terminal example in `docs/index.html`
  (`facebook_post_insights`, deprecated).
- **Lane map.** Add `src/tools/insights-shared.ts` and `src/api/insights-schema.ts` to lane
  `insights` in `docs/analysis/v3/lane-graph.json`. Both count as shared modules today.
- **1.0:** remove `facebook_post_insights` (V3-D23), with `postInsightsArgs` in
  `src/tools/insights.ts` and its row in `TOOL_PERMISSIONS`.
