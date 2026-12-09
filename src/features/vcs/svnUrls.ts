/** Subversion URL helpers shared by the repository browser and Get from VCS. */

export function normalizeSvnUrl(url: string): string {
  const trimmed = url.trim();
  const schemeEnd = trimmed.indexOf("://");
  const minLength = trimmed.startsWith("file:///")
    ? 8
    : schemeEnd >= 0
      ? schemeEnd + 3
      : trimmed.startsWith("/")
        ? 1
        : 0;
  let end = trimmed.length;
  while (end > minLength && trimmed[end - 1] === "/") {
    end -= 1;
  }
  return trimmed.slice(0, end);
}

export function joinSvnUrl(base: string, child: string): string {
  const cleanBase = normalizeSvnUrl(base);
  const segments = child
    .trim()
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment));
  if (!segments.length) return cleanBase;
  const encoded = segments.join("/");
  return cleanBase.endsWith("/") ? `${cleanBase}${encoded}` : `${cleanBase}/${encoded}`;
}

/** Validates an optional SVN revision (`HEAD`, numeric, or `{YYYY-MM-DD}`). */
export function validateSvnRevision(value: string): string | null {
  const rev = value.trim();
  if (!rev) return null;
  if (/^\d+$/.test(rev) || rev.toUpperCase() === "HEAD") return null;
  if (/^\{\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?Z?\}$/.test(rev)) return null;
  return "Enter HEAD, a numeric revision, or {YYYY-MM-DD}";
}
