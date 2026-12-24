# I35 → integrator

- **Decision for the owner, before D3.** D-META-4 limits the spend cap to 1 unit of the account
  currency, and the boost smokes use that. Meta sets a minimum campaign spend cap per ad account,
  which may well be higher (not checked). Then the server refuses the preview, D3 cannot run, and
  the owner has to approve a higher cap. The objects are PAUSED, so the cap is not spent.
- **`docs/analysis/v3/05-parallel-task-breakdown.md`.** Row U30 ("L1–L8 and P1–P7") should point to
  the live-gate table in `scripts/smoke/README.md`. Row U-A3 says "on 0.8.0", but the boost smokes
  use the current tool names and need the current `main`.
- **Which checks block 0.9.** The table takes them from the "must pass" list of META §7, which
  SUMMARY.md assigns to U30a. That list was written for 1.0; confirm that all of it blocks 0.9.
