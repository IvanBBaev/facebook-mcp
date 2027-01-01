### Fixed

- **Page video retries honor a new chunk size at the same byte offset.** If the upload stalls, the next transfer sends the range the server requested, even after cancellation or retry exhaustion. Without a usable new end position it retries the original range.
