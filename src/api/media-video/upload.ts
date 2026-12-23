// One-call upload: start, transfer, finish (X10 split of `media-video.ts`).

import { finishVideoUpload } from './finish.js';
import type { UploadVideoInput, UploadVideoResult, VideoUploadDeps } from './model.js';
import { scopeOf } from './options.js';
import { startVideoUpload } from './start.js';
import { transferVideoUpload } from './transfer.js';

// ---------------------------------------------------------------------------
// One-call convenience: start -> transfer -> finish
// ---------------------------------------------------------------------------

/**
 * Run all three phases. A failure anywhere leaves the session in the registry so
 * the caller can report progress or resume; only the phases themselves decide
 * what is retryable.
 */
export async function uploadVideo(
  deps: VideoUploadDeps,
  input: UploadVideoInput,
): Promise<UploadVideoResult> {
  const started = await startVideoUpload(deps, {
    pageId: input.pageId,
    totalBytes: input.data.byteLength,
    ...(input.chunkSize !== undefined ? { chunkSize: input.chunkSize } : {}),
    ...(input.fileName !== undefined ? { fileName: input.fileName } : {}),
    ...scopeOf(input),
  });

  const transferred = await transferVideoUpload(deps, {
    uploadSessionId: started.uploadSessionId,
    data: input.data,
    ...(input.onProgress !== undefined ? { onProgress: input.onProgress } : {}),
    ...scopeOf(input),
  });

  const finished = await finishVideoUpload(deps, {
    uploadSessionId: started.uploadSessionId,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.published !== undefined ? { published: input.published } : {}),
    ...(input.scheduledPublishTime !== undefined
      ? { scheduledPublishTime: input.scheduledPublishTime }
      : {}),
    ...(input.targeting !== undefined ? { targeting: input.targeting } : {}),
    ...scopeOf(input),
  });

  return { ...finished, bytesSent: transferred.startOffset };
}
