/** Response body presentation: content kind detection and pretty-printing. */
import { formatJsonText } from "@/platform/losslessJson";

export type BodyKind = "json" | "xml" | "html" | "text";

export function bodyKind(contentType: string | null | undefined, body: string): BodyKind {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("json")) return "json";
  if (ct.includes("html")) return "html";
  if (ct.includes("xml")) return "xml";
  const t = body.trimStart();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      JSON.parse(body);
      return "json";
    } catch {
      return "text";
    }
  }
  if (/^<!doctype html|^<html[\s>]/i.test(t)) return "html";
  if (t.startsWith("<?xml") || /^<[A-Za-z][\w:.-]*[\s>/]/.test(t)) return "xml";
  return "text";
}

/** Pretty-printed JSON with numeric values kept exact (BIGINT ids, high-precision decimals); other bodies as received. */
export function prettyJson(body: string): string {
  try {
    return formatJsonText(body) ?? body;
  } catch {
    return body;
  }
}

const VOID_HTML = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const VERBATIM_HTML = new Set(["script", "style", "pre", "textarea"]);

/** Match whole attributes so a quoted example of xml:space is just text. */
function preservesSpace(tag: string): boolean {
  if (!tag.includes("xml:space")) return false;
  for (const attr of tag.matchAll(/\s([^\s=]+)\s*=\s*("[^"]*"|'[^']*')/g)) {
    if (attr[1] === "xml:space") return attr[2]!.slice(1, -1) === "preserve";
  }
  return false;
}

/**
 * Re-indents XML / HTML by tag nesting. Text-only elements stay on one line;
 * `<script>` / `<style>` / `<pre>` / `<textarea>` contents and comments are kept as written.
 */
export function prettyMarkup(body: string, html = false, indent = "  "): string {
  // Split into tags / comments / text; keep whitespace-sensitive HTML elements in one token.
  const tokens: string[] = [];
  // A quoted attribute value may hold `>`; an unclosed quote falls back to the first `>`.
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<(?:[^>"']|"[^"]*"|'[^']*')+>|<[^>]+>|[^<]+|</g;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    const tok = m[0];
    const name = /^<\s*([\w:.-]+)/.exec(tok)?.[1]?.toLowerCase();
    if (html && name && VERBATIM_HTML.has(name) && !tok.endsWith("/>")) {
      const closer = new RegExp(`</${name}`, "gi");
      closer.lastIndex = re.lastIndex;
      const close = closer.exec(body)?.index ?? -1;
      const end = close < 0 ? body.length : body.indexOf(">", close) + 1 || body.length;
      tokens.push(body.slice(m.index, end));
      re.lastIndex = end;
      continue;
    }
    tokens.push(tok);
  }
  if (!tokens.length) return body;
  const out: string[] = [];
  let depth = 0;
  const pad = () => indent.repeat(Math.max(0, depth));
  const isTag = (t: string | undefined) => !!t && /^<[!?/\w]/.test(t);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!isTag(tok)) {
      const text = tok.trim();
      if (text) out.push(pad() + text);
      continue;
    }
    if (tok.startsWith("<!") || tok.startsWith("<?")) {
      out.push(pad() + tok);
      continue;
    }
    if (tok.startsWith("</")) {
      depth--;
      out.push(pad() + tok);
      continue;
    }
    const name = /^<\s*([\w:.-]+)/.exec(tok)?.[1]?.toLowerCase() ?? "";
    const raw = html && VERBATIM_HTML.has(name);
    if (raw || tok.endsWith("/>") || (html && VOID_HTML.has(name))) {
      out.push(pad() + tok);
      continue;
    }
    // Keep the entire subtree verbatim: indentation inside it would also change its text.
    if (!html && preservesSpace(tok)) {
      const start = i;
      let open = 1;
      while (open && i + 1 < tokens.length) {
        const child = tokens[++i]!;
        if (child.startsWith("</")) open--;
        else if (/^<[\w:.-]/.test(child) && !child.endsWith("/>")) open++;
      }
      out.push(pad() + tokens.slice(start, i + 1).join(""));
      continue;
    }
    // `<a>text</a>` and `<a></a>` on one line.
    const next = tokens[i + 1];
    const after = tokens[i + 2];
    if (next !== undefined && !isTag(next) && after?.startsWith("</")) {
      out.push(pad() + tok + next.trim() + after);
      i += 2;
      continue;
    }
    if (next?.startsWith("</")) {
      out.push(pad() + tok + next);
      i += 1;
      continue;
    }
    out.push(pad() + tok);
    depth++;
  }
  return out.join("\n");
}

export function prettyBody(kind: BodyKind, body: string): string {
  switch (kind) {
    case "json":
      return prettyJson(body);
    case "xml":
      return prettyMarkup(body, false);
    case "html":
      return prettyMarkup(body, true);
    default:
      return body;
  }
}

export function formatSize(value: number | null): string {
  const bytes = value ?? 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatMs(value: number | null): string {
  const ms = value ?? 0;
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}
