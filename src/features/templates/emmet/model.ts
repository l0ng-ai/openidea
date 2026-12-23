/**
 * Emmet, as in IDEA's Settings › Editor › Emmet: abbreviation expansion
 * (`ul>li.item*3` + Tab) in HTML-like, JSX and stylesheet files, and "Update Tag
 * with Emmet" on the enclosing tag. Pure functions over document text; the
 * editor glue lives in `./editor`.
 */
import type { UserConfig } from "emmet";
import { razorContextAt } from "@/editor/core/cm/razor/scan";
import { scanExpressions } from "@/editor/core/cm/svelte/scan";

type Emmet = typeof import("emmet");
let emmet: Emmet | null = null;
let loading: Promise<Emmet> | null = null;

/** Loads the Emmet engine, kept out of start-up; expansion finds nothing until it has. */
export function loadEmmet(): Promise<Emmet> {
  return (loading ??= import("emmet").then(
    (m) => (emmet = m),
    (e: unknown) => {
      loading = null;
      throw e;
    },
  ));
}

export interface EmmetSyntax {
  type: "markup" | "stylesheet";
  syntax: string;
}

/** Languages with markup expansion; `<style>` / `<script>` regions are handled. */
const MARKUP_LANGUAGES = new Set(["html", "vue", "svelte", "django-html", "jinja-html", "razor"]);
const STYLESHEET_LANGUAGES: Record<string, string> = { css: "css", scss: "scss", less: "less", sass: "sass" };
/** Languages with JSX expansion (`.card` → `<div className="card">`); the context comes from the syntax tree. */
export const JSX_LANGUAGES = new Set(["typescriptreact", "javascriptreact"]);

/** Whether `language` files expand Emmet abbreviations. */
export const hasEmmet = (language: string) =>
  MARKUP_LANGUAGES.has(language) || JSX_LANGUAGES.has(language) || language in STYLESHEET_LANGUAGES;

/** Text before the caret that is scanned for context. */
const CONTEXT_LIMIT = 200_000;

function lastMatch(text: string, re: RegExp): number {
  let at = -1;
  for (const m of text.matchAll(re)) at = m.index;
  return at;
}

/** Inside an unclosed `<tag` of `before` (`<tag>` contents excluded). */
function openRegion(before: string, tag: string): RegExpMatchArray | null {
  const open = lastMatch(before, new RegExp(`<${tag}\\b`, "gi"));
  if (open < 0 || open < lastMatch(before, new RegExp(`</${tag}\\b`, "gi"))) return null;
  const head = /^<\w+\b((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(before.slice(open));
  return head;
}

function stylesheetContext(before: string): boolean {
  // Not in a comment, inside a rule, at the start of a declaration.
  if (lastMatch(before, /\/\*/g) > lastMatch(before, /\*\//g)) return false;
  let depth = 0;
  for (const c of before.replace(/"[^"\n]*"|'[^'\n]*'/g, "")) {
    if (c === "{") depth++;
    else if (c === "}") depth = Math.max(0, depth - 1);
  }
  return depth > 0;
}

/** The Emmet syntax at the end of `before` (text up to the caret) in a `language` file, or null for none. */
export function syntaxAt(language: string, before: string): EmmetSyntax | null {
  const text = before.length > CONTEXT_LIMIT ? before.slice(-CONTEXT_LIMIT) : before;
  const css = STYLESHEET_LANGUAGES[language];
  if (css) return stylesheetContext(text) ? { type: "stylesheet", syntax: css } : null;
  if (!MARKUP_LANGUAGES.has(language)) return null;
  // Razor: only in markup, not in C# (`@{ var a = 1; }`) or a comment (`@* … *@`).
  if (language === "razor" && razorContextAt(text, text.length) !== "markup") return null;
  if (lastMatch(text, /<!--/g) > lastMatch(text, /-->/g)) return null;
  // Not inside a Django or Jinja tag, variable or comment (`{% if user|`).
  if (
    (language === "django-html" || language === "jinja-html") &&
    lastMatch(text, /\{[%{#]/g) > lastMatch(text, /[%}#]\}/g)
  )
    return null;
  if (openRegion(text, "script")) return null;
  const style = openRegion(text, "style");
  if (style) {
    const lang = /\blang\s*=\s*["']?(\w+)/i.exec(style[1] ?? "")?.[1]?.toLowerCase();
    const inner = text.slice(lastMatch(text, /<style\b/gi) + style[0].length);
    return stylesheetContext(inner) ? { type: "stylesheet", syntax: STYLESHEET_LANGUAGES[lang ?? ""] ?? "css" } : null;
  }
  // Not inside a tag (`<div cla|`).
  if (text.lastIndexOf("<") > text.lastIndexOf(">")) return null;
  return { type: "markup", syntax: "html" };
}

/** CodeMirror snippet fields (`${1:name}`) for Emmet's tab stops. */
function field(index: number, placeholder: string): string {
  const p = placeholder.replace(/[{}\\]/g, (c) => `\\${c}`);
  return p ? `\${${index}:${p}}` : `\${${index}}`;
}

/** Escapes text so CodeMirror's snippet parser leaves it as is. */
function escapeSnippet(text: string): string {
  return text.replace(/[$#]\{/g, (m) => `${m[0]}\\{`);
}

function config(syntax: EmmetSyntax, fields: boolean): UserConfig {
  return {
    type: syntax.type,
    syntax: syntax.syntax,
    options: {
      "output.field": fields ? field : () => "",
      "output.text": fields ? escapeSnippet : (t: string) => t,
      // Snippets turn leading tabs into the editor's indent unit.
      "output.indent": "\t",
      // JSX has no void elements: `<img />`.
      ...(syntax.syntax === "jsx" ? { "output.selfClosingStyle": "xhtml" as const } : {}),
    },
  };
}

export interface Expansion {
  /** Offsets in the line text. */
  from: number;
  to: number;
  /** CodeMirror snippet template. */
  snippet: string;
}

/** The abbreviation ending at `col` of `line` expanded, or null when there is none. */
export function expandAt(line: string, col: number, syntax: EmmetSyntax): Expansion | null {
  if (!emmet) {
    void loadEmmet().catch(() => {});
    return null;
  }
  const found = emmet.extract(line, col, { type: syntax.type, lookAhead: true });
  if (!found || !found.abbreviation.trim()) return null;
  const abbr = found.abbreviation;
  // A bare number or a closing-tag fragment is never meant as an abbreviation.
  if (/^\d/.test(abbr) || abbr.startsWith("/")) return null;
  let snippet: string;
  try {
    snippet = emmet.default(abbr, config(syntax, true));
  } catch {
    return null;
  }
  // Stylesheets: unknown words expand to themselves (`foo` → `foo: ;`) or nothing.
  if (!snippet || (syntax.type === "stylesheet" && !/[:;]/.test(snippet))) return null;
  return { from: found.start, to: found.end, snippet };
}

// ---------------------------------------------------------------------------
// Update Tag with Emmet

interface Attr {
  name: string;
  /** null for a boolean attribute. */
  value: string | null;
  /** `value` with its Svelte expressions masked. */
  masked: string | null;
  /** "" for an unquoted value, also a missing one (`id=`). */
  quote: string;
  from: number;
  to: number;
}

export interface TagRange {
  name: string;
  /** Start tag `<…>` offsets. */
  from: number;
  to: number;
  attrs: Attr[];
  selfClosing: boolean;
  /** Name offsets of the matching end tag. */
  close: { from: number; to: number } | null;
}

const VOID = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const TAG_RE = /<!--[\s\S]*?-->|<(\/?)([A-Za-z][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
const ATTR_RE = /([^\s=/>"']+)(?:\s*=(?:\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?)?/g;

/** The attributes in `from..to` of `text`, matched on `masked`. */
function parseAttrs(text: string, masked = text, from = 0, to = text.length): Attr[] {
  return [...masked.slice(from, to).matchAll(ATTR_RE)].map((m) => {
    const start = from + m.index;
    const end = start + m[0].length;
    const value = m[2] ?? m[3] ?? m[4] ?? (m[0].endsWith("=") ? "" : null);
    const quote = m[2] !== undefined ? '"' : m[3] !== undefined ? "'" : "";
    const valueEnd = end - quote.length;
    return {
      name: text.slice(start, start + m[1]!.length),
      value: value === null ? null : text.slice(valueEnd - value.length, valueEnd),
      masked: value,
      quote,
      from: start,
      to: end,
    };
  });
}

/** `text` with Svelte's `{…}` and tag comments blanked at the same length: their `>` and quotes are not markup. */
function maskSvelte(text: string): string {
  let out = "";
  let copied = 0;
  for (const { from, to, closed, place } of scanExpressions(text)) {
    if (!closed || place === "component" || place === "directive" || place === "end") continue;
    out += text.slice(copied, from) + (place === "comment" ? " " : "_").repeat(to - from);
    copied = to;
  }
  return out + text.slice(copied);
}

/** The innermost element of a `language` document whose start tag, content or end tag contains `pos`. */
export function enclosingTag(source: string, pos: number, language: string): TagRange | null {
  const text = language === "svelte" ? maskSvelte(source) : source;
  const stack: TagRange[] = [];
  let best: TagRange | null = null;
  const finish = (tag: TagRange, end: number) => {
    if (tag.from <= pos && pos <= end && (!best || tag.from > best.from)) best = tag;
  };
  TAG_RE.lastIndex = 0;
  for (let m = TAG_RE.exec(text); m; m = TAG_RE.exec(text)) {
    const name = m[2];
    if (!name) continue;
    const from = m.index;
    const to = from + m[0].length;
    if (m[1]) {
      const i = stack.map((t) => t.name.toLowerCase()).lastIndexOf(name.toLowerCase());
      if (i < 0) continue;
      // Unclosed elements end where their parent does.
      for (const open of stack.splice(i + 1)) finish(open, from);
      const open = stack.pop()!;
      open.close = { from: from + 2, to: from + 2 + name.length };
      finish(open, to);
      continue;
    }
    if (from > pos && !stack.some((t) => t.from <= pos)) break;
    const attrsFrom = from + 1 + name.length;
    const attrs = parseAttrs(source, text, attrsFrom, attrsFrom + (m[3] ?? "").length);
    const tag: TagRange = { name, from, to, attrs, selfClosing: !!m[4], close: null };
    if (tag.selfClosing || VOID.has(name.toLowerCase())) {
      finish(tag, to);
      continue;
    }
    stack.push(tag);
    // Raw text: skip to the end tag.
    if (/^(script|style|textarea|title)$/i.test(name)) {
      const end = text.slice(to).search(new RegExp(`</${name}\\b`, "i"));
      if (end >= 0) TAG_RE.lastIndex = to + end;
    }
  }
  for (const open of stack) finish(open, text.length);
  return best;
}

export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

/**
 * Edits applying `abbreviation` to `tag`: a leading name renames the element
 * (start and end tag), `.class` adds classes, `#id` and `[attr=value]` set attributes.
 * The rest of the start tag stays as written.
 * Null when the abbreviation is not a single element.
 */
export function updateTagEdits(tag: TagRange, abbreviation: string): TextEdit[] | null {
  const abbr = abbreviation.trim();
  if (!abbr || /[>+^*{]/.test(abbr.replace(/\[[^\]]*\]/g, ""))) return null;
  if (!emmet) return null;
  let html: string;
  try {
    html = emmet.default(abbr, config({ type: "markup", syntax: "html" }, false));
  } catch {
    return null;
  }
  const m = /^<([A-Za-z][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)\/?>/.exec(html);
  if (!m) return null;
  const name = /^[A-Za-z]/.test(abbr) ? m[1]! : tag.name;
  const nameEnd = tag.from + 1 + tag.name.length;
  const edits: TextEdit[] = name === tag.name ? [] : [{ from: tag.from + 1, to: nameEnd, insert: name }];
  let added = "";
  // Names are case-insensitive; the last of `[ID=a id=b]` wins.
  const wanted = new Map(parseAttrs(m[2] ?? "").map((a) => [a.name.toLowerCase(), a]));
  for (const [key, a] of wanted) {
    const old = tag.attrs.find((x) => x.name.toLowerCase() === key);
    // Emmet quotes every value with `"`.
    let value = a.value === null ? "" : `="${a.value}"`;
    if (!old) {
      added += ` ${a.name}${value}`;
      continue;
    }
    if (key === "class" && old.value) {
      const have = old.masked!.split(/\s+/);
      const classes = (a.value ?? "").split(/\s+/).filter((c) => c && !have.includes(c));
      if (!classes.length) continue;
      const quote = classes.some((c) => c.includes("'")) ? '"' : old.quote || '"';
      value = `=${quote}${old.value.trim()} ${classes.join(" ")}${quote}`;
    }
    edits.push({ from: old.from, to: old.to, insert: old.name + value });
  }
  const last = tag.attrs.at(-1);
  const end = last?.to ?? nameEnd;
  // After `id=`, the next attribute would be read as its value.
  const unfinished = last?.value === "" && !last.quote && !wanted.has(last.name.toLowerCase());
  if (added) edits.push({ from: end, to: end, insert: unfinished ? `""${added}` : added });
  if (tag.close && name !== tag.name) edits.push({ from: tag.close.from, to: tag.close.to, insert: name });
  return edits;
}
