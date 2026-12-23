# C06 → integrator: gate resolution, one insights fold, the 1.0 rename table

- **ARC-13, the rest:** the explanation for a disabled tool moved to `ToolRegistry.disabled`. The
  gate per write mode stays in `src/server/handlers.ts`: the rule itself (`writeModeFor`) is already
  in the registry, and what is left is the cache of gate instances, which are built from the clock,
  journal, confirmer and taint latch of one server. Page-token invalidation belongs to
  `PageResolver`, not to the registry. Either accept ARC-13 as closed or open a task for a gate
  factory in `src/mcp/`.
- **L2.insights, `post_insights` into `get_posts_insights`:** an alias is a pure rename. It cannot
  turn `post_id: "1"` into `post_ids: ["1"]` or add `summaries: true`. The lane either makes the
  current argument accept both forms or keeps `post_insights` as a separate deprecated tool in 1.x.
  The same holds for any `comment_id` → `comment_ids` rename.
- **README and `manifest.json`** list canonical names only (`scripts/gen-metadata.mjs` reads
  `PackageSpec.tools`). A migration table of old and new names belongs to the 1.0 docs.
