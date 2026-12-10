/**
 * Linear-time string helpers for request-controlled input.
 *
 * These replace regexes CodeQL flagged as `js/polynomial-redos` (ELEG-233):
 * `/\/+$/` and `/boundary=(.+?)(?:;|$)/` both backtrack quadratically on a long
 * hostile header. Plain string operations cannot.
 */

/** Strip every trailing `/`. Same result as `s.replace(/\/+$/, '')`, in one linear pass. */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return end === s.length ? s : s.slice(0, end);
}

/**
 * The multipart boundary from a Content-Type header, or `null` when there is none
 * (or it is empty). Same result as `/boundary=(.+?)(?:;|$)/` — first `boundary=`,
 * value up to the next `;` — in linear time. Quoting is deliberately not handled,
 * matching the regex it replaces.
 */
export function multipartBoundary(contentType: string): string | null {
  const start = contentType.indexOf('boundary=');
  if (start < 0) return null;
  const from = start + 'boundary='.length;
  const semi = contentType.indexOf(';', from);
  const value = contentType.slice(from, semi < 0 ? undefined : semi);
  return value.length > 0 ? value : null;
}
