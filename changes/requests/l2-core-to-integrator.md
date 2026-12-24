# L2.core → integrator: the older error form in the error catalogue

- **`scripts/gen-metadata.mjs`, then `npm run metadata`:** the text "Two places still use the older form, where
  `code` is the Graph number" (`docs/error-catalog.md`) names `graphError` of `facebook_whoami`. That field now
  carries the unified envelope, so only the Story and Reel failures of the `posts` package are left. If L2.posts
  moves them too, delete the whole sentence and, in C01b, `graphErrorFields`.
