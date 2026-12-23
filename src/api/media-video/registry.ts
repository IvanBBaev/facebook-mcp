// In-process upload session registry (CC-MEDIA-1) (X10 split of `media-video.ts`).

import { sessionLostError } from './errors.js';
import type {
  UploadSessionInit,
  UploadSessionPatch,
  UploadSessionRegistry,
  UploadSessionRegistryDeps,
  VideoUploadSession,
} from './model.js';
import { normalizeTtl } from './options.js';

// ---------------------------------------------------------------------------
// Session registry
// ---------------------------------------------------------------------------

/**
 * Create an in-memory upload session registry. State lives in the closure, so two
 * factories never share sessions and nothing survives the process (CC-MEDIA-1).
 */
export function createUploadSessionRegistry(
  deps: UploadSessionRegistryDeps,
): UploadSessionRegistry {
  const ttlMs = normalizeTtl(deps.ttlMs);
  const sessions = new Map<string, VideoUploadSession>();

  const evictExpired = (): readonly string[] => {
    const now = deps.clock.now();
    const evicted: string[] = [];
    for (const [id, session] of sessions) {
      if (now - session.updatedAt > ttlMs) {
        sessions.delete(id);
        evicted.push(id);
      }
    }
    return evicted;
  };

  return {
    ttlMs,

    create(init: UploadSessionInit): VideoUploadSession {
      const now = deps.clock.now();
      const startOffset = init.startOffset ?? 0;
      const session: VideoUploadSession = {
        uploadSessionId: init.uploadSessionId,
        pageId: init.pageId,
        totalBytes: init.totalBytes,
        startOffset,
        endOffset:
          init.endOffset ?? Math.min(startOffset + init.chunkSize, init.totalBytes),
        chunkSize: init.chunkSize,
        phase: 'started',
        resumes: 0,
        createdAt: now,
        updatedAt: now,
        ...(init.videoId !== undefined ? { videoId: init.videoId } : {}),
      };
      sessions.set(session.uploadSessionId, session);
      return session;
    },

    get(uploadSessionId: string): VideoUploadSession | undefined {
      evictExpired();
      return sessions.get(uploadSessionId);
    },

    update(
      uploadSessionId: string,
      patch: UploadSessionPatch,
    ): VideoUploadSession | undefined {
      evictExpired();
      const current = sessions.get(uploadSessionId);
      if (current === undefined) return undefined;
      const next: VideoUploadSession = {
        ...current,
        ...(patch.startOffset !== undefined ? { startOffset: patch.startOffset } : {}),
        ...(patch.endOffset !== undefined ? { endOffset: patch.endOffset } : {}),
        ...(patch.phase !== undefined ? { phase: patch.phase } : {}),
        ...(patch.resumes !== undefined ? { resumes: patch.resumes } : {}),
        ...(patch.videoId !== undefined ? { videoId: patch.videoId } : {}),
        ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
        updatedAt: deps.clock.now(),
      };
      sessions.set(uploadSessionId, next);
      return next;
    },

    remove(uploadSessionId: string): boolean {
      return sessions.delete(uploadSessionId);
    },

    list(): readonly VideoUploadSession[] {
      evictExpired();
      return [...sessions.values()];
    },

    evictExpired,

    size(): number {
      evictExpired();
      return sessions.size;
    },
  };
}

export function requireSession(
  sessions: UploadSessionRegistry,
  uploadSessionId: string,
): VideoUploadSession {
  const session = sessions.get(uploadSessionId);
  if (session === undefined) throw sessionLostError(uploadSessionId);
  return session;
}

export function requireUpdate(
  sessions: UploadSessionRegistry,
  uploadSessionId: string,
  patch: UploadSessionPatch,
): VideoUploadSession {
  const session = sessions.update(uploadSessionId, patch);
  if (session === undefined) throw sessionLostError(uploadSessionId);
  return session;
}
