# C09 → L2.posts: hint on `confirmation_denied`

- **File:** `src/tools/posts/errors.ts`, the `WriteGateError` branch.
- **Change:** give `confirmation_denied` its own hint, for example "Follow the error above, then
  repeat the same call with the same plan_id. Do not re-plan unless it says to."
- **Reason:** the default hint tells the model to run a fresh preview. With
  `FB_CONFIRM_TOKEN_MODE=code` a new preview is a new plan, so the code the operator just read
  would not match. The error text itself is right; only the hint contradicts it.
