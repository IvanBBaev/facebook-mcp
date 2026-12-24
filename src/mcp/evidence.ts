// Confirmation evidence (SEC-03, task C03): what the human sees beside the
// summary when a write waits for approval — the text of the post about to be
// deleted, its author, the current and the new budget.
//
// The values come from Graph, so a stranger may have written them. An item is
// normalized once, when the plan is stored: secrets masked, every control and
// invisible character spelled out, one line, bounded length. That normalized form
// is what the prompt shows, what the pending file holds and what the one-time
// code is computed over. Text is treated as untrusted unless the item says
// `trusted: true`.
//
// Not re-exported from the `mcp` barrel: a tool fills `WriteAction.evidence` and
// the gate does the rest.

import { createRedactor } from '../core/index.js';
import type { PlanPreview, Redactor } from '../core/index.js';
import type { WriteEvidence } from '../core/types.js';
import { neutralizeDelimiters, taint } from './taint.js';

/** What a tool may supply: facts, or a function of the captured before-state. */
export type EvidenceSource =
  readonly WriteEvidence[] | ((beforeState: unknown) => readonly WriteEvidence[]);

/** Longest value shown, escapes included (SEC-03). */
export const MAX_EVIDENCE_VALUE_CHARS = 200;
/** Longest label shown. */
export const MAX_EVIDENCE_LABEL_CHARS = 40;
/** Items shown; the number left out is stated. */
export const MAX_EVIDENCE_ITEMS = 12;

/**
 * Characters that draw nothing or change how their neighbours are drawn. Wider
 * than the taint escaper, which keeps joiners and direction marks because
 * comments need them: an approval prompt can afford to show those too. One
 * variation selector after a character stays (it picks an emoji's style); runs
 * of them are already escaped by the taint escaper.
 */
const HIDDEN =
  /(?![\uFE00-\uFE0F\u{E0100}-\u{E01EF}])[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu;

/** One line of text with nothing hidden in it; hidden characters read `<U+200B>`. */
export function plainLine(text: string): string {
  // Line breaks first, so an ordinary CRLF does not read as an attack.
  return neutralizeDelimiters(text.replace(/[\t\r\n]+/g, ' '))
    .text.replace(/\s+/g, ' ')
    .replace(
      HIDDEN,
      (char) =>
        `<U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}>`,
    )
    .trim();
}

/**
 * A long text over at most `max` items, then one that says how much is missing: an
 * approver who sees only the start of a text has not seen the text. Secrets are masked
 * before the cut, because half a token no longer looks like one. Lengths are taken
 * after escaping, so hidden characters cannot push text out of sight. When the text
 * does not fit, the last part gives its place to the item that says so.
 */
export function splitEvidence(
  redactor: Pick<Redactor, 'redactString'>,
  label: string,
  text: string,
  max: number,
  trusted?: boolean,
): WriteEvidence[] {
  const parts: string[] = [];
  let rest = Array.from(redactor.redactString(text));
  while (rest.length > 0 && parts.length < max) {
    let size = Math.min(rest.length, MAX_EVIDENCE_VALUE_CHARS);
    while (
      size > 1 &&
      plainLine(rest.slice(0, size).join('')).length > MAX_EVIDENCE_VALUE_CHARS
    ) {
      size = Math.max(1, Math.floor(size * 0.8));
    }
    parts.push(rest.slice(0, size).join(''));
    rest = rest.slice(size);
  }
  let hidden = rest.length;
  if (hidden > 0 && parts.length > 1) hidden += Array.from(parts.pop() ?? '').length;
  return [
    ...parts.map((value, index) => ({
      label: parts.length > 1 ? `${label}, part ${String(index + 1)}` : label,
      value,
      ...(trusted === true ? { trusted } : {}),
    })),
    ...(hidden > 0
      ? [
          {
            label: 'NOT SHOWN',
            value: `the last ${String(hidden)} characters of: ${label}`,
            trusted: true as const,
          },
        ]
      : []),
  ];
}

/** Cut to `max` characters, never inside an escape or a surrogate pair. */
function bound(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  for (const [piece] of text.matchAll(/<U\+[0-9A-F]{4,6}>|./gu)) {
    if (out.length + piece.length > max - 1) break;
    out += piece;
  }
  return `${out}…`;
}

/** Mask every secret `redactor` knows, before anything is cut or escaped. */
export function redactEvidence(
  items: readonly WriteEvidence[],
  redactor: Pick<Redactor, 'redactString'>,
): readonly WriteEvidence[] {
  // Values are typed on trust: Graph data is cast, never validated.
  const mask = (value: unknown): string =>
    redactor.redactString(
      typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value),
    );
  return items.map(({ label, value, trusted }) => ({
    label: mask(label),
    value: mask(value),
    ...(trusted === true ? { trusted } : {}),
  }));
}

/** Masks token-shaped text in evidence that reached the gate without `defineTool`. */
const PATTERN_REDACTOR = createRedactor();

/**
 * The form evidence is stored, shown and signed in; `undefined` for none.
 * Masking runs on the whole text: a token cut in half no longer looks like one.
 */
export function resolveEvidence(
  source: EvidenceSource | undefined,
  beforeState: unknown,
): readonly WriteEvidence[] | undefined {
  const items = typeof source === 'function' ? source(beforeState) : source;
  if (items === undefined || items.length === 0) return undefined;
  const shown = redactEvidence(items.slice(0, MAX_EVIDENCE_ITEMS), PATTERN_REDACTOR).map(
    (item): WriteEvidence => ({
      ...item,
      label: bound(plainLine(item.label), MAX_EVIDENCE_LABEL_CHARS),
      value: bound(plainLine(item.value), MAX_EVIDENCE_VALUE_CHARS) || '(empty)',
    }),
  );
  const hidden = items.length - shown.length;
  return hidden > 0
    ? [...shown, { label: 'Not shown', value: `${String(hidden)} more`, trusted: true }]
    : shown;
}

/** Evidence as a preview returns it: one taint envelope unless all of it is trusted. */
export function previewEvidence(
  items: readonly WriteEvidence[],
): PlanPreview['evidence'] {
  return items.every((item) => item.trusted === true) ? items : taint('unknown', items);
}

/**
 * The evidence as lines for a person. Untrusted text sits between brackets it
 * cannot contain (the escaper replaces them), so it cannot end early and pass
 * the rest off as the server's own words. Empty for no evidence.
 */
export function evidenceLines(evidence: readonly WriteEvidence[] | undefined): string[] {
  if (evidence === undefined || evidence.length === 0) return [];
  const lines = evidence.map(({ label, value, trusted }) =>
    trusted === true
      ? `  ${plainLine(label)}: ${plainLine(value)}`
      : `  ${plainLine(label)} (untrusted content): ⟦${plainLine(value)}⟧`,
  );
  return ['What this write acts on, as read by the server:', ...lines];
}
