# D07 → integrator

1. **`scripts/metadata.config.mjs`, `FB_TOOL_PACKAGES`:** the default says "all packages except `ads`" and the
   description says "`ads` is opt-in". `page_admin` is opt-in too. Correct both and run `npm run metadata`.
2. **`docs/runbooks/app-upkeep.md` §5:** add that journal entries also age out after
   `FB_JOURNAL_RETENTION_DAYS` days (default 90, C14; not in 0.8.0).
3. **`docs/insights-schema.md`:** "it ships in 1.0" uses the old release label; it is 0.9 (V3-D13).
4. **`scripts/check-doc-env.mjs`:** add `docs/README.md` to `ENV_DOCS`.
5. **Deprecations in 1.0 or 2.0?** Phase C in `docs/analysis/v3/04-roadmap-and-risks.md` and task C04b remove the
   0.9 deprecations in 1.0. The startup warnings, the environment table and the changelog fragments promise the
   old names through 1.x. The README roadmap no longer promises the removal in 1.0; please settle the plan.
6. **When the next release is cut:** besides the `version-note` blocks, README has short notes to remove. Find
   them with `grep -n "0\.8\.0" README.md docs/README.md`.
7. **Second half of D07:** move `docs/analysis/`, `docs/reviews/` and `docs/tool-descriptions.md` to
   `docs/internal/` once the v3 documents stop changing (DX-20).
