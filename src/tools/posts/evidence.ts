// `posts` package — what the person approving a write is shown beside the summary
// (SEC-03): the Page, when the post reaches the public, the text and the media about
// to be published, and an excerpt of the post an update or a delete acts on.
//
// Trust. The call's own arguments are `trusted`: they are what the plan binds, not
// something read from Facebook, and as untrusted content every preview would set
// the session taint latch by itself. Text read from Facebook is trusted only when
// Graph says that the post is not published yet: then it is a draft or a scheduled
// post, which only the Page can make, and facebook_list_scheduled_posts returns the
// same text as it is. Any other post may have been written by a visitor.

import type { Redactor, ResolvedPage } from '../../core/index.js';
import type { WriteEvidence } from '../../core/types.js';
import type { PostState, PublishState } from '../../api/posts-write.js';
import {
  MAX_EVIDENCE_ITEMS,
  MAX_EVIDENCE_VALUE_CHARS,
  plainLine,
} from '../../mcp/evidence.js';

/** One link, photo, video or card that goes out with the post. */
export interface OutgoingMedia {
  readonly label: string;
  readonly value: string;
}

/** Items the media of one post may take; the text gets the rest. */
const MAX_MEDIA_ITEMS = 6;
/** Up to this many media, a long URL is shown over several items instead of cut. */
const MAX_SPLIT_MEDIA = 2;

type Mask = Pick<Redactor, 'redactString'>;

function fact(label: string, value: string): WriteEvidence {
  return { label, value, trusted: true };
}

/**
 * A long value over at most `max` items, the last of which says what is missing.
 * Secrets are masked before the cut: half a token no longer looks like one. Lengths
 * are taken after escaping, so hidden characters cannot push text out of sight.
 */
function split(
  redactor: Mask,
  label: string,
  text: string,
  max: number,
  trusted: boolean,
): WriteEvidence[] {
  const parts: string[] = [];
  let rest = Array.from(redactor.redactString(text));
  const next = (): string => {
    let size = Math.min(rest.length, MAX_EVIDENCE_VALUE_CHARS);
    while (
      size > 1 &&
      plainLine(rest.slice(0, size).join('')).length > MAX_EVIDENCE_VALUE_CHARS
    ) {
      size = Math.max(1, Math.floor(size * 0.8));
    }
    const part = rest.slice(0, size).join('');
    rest = rest.slice(size);
    return part;
  };
  while (rest.length > 0 && parts.length < max) parts.push(next());
  let hidden = rest.length;
  if (hidden > 0 && parts.length > 1) hidden += Array.from(parts.pop() ?? '').length;
  return [
    ...parts.map((value, index) => ({
      label: parts.length > 1 ? `${label}, part ${String(index + 1)}` : label,
      value,
      ...(trusted ? { trusted } : {}),
    })),
    ...(hidden > 0 ? [fact('NOT SHOWN', `${String(hidden)} more characters`)] : []),
  ];
}

function mediaEvidence(
  redactor: Mask,
  media: readonly OutgoingMedia[],
): readonly WriteEvidence[] {
  if (media.length <= MAX_SPLIT_MEDIA) {
    const each = MAX_MEDIA_ITEMS / MAX_SPLIT_MEDIA;
    return media.flatMap(({ label, value }) => split(redactor, label, value, each, true));
  }
  const all = media.map(({ label, value }) => fact(label, value));
  if (all.length <= MAX_MEDIA_ITEMS) return all;
  const shown = all.slice(0, MAX_MEDIA_ITEMS - 1);
  return [
    ...shown,
    fact('NOT SHOWN', `${String(all.length - shown.length)} more photos or links`),
  ];
}

function pageFact(page: ResolvedPage): WriteEvidence {
  return fact('Page', `${page.name} (${page.pageId})`);
}

/** The instant of a schedule, in Page time as well when the timezone is known. */
export interface ShownTime {
  readonly utc: string;
  readonly pageLocal: string | null;
  readonly pageTimezone: string | null;
}

function shownTime(time: ShownTime): string {
  return time.pageLocal !== null && time.pageTimezone !== null
    ? `${time.pageLocal} (${time.pageTimezone}) = ${time.utc}`
    : time.utc;
}

/** When the public sees the post. */
export function whenPublic(state: PublishState, time?: ShownTime): string {
  if (state === 'published') return 'at once';
  if (state === 'draft') return 'not now: kept as an unpublished draft';
  return time === undefined ? 'later, on a schedule' : `later: ${shownTime(time)}`;
}

/** What a create publishes, on which Page and when. */
export function publishEvidence(
  redactor: Mask,
  post: {
    readonly page: ResolvedPage;
    readonly when: string;
    readonly texts?: readonly (readonly [label: string, text: string | undefined])[];
    readonly media?: readonly OutgoingMedia[];
  },
): readonly WriteEvidence[] {
  const head = [pageFact(post.page), fact('Public', post.when)];
  const media = mediaEvidence(redactor, post.media ?? []);
  const texts = (post.texts ?? []).filter(
    (entry): entry is readonly [string, string] =>
      entry[1] !== undefined && entry[1] !== '',
  );
  const room = MAX_EVIDENCE_ITEMS - head.length - media.length;
  const each = Math.floor(room / Math.max(1, texts.length));
  return [
    ...head,
    ...texts.flatMap(([label, text]) => split(redactor, label, text, each, true)),
    ...media,
  ];
}

function isUnpublished(state: PostState): boolean {
  return state.isPublished === false;
}

function stateLabel(state: PostState): string {
  if (state.isPublished === true) return 'published';
  if (!isUnpublished(state)) return 'not reported by Facebook';
  return state.scheduledPublishTime === undefined
    ? 'unpublished draft'
    : `scheduled for ${new Date(state.scheduledPublishTime * 1000).toISOString()}`;
}

/** What an update changes. */
export type PostChange =
  | { readonly kind: 'publish_now' }
  | { readonly kind: 'reschedule'; readonly time?: ShownTime }
  | {
      readonly kind: 'edit';
      readonly message?: string;
      readonly isHidden?: boolean;
      readonly isPinned?: boolean;
    };

/**
 * What an update puts in front of the public. Publishing and rescheduling show the
 * text of the post they release. An edit shows the new text; the old text of a
 * published post is only counted, because its author is not known here and quoting
 * it as untrusted would make every edit need a human's approval.
 */
export function updateEvidence(
  redactor: Mask,
  page: ResolvedPage,
  before: PostState,
  change: PostChange,
): readonly WriteEvidence[] {
  const head = [pageFact(page), fact('Post now', stateLabel(before))];
  const old = before.message;
  const quoteOld = (label: string, max: number): readonly WriteEvidence[] =>
    old === undefined
      ? [fact(label, '(no text returned)')]
      : split(redactor, label, old, max, isUnpublished(before));

  if (change.kind !== 'edit') {
    const when =
      change.kind === 'publish_now'
        ? whenPublic('published')
        : whenPublic('scheduled', change.time);
    const intro = [...head, fact('Public', when)];
    return [...intro, ...quoteOld('Post text', MAX_EVIDENCE_ITEMS - intro.length)];
  }
  const flags = [
    ...(change.isHidden !== undefined ? [fact('Hidden', String(change.isHidden))] : []),
    ...(change.isPinned !== undefined ? [fact('Pinned', String(change.isPinned))] : []),
  ];
  if (change.message === undefined) return [...head, ...flags];
  const replaced = isUnpublished(before)
    ? quoteOld('Replaced text', 2)
    : [
        fact(
          'Replaced text',
          old === undefined
            ? '(no text returned)'
            : `${String(Array.from(old).length)} characters, not kept by Facebook`,
        ),
      ];
  const room = MAX_EVIDENCE_ITEMS - head.length - flags.length - replaced.length;
  return [
    ...head,
    ...flags,
    ...(change.message === ''
      ? [fact('New text', '(empty)')]
      : split(redactor, 'New text', change.message, room, true)),
    ...replaced,
  ];
}

/** The post a delete removes: its state, its time and an excerpt of its text. */
export function deleteEvidence(
  page: ResolvedPage,
  before: PostState,
): readonly WriteEvidence[] {
  if (!before.present) {
    return [pageFact(page), fact('Post', 'could not be read; it may already be gone')];
  }
  return [
    pageFact(page),
    fact('Post now', stateLabel(before)),
    fact('Created', before.createdTime ?? '(time not returned)'),
    // The gate cuts it at its item limit, so this is an excerpt.
    before.message === undefined
      ? fact('Post text', '(no text returned)')
      : {
          label: 'Post text',
          value: before.message,
          ...(isUnpublished(before) ? { trusted: true } : {}),
        },
  ];
}
