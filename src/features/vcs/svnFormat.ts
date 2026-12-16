/** Subversion working copy format versions (Working Copies Information, Merge From…). */

/** `a` is an older format than `b` (`1.8` < `1.15`). */
export function olderFormat(a: string, b: string): boolean {
  const [am = 0, an = 0] = a.split(".").map(Number);
  const [bm = 0, bn = 0] = b.split(".").map(Number);
  return am < bm || (am === bm && an < bn);
}

/** svn's working copy format numbers, as IntelliJ's `WorkingCopyFormat` names them (and 1.15's). */
const FORMAT_VERSIONS: Record<string, string> = {
  "4": "1.3",
  "8": "1.4",
  "9": "1.5",
  "10": "1.6",
  "29": "1.7",
  "31": "1.8",
  "32": "1.15",
};

/** The Format row's value: the release a copy's format is named after (`31` → `1.8`), or null. */
export function formatVersion(format: string | null): string | null {
  if (!format) return null;
  return format.includes(".") ? format : (FORMAT_VERSIONS[format] ?? null);
}
