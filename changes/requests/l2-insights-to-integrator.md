# L2.insights → integrator

- **After `facebook_get_posts_insights` reads a period and a window:** remove `facebook_post_insights` (V3-D23), with `postInsightsArgs` in
  `src/tools/insights.ts` and its row in `TOOL_PERMISSIONS`.
