# D05 → integrator: shortened release notes can leave `<details>` open

`cutAtEntry` in `scripts/release-rail.mjs` cuts a long section before a bullet. If the cut falls
inside a `<details>` block, the closing tag is lost, and the "These notes are shortened" line and the
contributor list that GitHub appends are hidden inside the collapsed block.

- **Seen with:** `node scripts/release-rail.mjs notes --version 0.8.0 …` (the cut is inside "Fixed").
- **Effect today:** none. 0.8.0 is already released, and the rail keeps the body of an existing
  release. It matters for the next long section that uses the "summary first, detail collapsed"
  format (OD-6).
- **Change:** after the cut, append one `</details>` for every block still open, and add a case to
  `src/release-rail.test.ts`. If the cut removes every entry of a block, drop the empty block with its
  heading.
