/**
 * Where an inline `{% … %}` script ends, and which lines can hold a directive. Mirrors
 * `ide-http::parse`: the first `%}` closes a script, and a `###` line always splits the file.
 */

export const METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "TRACE", "CONNECT"];

/** What may start a request line: the HTTP methods, and `GRPC`. */
export const REQUEST_KINDS = [...METHODS, "GRPC"];

/** One line of a script: the offset just past its `%}`, or -1 while it stays open. */
export function scriptEnd(text: string): number {
  const end = text.indexOf("%}");
  return end < 0 ? -1 : end + 2;
}

export const INLINE_SCRIPT = /^\s*[<>]\s+\{%/;

const REQUEST_LINE = new RegExp(
  // An extension method (`PROPFIND`) needs an address after it.
  `^\\s*(?:(?:${REQUEST_KINDS.join("|")})\\s+\\S|[A-Z][A-Z0-9_-]*\\s+(?:https?://|\\{\\{|/)|https?://|\\{\\{|/(?!/))`,
);

/**
 * Whether line `number` (1-based) stands where `import` and `run` are read: not inside a
 * script, and not in the headers or body below a request line.
 */
export function isDirectivePosition(lines: Iterable<string>, number: number): boolean {
  let script: string | null = null;
  let afterRequest = false;
  let inBody = false;
  let templateOpen = false;
  let candidate = false;
  let preScriptClosed = false;
  let line = 0;
  for (const text of lines) {
    if (++line === number) candidate = !script && !afterRequest;
    if (/^\s*###/.test(text)) {
      if (script === "<") return false;
      script = null;
      afterRequest = false;
      inBody = false;
      templateOpen = false;
      continue;
    }
    const open: RegExpExecArray | null = script ? null : INLINE_SCRIPT.exec(text);
    if (open) {
      script = open[0].trimStart()[0]!;
    }
    const rest = open ? text.slice(open[0].length) : text;
    if (script) {
      templateOpen = false;
      const end = scriptEnd(rest);
      if (end < 0) continue;
      if (script === "<") {
        const before = rest.slice(0, end - 2);
        if (rest.slice(end).trim()) return false;
        if (afterRequest && (/(?:^|[^:])\/\//.test(before) || before.lastIndexOf("/*") > before.lastIndexOf("*/")))
          return false;
        preScriptClosed = true;
      }
      script = null;
    } else {
      if (preScriptClosed) {
        const literal = inBody && !/^\s*(?:[<>] |<@ |<>|>>)/.test(rest);
        const pending = scanTemplate(rest, literal && templateOpen);
        if (pending === undefined) return false;
        templateOpen = literal && pending;
      }
      if (afterRequest && !text.trim()) inBody = true;
      if (REQUEST_LINE.test(text)) afterRequest = true;
    }
  }
  return candidate && script !== "<";
}

/** Mirrors ide-http's scan_template. Only literal body lines can share an opener. */
function scanTemplate(line: string, pending: boolean): boolean | undefined {
  const comment = /^\s*(?:#|\/\/)/.test(line);
  let end = scriptEnd(line);
  while (end >= 0) {
    const before = line.slice(0, end - 2);
    line = line.slice(end);
    const suffix = line.trimStart();
    if (
      !comment &&
      !pending &&
      !before.includes("{%") &&
      (!before.trim() || !suffix || suffix.startsWith("//") || suffix.startsWith("/*"))
    )
      return undefined;
    pending = false;
    end = scriptEnd(line);
  }
  return pending || line.includes("{%");
}
