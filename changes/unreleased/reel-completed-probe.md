### Fixed

- **Reels can resume after the server received the entire chunk but the reply was lost.** The uploader checks the confirmed byte position on the same upload before continuing. A 5xx response naming the last byte also needs confirmation after the requested wait. A refusal still prevents publication. A lost response body no longer erases an HTTP refusal or the server's requested wait.
