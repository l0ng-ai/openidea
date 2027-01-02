/**
 * Emmet, as in IDEA's Settings › Editor › Emmet: abbreviation expansion
 * (`ul>li.item*3` + Tab) in HTML-like, JSX and stylesheet files, and "Update Tag
 * with Emmet" on the enclosing tag. Pure functions over document text; the
 * editor glue lives in `./editor`.
 */
import type { UserConfig } from "emmet";
import { bladeMarkup } from "@/editor/core/cm/blade";
import { razorContextAt } from "@/editor/core/cm/razor/scan";
import { escapeSnippetText } from "@/editor/core/cm/snippetBraces";
import { scanExpressions } from "@/editor/core/cm/svelte/scan";
import { useEmmetSettings } from "./store";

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
const MARKUP_LANGUAGES = new Set(["html", "blade", "vue", "svelte", "django-html", "jinja-html", "gohtml", "razor"]);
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
  if (language === "blade") {
    const markup = bladeMarkup(before);
    return markup === null ? null : syntaxAt("html", markup);
  }
  const text = before.length > CONTEXT_LIMIT ? before.slice(-CONTEXT_LIMIT) : before;
  const css = STYLESHEET_LANGUAGES[language];
  if (css) return stylesheetContext(text) ? { type: "stylesheet", syntax: css } : null;
  if (!MARKUP_LANGUAGES.has(language)) return null;
  // Razor: only in markup, not in C# (`@{ var a = 1; }`) or a comment (`@* … *@`).
  if (language === "razor" && razorContextAt(text, text.length) !== "markup") return null;
  if (lastMatch(text, /<!--/g) > lastMatch(text, /-->/g)) return null;
  // Not inside a Django, Jinja or Go template tag, variable or comment (`{% if user|`).
  if (
    (language === "django-html" || language === "jinja-html" || language === "gohtml") &&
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

/** CSS property names in Emmet's stylesheet snippets, e.g. `m` → `margin`, `c` → `color:${1:#000}`. */
let cssPropertyNames: Set<string> | null = null;

function knownCssProperties(engine: Emmet): Set<string> {
  if (cssPropertyNames) return cssPropertyNames;
  const names = new Set<string>();
  for (const value of Object.values(engine.resolveConfig({ type: "stylesheet", syntax: "css" }).snippets)) {
    const match = /^([a-z][a-z-]*)(?:\s*:|$)/.exec(value);
    if (match) names.add(match[1]!);
  }
  return (cssPropertyNames = names);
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
    const userConfig = config(syntax, true);
    // Emmet's stylesheet.strictMatch drops full property names (`margin`, `color`), so reject only
    // expansions that introduce a property the stylesheet snippets do not define.
    if (syntax.type === "stylesheet" && !useEmmetSettings.getState().expandUnknown) {
      const resolved = emmet.resolveConfig(userConfig);
      const nodes = emmet.parseStylesheet(abbr, resolved);
      const known = knownCssProperties(emmet);
      if (nodes.some((node) => node.name !== undefined && !known.has(node.name))) return null;
      snippet = emmet.stringifyStylesheet(nodes, resolved);
    } else {
      snippet = emmet.default(abbr, userConfig);
    }
  } catch {
    return null;
  }
  // Stylesheets: unknown words expand to themselves (`foo` → `foo: ${0};`) unless rejected above, or nothing.
  if (!snippet || (syntax.type === "stylesheet" && !/[:;]/.test(snippet))) return null;
  return { from: found.start, to: found.end, snippet };
}

// ---------------------------------------------------------------------------
// Surround with Emmet

/** Elements an abbreviation may repeat, except one per line: `p*99999999` or `ul*>li*` would freeze the IDE. */
const MAX_REPEAT = 10_000;
/** What Emmet itself turns into an `href` when it wraps it with `a`. */
const LINK_RE = /^(?:(?:(?:https?:|ftp:|file:)?\/\/|(?:www|ftp)\.)\S*|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,5})$/;
/** Stands for a `"` of the wrapped text, which has to be escaped only in an attribute. */
const QUOTE = "\uE002";

/**
 * `text` wrapped with `abbreviation` as a CodeMirror snippet: in the innermost element, or line
 * by line in one with a `*` without a count (`ul>li*`). Null when the abbreviation is not valid
 * or has no place for the text.
 */
export function wrapWithAbbreviation(abbreviation: string, text: string, syntax: EmmetSyntax): string | null {
  const abbr = abbreviation.trim();
  if (!emmet || !abbr || /^\d/.test(abbr)) return null;
  const engine = emmet.default;
  const operators = abbr.replace(/\\[\s\S]|\{[^}]*\}|\[[^\]]*\]/g, "");
  const parts = /\*(?!\d)/.test(operators)
    ? text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
    : [text];
  const repeat = [...operators.matchAll(/\*(\d*)/g)].reduce((n, m) => n * (m[1] ? Number(m[1]) || 1 : parts.length), 1);
  if (repeat > Math.max(MAX_REPEAT, parts.length)) return null;
  const base = config(syntax, true);
  const wrap = (wrapped: string[]) =>
    engine(abbr, {
      ...base,
      text: wrapped,
      options: {
        ...base.options,
        "output.text": escapeSnippetText,
        // Otherwise `a` gets an empty `href` without a tab stop.
        "markup.href": LINK_RE.test(text),
      },
    });
  try {
    // Emmet drops the text (`lorem`), repeats it (`!`) or puts it into a void element (`br`).
    const probe = wrap(parts.map((_, i) => `\uE000${i}\uE001`));
    const found = [...probe.matchAll(/\uE000(\d+)\uE001(?:\s*<\/([^>]*)>)?/g)];
    const placed =
      new Set(found.map((m) => m[1])).size === parts.length &&
      // `$#` puts it anywhere, any number of times.
      (abbr.includes("$#") || (found.length === parts.length && found.every((m) => m[2] && !VOID.has(m[2]))));
    if (!placed) return null;
    return wrap(parts.map((part) => part.replaceAll('"', QUOTE)))
      .replace(/="[^"]*"/g, (value) => value.replaceAll(QUOTE, "&quot;"))
      .replaceAll(QUOTE, '"');
  } catch {
    return null;
  }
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

/** Whether every tag in `text` is opened and closed there. Names in capitals are components, never void elements. */
function tagsBalanced(text: string): boolean {
  const open: string[] = [];
  TAG_RE.lastIndex = 0;
  for (const [, slash, name, , selfClosing] of text.matchAll(TAG_RE)) {
    if (!name) continue;
    if (slash) {
      if (open.pop() !== name) return false;
    } else if (!selfClosing && !VOID.has(name)) open.push(name);
  }
  return !open.length;
}

/**
 * The syntax for wrapping `from..to` of a `language` document (not JSX), or null where an end of the
 * range is not in markup: in a tag, comment, `{…}` / `{{ … }}`, script or style. `whole`: the range
 * must also not hold only one of the tags of an element or a template block.
 */
export function wrapSyntax(
  source: string,
  language: string,
  from: number,
  to: number,
  whole: boolean,
): EmmetSyntax | null {
  if (!MARKUP_LANGUAGES.has(language)) return null;
  const expressions =
    language === "svelte"
      ? scanExpressions(source)
      : language === "razor"
        ? []
        : [...source.matchAll(/\{\{[\s\S]*?(?:\}\}|$)/g)].map((m) => ({ from: m.index, to: m.index + m[0].length }));
  // The `<` and `>` of the code in them are not markup.
  let text = "";
  for (const e of expressions) text += source.slice(text.length, e.from) + "_".repeat(e.to - e.from);
  text += source.slice(text.length);
  let syntax: EmmetSyntax | null = null;
  for (const pos of [from, to]) {
    syntax = syntaxAt(language, text.slice(0, pos));
    if (syntax?.type !== "markup" || expressions.some((e) => e.from < pos && pos < e.to)) return null;
    const tag = enclosingTag(text, pos, "html");
    if (tag && tag.from < pos && pos < tag.to) return null;
  }
  const block = /\{(?:[#:/]|%)/.test(source.slice(from, to));
  return whole && (block || !tagsBalanced(text.slice(from, to))) ? null : syntax;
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
