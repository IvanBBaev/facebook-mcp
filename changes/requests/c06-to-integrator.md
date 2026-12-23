# C06 → integrator: alias cost in the schema budget, gate resolution, one insights fold

- **`scripts/measure-schema.mjs`**, `measureProfiles` (schema budget, before the first wave-2 lane
  declares an alias): measure `createRegistry(packages, settings).listing` instead of `.tools`.
  `tools/list` now advertises `listing`, which is `tools` plus one entry per tool alias. The two are
  equal today, so no ceiling changes. Without the change the budget does not see tool aliases (about
  320 bytes each; about 270 once `$schema` is dropped, `c03-to-integrator.md`). Argument aliases are
  part of the tool's own schema and are measured already.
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
