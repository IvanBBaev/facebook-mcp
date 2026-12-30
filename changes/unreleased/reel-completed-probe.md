### Fixed

- **Reels can resume after the server received the entire chunk but the reply was lost.** The uploader checks the confirmed byte position on the same upload before continuing. A 5xx response that claims completion or refuses a chunk while reporting progress needs confirmation after the requested wait. Conflicting byte positions on a failed transfer trigger a fresh position check. Conflicts on a successful reply or on that check stop the transfer before publishing. A lost response body no longer erases an HTTP refusal or the server's requested wait.
- Rejected progress notifications no longer leave unhandled errors during Reels and resumable video uploads.
