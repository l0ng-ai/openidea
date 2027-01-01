/** Response body presentation: content kind detection and pretty-printing. */
import { tx } from "@/platform/i18n";
import { formatJsonText } from "@/platform/losslessJson";

export type BodyKind = "json" | "xml" | "html" | "text";

const mediaType = (contentType: string | null | undefined) => (contentType ?? "").split(";", 1)[0]!.toLowerCase();

const OPEN_TAG = /^<[\p{L}_:][\p{L}\p{M}\p{N}_.:·-]*[\s>/]/u;

export function bodyKind(contentType: string | null | undefined, body: string): BodyKind {
  const ct = mediaType(contentType);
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
  if (t.startsWith("<?xml") || OPEN_TAG.test(t)) return "xml";
  return "text";
}

/** Pretty-printed JSON with numeric values kept exact (BIGINT ids, high-precision decimals); other bodies as received. */
export function prettyJson(body: string): string {
  try {
    return formatJsonText(body, 2, true) ?? body;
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

/** Open elements a start tag ends when their own end tag was left out, as `<li>` ends the item before it. */
const HTML_ENDS = new Map<string, readonly string[]>();
const ends = (tags: string, closed: string) => {
  for (const tag of tags.split(" ")) HTML_ENDS.set(tag, closed.split(" "));
};
ends(
  "address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup main menu nav ol p pre search section summary table ul",
  "p",
);
ends("hr", "p option optgroup");
ends("li", "li p");
ends("dt dd", "dt dd p");
ends("option", "option");
ends("optgroup", "option optgroup");
ends("rt rp", "rt rp");
ends("td th", "td th");
ends("tr", "tr td th caption colgroup");
ends("tbody thead tfoot", "tbody thead tfoot tr td th caption colgroup");
ends("colgroup", "caption colgroup");
ends("body", "head");

const OPTIONAL_END_HTML = new Set([...HTML_ENDS.values()].flat());

const words = (s: string) => new Set(s.split(" "));
const TABLE_PARTS = words("caption colgroup thead tbody tfoot tr td th");
const LIST_ITEMS = words("li dt dd");
const HTML_ISLANDS = words("button foreignobject desc title");
/** Elements that hide every open element around them. */
const HTML_ROOTS = words("table template object applet marquee");
/** Elements that hide an open element around them from a tag inside: `</li>` in a nested list leaves the outer item open. */
const HTML_SCOPE = new Map([
  ["p", HTML_ISLANDS],
  ["li", words("ul ol menu foreignobject")],
  ["option", words("select datalist")],
  ["optgroup", words("select")],
  ["rt", words("ruby")],
  ["rp", words("ruby")],
]);

/** Whether a tag inside `el` cannot end an open `target` around `el`. */
function hidesFromTag(el: string, target: string, endTag: boolean): boolean {
  if (HTML_ROOTS.has(el)) return true;
  if (TABLE_PARTS.has(target)) return false;
  // `<li>` ends the item before it through an unclosed inline element, `<div>` or `<p>`, not through a `<section>`.
  if (!endTag && LIST_ITEMS.has(target))
    return (HTML_ENDS.has(el) || HTML_ISLANDS.has(el)) && !["address", "div", "p"].includes(el);
  return HTML_SCOPE.get(target)?.has(el) ?? false;
}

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
 * With `impliedEnds`, elements whose end tag is omitted end where an HTML parser ends them.
 */
export function prettyMarkup(body: string, html = false, indent = "  ", impliedEnds = html): string {
  // Split into tags / comments / text; keep whitespace-sensitive HTML elements in one token.
  const tokens: string[] = [];
  // A quoted attribute value may hold `>`; an unclosed quote falls back to the first `>`.
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<(?:[^>"']|"[^"]*"|'[^']*')+>|<[^>]+>|[^<]+|</g;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    const tok = m[0];
    const name = /^<\s*([\w:.-]+)/.exec(tok)?.[1]?.toLowerCase();
    if (html && name && VERBATIM_HTML.has(name) && !tok.endsWith("/>")) {
      const closer = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "gi");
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
  const stack: string[] = [];
  const pad = () => indent.repeat(stack.length);
  const nameOf = (t: string) => /^<\/?\s*([^\s/>]+)/.exec(t)?.[1]?.toLowerCase() ?? "";
  const optional = (name: string) => impliedEnds && OPTIONAL_END_HTML.has(name);
  /** Any heading's end tag ends the open heading: `<h1>Title</h2>`. */
  const sameElement = (a: string, b: string) => a === b || (impliedEnds && /^h[1-6]$/.test(a) && /^h[1-6]$/.test(b));
  /** Index in `stack` of the innermost `target` that a tag here can end, or -1. */
  const indexOf = (target: string, endTag: boolean): number => {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (sameElement(stack[i]!, target)) return i;
      if (impliedEnds && hidesFromTag(stack[i]!, target, endTag)) return -1;
    }
    return -1;
  };
  /** Index in `stack` of the outermost element that the tag `t` ends, or -1. */
  const endedBy = (t: string): number => {
    if (t.startsWith("</")) return indexOf(nameOf(t), true);
    const closed = (impliedEnds && HTML_ENDS.get(nameOf(t))) || [];
    const found = closed.map((target) => indexOf(target, false)).filter((i) => i >= 0);
    return found.length ? Math.min(...found) : -1;
  };
  const isTag = (t: string | undefined) => !!t && (/^<[!?/]/.test(t) || OPEN_TAG.test(t));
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
      const at = endedBy(tok);
      const name = nameOf(tok);
      // `<a><div></a></div>`: the end tag of an inline element or a form leaves the blocks inside it open.
      const misnested =
        impliedEnds &&
        (!HTML_ENDS.has(name) || name === "form") &&
        name !== "html" &&
        stack.slice(at + 1).some((el) => HTML_ENDS.has(el) && !optional(el));
      if (at >= 0) stack.splice(at, misnested ? 1 : stack.length - at);
      out.push(pad() + tok);
      continue;
    }
    const name = nameOf(tok);
    const ended = endedBy(tok);
    if (ended >= 0) stack.length = ended;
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
        else if (OPEN_TAG.test(child) && !child.endsWith("/>")) open++;
      }
      out.push(pad() + tokens.slice(start, i + 1).join(""));
      continue;
    }
    // `<a>text</a>` and `<a></a>` on one line, and `<li>text` when its end tag is omitted.
    const next = tokens[i + 1];
    const text = next !== undefined && !isTag(next) ? next : "";
    const after = text ? tokens[i + 2] : next;
    const start = pad() + tok;
    if (after?.startsWith("</") && sameElement(nameOf(after), name)) {
      out.push(start + text.trim() + after);
      i += text ? 2 : 1;
      continue;
    }
    stack.push(name);
    if (optional(name) && (after === undefined || (isTag(after) && endedBy(after) >= 0))) {
      stack.pop();
      out.push(start + text.trim());
      if (text) i++;
      continue;
    }
    out.push(start);
  }
  return out.join("\n");
}

export function prettyBody(kind: BodyKind, body: string, contentType?: string | null): string {
  switch (kind) {
    case "json":
      return prettyJson(body);
    case "xml":
      return prettyMarkup(body, false);
    case "html":
      // XHTML is parsed as XML, where every element has its end tag.
      return prettyMarkup(body, true, "  ", !mediaType(contentType).includes("xhtml"));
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

/** Size shown for a response: a lower bound when reading stopped at the history cap without `Content-Length`. */
export function formatResponseSize(response: { size: number | null; sizeAtLeast?: boolean }): string {
  if (response.sizeAtLeast) return tx("more than 256 MB");
  return formatSize(response.size);
}

export function formatMs(value: number | null): string {
  const ms = value ?? 0;
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}
