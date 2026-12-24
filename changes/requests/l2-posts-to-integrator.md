# L2.posts → integrator: one shared splitter for evidence text

- **What:** `split` in `src/tools/posts/evidence.ts`, `textEvidence` in `src/tools/message-evidence.ts` and
  `outgoingText` in `src/tools/moderation/evidence.ts` all cut a long outgoing text into evidence items.
  Move one of them to `src/mcp/evidence.ts` and use it in the three lanes.
- **Which one:** the posts version masks secrets before it cuts, measures after escaping, and takes the
  number of items from the caller. The moderation version does not measure after escaping, so a comment
  full of hidden characters can be cut inside an item without saying so.
