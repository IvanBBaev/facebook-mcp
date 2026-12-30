### Fixed

- A cancelled Reel upload stops before the next request. If cancellation interrupts the finish request, verify the reserved video before retrying, even when the caller provides a custom cancellation reason.
- Cancelling a Page video story at the final upload progress update leaves the video unpublished and returns its ID.
