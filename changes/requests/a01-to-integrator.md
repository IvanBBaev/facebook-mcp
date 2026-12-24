# A01 → integrator: budget report, taint latch line, raw Page IDs

- **`profile` and raw Page IDs:** `src/core/pages-registry.ts` accepts a raw Page ID only when it is
  the default Page or belongs to a configured profile. The description and a note of
  `facebook_list_pages` send the model to any listed Page "by its raw Page ID", which then fails with
  "Unknown Page reference". L2.core should correct the text, or the registry should accept such IDs.
