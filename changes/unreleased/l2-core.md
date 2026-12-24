### Added

- **The doctor names the Page tasks each package needs (META-08),** such as `CREATE_CONTENT` for `posts`, beside the permissions. They come from Meta's documentation. The doctor does not read the granted tasks and says so; `facebook_list_pages` shows them.

### Changed

- **BREAKING: `graphError` in the `facebook_whoami` result is the unified error envelope.** `code` is now a string such as `graph_error`, and Graph's number moved to `graphCode`. New fields are `error`, `category`, `retryable`, `action`, `nextTool` and `retryAfterMs`. The output schema leaves the object open, so a later field cannot make the result invalid.
- **The doctor lists `business_management` as setup-only instead of over-scope (META-11).** A system-user token commonly carries it; no tool uses it. `overScopePermissions` in the report object is unchanged.
- **`facebook_usage` says that each call makes one live Graph read.** `openWorldHint` stays `true` for that reason.

### Fixed

- **`facebook_list_pages` no longer says that any listed Page works "by its raw Page ID".** The other tools accept only the default Page and the Pages the operator configured with `FB_PROFILE_<NAME>_PAGE_ID`, by key or Page ID; the description and the notes now say so. Which Pages the server accepts is unchanged.
