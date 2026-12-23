# C03 → integrator: `$schema` keys, schema budget, `FB_CONFIRM_REQUIRE`

- **`src/server/schema.ts`**, `toMcpTool` (AUX-11): drop the `$schema` key from the input and the
  output schema. The review places this in C03 because it "owns the schema emission", but the
  emission lives in this integration-owned file, and the change rewrites both `tools/list` goldens,
  which C03 must keep byte-identical. It saves about 52 bytes per schema.
- **Schema budget before wave 2 (OD-4):** `writeResultSchema` costs 896 bytes in `tools/list` and
  `listResultSchema` 333 bytes plus the rows. On all 34 write tools the envelope adds about 30 KB
  to the `all` profile, which is at 174 KB with a target of 110 KB, so each lane that adopts it
  needs `--allow-growth`. Decide whether every write tool declares it or only some.
- **`FB_CONFIRM_REQUIRE=token`** is recommended in SEC-03, but its placement gives C03 only the
  evidence field. It needs `src/core/settings.ts` and `scripts/metadata.config.mjs` and has no
  owner.
