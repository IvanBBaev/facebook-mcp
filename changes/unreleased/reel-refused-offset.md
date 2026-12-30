### Fixed

- **`facebook_create_reel` stops before publishing when a rejected upload chunk also claims progress.** A rejection that requests an earlier byte can still resume the same upload.
