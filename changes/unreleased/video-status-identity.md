### Fixed

- **Video status and upload retries check the reserved video ID.** A mismatched status can no longer mark the requested video ready or skip its remaining bytes. A chunk receipt naming another video stops the upload before publishing.
