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
