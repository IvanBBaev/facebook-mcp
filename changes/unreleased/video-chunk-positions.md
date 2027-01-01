### Fixed

- **A Page video upload stops before publishing if a chunk response contains conflicting or unreadable byte positions.** A valid fallback position still works, and an accepted chunk without a position still confirms its full byte range.
