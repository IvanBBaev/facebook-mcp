### Fixed

- **Reels and video stories stop a new upload if the host claims bytes that have never been sent.** The transfer reports a session error before publishing. A rewind can still recover bytes submitted in earlier chunks.
