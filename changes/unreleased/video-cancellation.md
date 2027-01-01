### Fixed

- **Cancelling a Page video upload at the last progress update prevents the publish request.** Earlier cancellations stop before another chunk or retry. A cancellation during publication leaves the outcome unconfirmed, even when the caller provides a custom reason. The journal reflects whether publication was attempted, and the same session cannot send a second finish while the first is pending.
