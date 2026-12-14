/**
 * `ide-http::parse`: the first `%}` closes a script, and a `###` line always splits the file.
 */

export const METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "TRACE", "CONNECT"];

/** One line of a script: the offset just past its `%}`, or -1 while it stays open. */
export function scriptEnd(text: string): number {
  const end = text.indexOf("%}");
  return end < 0 ? -1 : end + 2;
}

export const INLINE_SCRIPT = /^\s*[<>]\s+\{%/;
