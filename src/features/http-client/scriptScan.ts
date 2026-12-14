/**
 * Where an inline `{% … %}` script ends, and which lines can hold a directive. Mirrors
 * `ide-http::parse`: the first `%}` closes a script, and a `###` line always splits the file.
 */

export const METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "TRACE", "CONNECT"];

/** One line of a script: the offset just past its `%}`, or -1 while it stays open. */
export function scriptEnd(text: string): number {
  const end = text.indexOf("%}");
  return end < 0 ? -1 : end + 2;
}

export const INLINE_SCRIPT = /^\s*[<>]\s+\{%/;

const REQUEST_LINE = new RegExp(`^\\s*(?:(?:${METHODS.join("|")})\\s+\\S|https?://|\\{\\{|/(?!/))`);

/**
 * Whether line `number` (1-based) stands where `import` and `run` are read: not inside a
 * script, and not in the headers or body below a request line.
 */
export function isDirectivePosition(lines: Iterable<string>, number: number): boolean {
  let script: string | null = null;
  let afterRequest = false;
  let candidate = false;
  let closed = false;
  let line = 0;
  for (const text of lines) {
    if (++line === number) candidate = !script && !afterRequest;
    if (/^\s*###/.test(text)) {
      if (script === "<") return false;
      script = null;
      afterRequest = false;
      continue;
    }
    const open: RegExpExecArray | null = script ? null : INLINE_SCRIPT.exec(text);
    if (open) {
      script = open[0].trimStart()[0]!;
    }
    const rest = open ? text.slice(open[0].length) : text;
    if (script) {
      const end = scriptEnd(rest);
      if (end < 0) continue;
      if (script === "<") {
        const before = rest.slice(0, end - 2);
        if (rest.slice(end).trim()) return false;
        if (afterRequest && (/(?:^|[^:])\/\//.test(before) || before.lastIndexOf("/*") > before.lastIndexOf("*/")))
          return false;
        closed = true;
      }
      script = null;
    } else {
      if (closed && unmatchedClose(rest)) return false;
      if (REQUEST_LINE.test(text)) afterRequest = true;
    }
  }
  return candidate && script !== "<";
}

function unmatchedClose(line: string): boolean {
  let end = scriptEnd(line);
  while (end >= 0) {
    const before = line.slice(0, end - 2);
    line = line.slice(end);
    const suffix = line.trimStart();
    if (!before.includes("{%") && (!before.trim() || !suffix || suffix.startsWith("//") || suffix.startsWith("/*")))
      return true;
    end = scriptEnd(line);
  }
  return false;
}
