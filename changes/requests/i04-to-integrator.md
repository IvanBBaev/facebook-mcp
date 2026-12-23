# I04 → integrator: two test gaps that keep CI red

I04 makes these failures visible in the annotations. It does not own the files that fix them.

- **`src/mcp/journal.test.ts` (Linux):** cover the `catch` of `enforceMode` in
  `src/mcp/journal.ts` on every POSIX system. The only two tests that reach it need the macOS
  `chflags` and are skipped elsewhere, so Linux leaves 12 lines of the file uncovered. The
  baseline, measured on macOS, says 6 and the tolerance is 1. Mock `chmod` to reject with `EPERM`,
  the way the file already mocks `open` with `syncBuiltinESMExports`. Do not raise the baseline or
  the tolerance: the branch matters most on Linux (`chattr +a`).
- **`src/contract/results.contract.test.ts` (Windows):** `scrub` replaces the export directory
  but keeps the separator after it, so `export.path` is `<export-dir>\page-...` on Windows and
  `<export-dir>/page-...` in `results/export-insights-csv.json`. Normalise that separator.
