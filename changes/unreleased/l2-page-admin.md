### Added

- **The approval of a Page profile edit shows the current value beside the new one** for every changed field (SEC-03). Long texts are split into parts, and what does not fit is counted.

### Changed

- **BREAKING: every apply of `facebook_update_page_profile` needs a human's approval (SD-1).** Its tier is now `irreversible`, because the edit overwrites the public profile and Facebook keeps no old version. Preview and apply with `plan_id` is no longer enough: the client asks its user, or the operator supplies `confirm_token`. With a client that cannot prompt and without `FB_CONFIRM_TOKEN` the edit is refused with `confirmation_denied`. `FB_WRITE_MODE` does not change this.
- **`facebook_update_page_profile` advertises `destructiveHint: true`** and is an outbound write (SEC-01).
