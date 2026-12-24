# A01 → integrator: shared arguments, budget report, taint latch line

- **Shared argument texts:** 13,520 of the 19,179 B that `instructions` lets go are in
  `src/tools/shared.ts` and `src/mcp/export-file.ts`, which no lane owns. The exact old and new texts
  are in [`docs/tool-descriptions.md`](../../docs/tool-descriptions.md#shared-arguments-one-integrator-change-not-a-lane).
  One integration task should apply them. If it runs before the lanes and lowers the ceilings, the
  lanes lose the credit: count each lane against its size at `796ffbd`, or lower the ceilings after
  the last lane. The new `confirm_token` text also has to fit I06 (`FB_CONFIRM_REQUIRE`).
- **`scripts/measure-schema.mjs`:** report the size of `instructions` per profile beside
  `tools/list` (`buildInstructions` in `build/server/instructions.js`). It should not count against
  the `tools/list` ceilings: `src/server/instructions.test.ts` holds its own limit of 2,000 B.
- **Taint latch (SEC-01):** no tool sets `outbound` yet, so `instructions` does not mention that an
  outbound write needs a human after untrusted content was read. When the first lane sets it, add
  that sentence to `writeSection` in `src/server/instructions.ts`. About 25 B are free in the
  longest configuration, so another sentence has to get shorter.
- **`profile` and raw Page IDs:** `src/core/pages-registry.ts` accepts a raw Page ID only when it is
  the default Page or belongs to a configured profile. The description and a note of
  `facebook_list_pages` send the model to any listed Page "by its raw Page ID", which then fails with
  "Unknown Page reference". L2.core should correct the text, or the registry should accept such IDs.
