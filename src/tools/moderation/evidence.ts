// What the person approving a moderation write is shown beside the summary
// (SEC-03): the text and the URL about to be published, and an excerpt, the author and the
// time of the comment or post the write acts on.
//
// The text to publish is shown here and not in the summary, because the summary
// is journaled and evidence is not (LEG-02).

import type { Redactor } from '../../core/index.js';
import type { WriteEvidence } from '../../core/types.js';
import { isUnreadableState, type CommentState } from '../../api/comments.js';
import { MAX_EVIDENCE_READS, type TargetExcerpt } from '../../api/comment-evidence.js';

/** Characters per evidence item; the gate cuts a value at 200, escapes included. */
const CHUNK_CHARS = 180;
/** Items one outgoing text may take before the rest is only counted. */
const MAX_CHUNKS = 4;
/** Longest author name in a one-line excerpt, so that it cannot push the text out. */
const MAX_AUTHOR_CHARS = 60;

const NOT_READ = 'could not be read';

/** Whether this call previews: every verb with evidence is plan-first. */
export function isPreviewCall(input: {
  readonly apply?: boolean;
  readonly plan_id?: string;
}): boolean {
  return input.apply !== true || input.plan_id === undefined;
}

/**
 * The text this call will publish, over as many items as it needs. `trusted`
 * because it is the bound argument itself and not something read from Facebook:
 * as untrusted content the preview alone would set the session taint latch, and
 * every reply would need a confirmation even in a session that read nothing.
 *
 * Secrets are masked before the text is split: a token cut in half no longer
 * looks like one.
 */
export function outgoingText(
  redactor: Pick<Redactor, 'redactString'>,
  label: string,
  text: string | undefined,
): readonly WriteEvidence[] {
  if (text === undefined) return [];
  const chars = [...redactor.redactString(text)];
  const total = Math.ceil(chars.length / CHUNK_CHARS);
  const shown = Math.min(total, MAX_CHUNKS);
  const items = Array.from({ length: shown }, (_item, i): WriteEvidence => ({
    label: total === 1 ? label : `${label} (${String(i + 1)}/${String(total)})`,
    value: chars.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS).join(''),
    trusted: true,
  }));
  const hidden = chars.length - shown * CHUNK_CHARS;
  return hidden > 0
    ? [
        ...items,
        {
          label: `${label}, not shown`,
          value: `${String(hidden)} more characters`,
          trusted: true,
        },
      ]
    : items;
}

/** The URL Facebook will fetch or show with the write; it can carry data out too. */
export function outgoingUrl(url: string | undefined): readonly WriteEvidence[] {
  return url === undefined
    ? []
    : [{ label: 'Attachment URL', value: url, trusted: true }];
}

/** The comment or post one write acts on: author, time and text, all untrusted. */
export function targetEvidence(
  kind: 'Comment' | 'Post',
  excerpt: TargetExcerpt | undefined,
): readonly WriteEvidence[] {
  if (excerpt === undefined) return [{ label: kind, value: NOT_READ, trusted: true }];
  return [
    { label: `${kind} author`, value: excerpt.authorName ?? '(author not returned)' },
    { label: `${kind} created`, value: excerpt.createdTime ?? '(time not returned)' },
    { label: `${kind} text`, value: excerpt.message ?? '(no text returned)' },
  ];
}

function excerptLine(excerpt: TargetExcerpt): string {
  const author = [...(excerpt.authorName ?? '(author not returned)')]
    .slice(0, MAX_AUTHOR_CHARS)
    .join('');
  const when = excerpt.createdTime ?? '(time not returned)';
  return `${author}, ${when}: ${excerpt.message ?? '(no text returned)'}`;
}

/** The comments a delete will remove: in full for one, one line each for more. */
export function deleteEvidence(
  commentIds: readonly string[],
  states: Readonly<Record<string, CommentState>>,
  excerpts: ReadonlyMap<string, TargetExcerpt>,
): readonly WriteEvidence[] {
  const ids = [...new Set(commentIds)];
  const [only] = ids;
  if (ids.length === 1 && only !== undefined && excerpts.has(only)) {
    return targetEvidence('Comment', excerpts.get(only));
  }
  const items = ids.slice(0, MAX_EVIDENCE_READS).map((id): WriteEvidence => {
    const excerpt = excerpts.get(id);
    const label = `Comment ${id}`;
    if (states[id]?.gone === true) return { label, value: 'already gone', trusted: true };
    if (excerpt === undefined || isUnreadableState(states[id])) {
      return { label, value: NOT_READ, trusted: true };
    }
    return { label, value: excerptLine(excerpt) };
  });
  const hidden = ids.length - items.length;
  return hidden > 0
    ? [
        ...items,
        { label: 'Not shown', value: `${String(hidden)} more comments`, trusted: true },
      ]
    : items;
}
