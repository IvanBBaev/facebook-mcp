# C03 → integrator: schema budget, `FB_CONFIRM_REQUIRE`

- **Schema budget before wave 2 (OD-4):** `writeResultSchema` costs 896 bytes in `tools/list` and
  `listResultSchema` 333 bytes plus the rows. On all 34 write tools the envelope adds about 30 KB
  to the `all` profile, which is at 174 KB with a target of 110 KB, so each lane that adopts it
  needs `--allow-growth`. Decide whether every write tool declares it or only some.
- **`FB_CONFIRM_REQUIRE=token`** is recommended in SEC-03, but its placement gives C03 only the
  evidence field. It needs `src/core/settings.ts` and `scripts/metadata.config.mjs` and has no
  owner.
