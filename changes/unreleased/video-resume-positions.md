### Fixed

- **Page video uploads no longer skip bytes on malformed start or recovery positions.** An unreadable start position stops the upload before any bytes are sent. After a chunk failure an invalid status offset leaves the last confirmed byte position intact.
