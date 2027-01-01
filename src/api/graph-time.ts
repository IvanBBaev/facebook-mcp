/**
 * An ISO-8601 date-time carrying an EXPLICIT offset (`Z`, `+0000`, `+05:30`).
 * Anything else is refused before it reaches `Date.parse`, which reads an
 * offset-less date-time in the server's LOCAL zone and turns bare numbers and
 * month names (`"12"`, `"July 28"`) into dates in 2001 — either one a confident
 * epoch that would shift, or invent, the 24-hour window verdict (CC-MSG-1).
 */
const GRAPH_TIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

/**
 * Parse a Graph timestamp (`2026-07-28T10:00:00+0000`) to epoch ms. Returns
 * `undefined` for anything unparseable or zone-less rather than propagating
 * `NaN` or guessing a zone — and takes `unknown`, because the declared `string`
 * is only a cast (CC-NET-2).
 */
export function parseGraphTime(value: unknown): number | undefined {
  if (typeof value !== 'string' || !GRAPH_TIME.test(value)) return undefined;
  // Graph emits `+0000`; normalize to the `+00:00` form every engine accepts.
  const normalized = value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms) || value.slice(11, 13) === '24') return undefined;
  // Date.parse rolls September 31 into October. Check the written day before
  // applying the offset, which can legitimately cross midnight.
  const day = value.slice(0, 10);
  return new Date(day).toISOString().slice(0, 10) === day ? ms : undefined;
}
