# For the release cut (I32)

- Remove the `version-note` blocks (`grep -rn "version-note" README.md docs`) and the short notes
  about 0.8.0 (`grep -n "0\.8\.0" README.md docs/README.md docs/runbooks/*.md`).
- Second half of D07: move `docs/analysis/`, `docs/reviews/` and `docs/tool-descriptions.md` to
  `docs/internal/` once the v3 documents stop changing (V3-D26).
