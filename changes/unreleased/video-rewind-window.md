### Fixed

- **Page video uploads remember the latest requested byte range when retries run out.** If the server asks for an earlier chunk, a later transfer on the same session sends that range again instead of skipping ahead. Cancelling as that response arrives preserves the requested range without using a retry.
