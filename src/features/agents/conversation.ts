/** Reading an agent conversation: quoting, file and symbol links, turn times and finding text. */

import type { SymbolKind } from "@/platform/ipc";
import { ipcPath, opensOtherShare } from "@/platform/paths";

/** Display a structured async answer as the question and answer, keeping its wire ids out of the UI. */
export function userMessageText(text: string): string {
  const start = "<send_user_message_question_reply>";
  const end = "</send_user_message_question_reply>";
  if (!text.startsWith(start) || !text.endsWith(end)) return text;
  try {
    const replies: unknown = JSON.parse(text.slice(start.length, -end.length));
    if (
      !Array.isArray(replies) ||
      !replies.length ||
      !replies.every(
        (reply) =>
          reply &&
          typeof reply.questionItemId === "string" &&
          typeof reply.question === "string" &&
          typeof reply.answer === "string",
      )
    )
      return text;
    return replies.map((reply) => `${reply.question}\n${reply.answer}`).join("\n\n");
  } catch {
    return text;
  }
}

/** `text` as a Markdown quote for the composer, followed by an empty line to type in. */
export function quoteText(text: string): string {
  const lines = text.replace(/\s+$/, "").split("\n");
  return `${lines.map((l) => (l ? `> ${l}` : ">")).join("\n")}\n\n`;
}

/** Appends a quote to a draft, on its own paragraph. */
export function withQuote(draft: string, text: string): string {
  if (!draft.trim()) return quoteText(text);
  return `${draft.replace(/\s+$/, "")}\n\n${quoteText(text)}`;
}

export interface PathLink {
  /** Absolute path. */
  path: string;
  /** 0-based line and column, when the text names them. */
  line?: number;
  col?: number;
}

/** `:12`, `:12:5`; and `#L12`, `#L12C5`, `#L12-L20`. A range opens at its start. */
const COLON = String.raw`:(\d+)(?::(\d+))?`;
const HASH = String.raw`#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?`;
const RANGE_END = String.raw`-\d+(?::\d+)?`;
const EXTENSION = String.raw`\.[A-Za-z][A-Za-z0-9]*`;
const PATH = new RegExp(String.raw`^([\w.@-]+(?:\/[\w.@-]+)*${EXTENSION})(?:${COLON}(?:${RANGE_END})?|${HASH})?$`);
const HREF = new RegExp(`^(.*?)(?:${COLON}|${HASH})?$`);
/** Only after an extension: `logs/2026-12-23T10:15:30-0500` is a name. */
const HREF_RANGE = new RegExp(`^(.*${EXTENSION})${COLON}${RANGE_END}$`);
const HOME_REL = /^~(?:[\\/]|$)/;

/** `path` at the location a match of the patterns above names. */
function linkAt(path: string, m: RegExpExecArray): PathLink {
  // The editor keys tabs by path. Drop current-directory segments, leaving `..` for the filesystem.
  const link: PathLink = { path: path.replace(/\/\.(?=\/)/g, "") };
  const line = m[2] ?? m[4];
  const col = m[3] ?? m[5];
  if (line) link.line = Math.max(0, Number(line) - 1);
  if (col) link.col = Math.max(0, Number(col) - 1);
  return link;
}

/** Expands a `~/...` or `~\...` path against `home`, returning `null` when `home` is unknown or only `~` is given. */
export function expandHomePath(raw: string, home?: string | null): string | null {
  if (!HOME_REL.test(raw)) return raw;
  const trimmed = home ? ipcPath(home).replace(/\/+$/, "") : "";
  const base = trimmed || (home?.startsWith("/") ? "/" : "");
  if (!base || raw.length <= 2) return null;
  const rest = raw.slice(2).replace(/\\/g, "/");
  if (!rest) return null;
  return base === "/" ? `/${rest}` : `${base}/${rest}`;
}

/** Explicit Markdown links can also name files with spaces, non-ASCII names, or local `file://` URLs. */
export function fileHref(href: string, cwd: string, home?: string | null): PathLink | null {
  if (!href || href.startsWith("#")) return null;
  const raw = href.replace(/^file:\/\/(?:localhost)?(?=\/)/i, "");
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  decoded = decoded.replace(/^\/(?=[a-z]:[\\/])/i, "");
  const windows = /^[a-z]:[\\/]/i.test(decoded);
  if (!windows && /^[a-z][a-z\d+.-]*:/i.test(decoded)) return null;
  const match = HREF_RANGE.exec(decoded) ?? HREF.exec(decoded);
  if (!match?.[1] || [...decoded].some((char) => char.charCodeAt(0) < 32)) return null;
  let path: string;
  if (HOME_REL.test(match[1])) {
    const expanded = expandHomePath(match[1], home);
    if (!expanded) return null;
    path = expanded;
  } else {
    path = windows
      ? match[1].replace(/\\/g, "/")
      : match[1].startsWith("/")
        ? match[1]
        : `${cwd.replace(/\/$/, "")}/${match[1]}`;
  }
  const link = linkAt(path, match);
  return opensOtherShare(link.path, match[1], cwd) ? null : link;
}

/**
 * The file an inline code span names (`src/lib.rs`, `src/main.rs:12`, `a/b.ts:3:5`,
 * `~/notes/todo.md`, `/abs/x.py#L7`, `C:\Python\Lib\ssl.py`, `a.ts:10-20`), resolved against `cwd`
 * (or `home` for `~/` paths); null for text that isn't a file path (`foo()`, `cargo test`, URLs, `1.5`, folders, words without an extension).
 */
export function pathLink(text: string, cwd: string, home?: string | null): PathLink | null {
  const t = text.trim();
  if (!t || /\s|:\/\//.test(t)) return null;
  if (HOME_REL.test(t)) {
    const m = PATH.exec(t.slice(2).replace(/\\/g, "/"));
    if (!m) return null;
    const expanded = expandHomePath(`~/${m[1]!}`, home);
    return expanded ? linkAt(expanded, m) : null;
  }
  const drive = /^[a-z]:[\\/]/i.exec(t)?.[0];
  if (drive) {
    const m = PATH.exec(t.slice(drive.length).replace(/\\/g, "/"));
    return m ? linkAt(`${drive.slice(0, 2)}/${m[1]!}`, m) : null;
  }
  const absolute = t.startsWith("/");
  // In a Windows folder, `src\a.ts` names a file too; elsewhere a backslash is an escape.
  const slashed = /^[a-z]:[\\/]/i.test(cwd) ? t.replace(/\\/g, "/") : t;
  const m = PATH.exec(absolute ? t.slice(1) : slashed);
  if (!m) return null;
  const rel = m[1]!;
  const path = absolute ? `/${rel}` : `${cwd.replace(/\/$/, "")}/${rel}`;
  return linkAt(path, m);
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const URL_DISALLOWED = /[\s<>{}*\\`"'…]/;
const URL_ELLIPSIS_SEGMENT = /(?:^|\/)\.{3}(?:\/|$)/;

/**
 * An `http:` or `https:` URL an inline code span names (`https://example.com`,
 * `http://localhost:3000/api`); null for non-URLs, other schemes, commands with spaces,
 * embedded credentials, and template/placeholder URLs (`https://<host>/api`, `https://api.example.com/{id}`).
 */
export function webUrl(text: string): string | null {
  const trimmed = text.trim();
  if (!/^https?:\/\//i.test(trimmed) || URL_DISALLOWED.test(trimmed)) return null;
  if ([...trimmed].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname;
  const isIpv6 = host.startsWith("[") && host.endsWith("]");
  if (!isIpv6) {
    const labels = host.split(".");
    if (!labels.length || !labels.every((label) => HOST_LABEL.test(label))) return null;
    if (labels.length === 1 && host !== "localhost" && !parsed.port) return null;
  }
  if (URL_ELLIPSIS_SEGMENT.test(parsed.pathname)) return null;
  return trimmed;
}

/** A symbol an inline code span names: `name`, inside `container` or `file` when the text says so. */
export interface SymbolRef {
  name: string;
  container?: string;
  /** The tail of the defining file's path (`lib.rs`, `src/a.ts`). */
  file?: string;
  kinds: readonly SymbolKind[];
}

const IDENT = "[A-Za-z_$][\\w$]*";
const CALL = "(\\([^()]*\\))?";
const SYMBOL = new RegExp(`^(?:(${IDENT})(?:\\.|#|::))?(${IDENT})${CALL}$`);
const FILE_SYMBOL = new RegExp(`^((?:[\\w.@-]+\\/)*[\\w@-]+\\.[A-Za-z]\\w*)(?:#|::)(${IDENT})${CALL}$`);
const TYPE_KINDS: readonly SymbolKind[] = ["class", "interface", "struct", "enum", "trait", "typeAlias", "function"];
const CALLABLE_KINDS: readonly SymbolKind[] = ["function", "method", "constructor"];
const MEMBER_KINDS: readonly SymbolKind[] = [...CALLABLE_KINDS, "field", "property", "constant", "enumMember"];
const ANY_KINDS: readonly SymbolKind[] = [...new Set<SymbolKind>([...TYPE_KINDS, ...MEMBER_KINDS, "variable"])];
/** Capitalized keywords and literals that read like a type name. */
const LITERALS = new Set(["None", "True", "False", "Self", "Some", "Ok", "Err", "Null", "Nil", "NaN", "Infinity"]);

/**
 * The symbol inline code names (`FooView`, `load()`, `has_header`, `Config.load`,
 * `lib.rs::has_header`, `a.ts#load`); null for words, keywords, literals and anything
 * with spaces or shell syntax (`cargo test`, `true`, `None`, `x = 1`).
 */
export function symbolRef(text: string): SymbolRef | null {
  const trimmed = text.trim();
  const inFile = FILE_SYMBOL.exec(trimmed);
  if (inFile) return { name: inFile[2]!, file: inFile[1]!, kinds: ANY_KINDS };
  const match = SYMBOL.exec(trimmed);
  if (!match) return null;
  const [, container, name, call] = match;
  if (LITERALS.has(container ?? name!)) return null;
  if (container) return { name: name!, container, kinds: MEMBER_KINDS };
  if (call) return { name: name!, kinds: CALLABLE_KINDS };
  if (/^[A-Z]\w*[a-z]/.test(name!)) return { name: name!, kinds: TYPE_KINDS };
  if (/^[a-z]\w*[a-z\d][A-Z]/.test(name!) || /^[a-z][a-z\d]*(?:_[a-z\d]+)+$/.test(name!)) {
    return { name: name!, kinds: CALLABLE_KINDS };
  }
  return null;
}

/** Minimum gap (ms) before an intermediate agent step shows a time-gap divider or a completed turn shows a start–end range. */
export const TIME_GAP_MS = 15 * 60_000;

/** Whether two epoch timestamps fall on the same local calendar day. */
export function sameCalendarDay(aMs: number, bMs: number): boolean {
  const a = new Date(aMs);
  const b = new Date(bMs);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Whether a completed turn spanned enough wall-clock time (or crossed midnight) to show a start–end range. */
export function isLongTurn(sentMs: number, doneMs: number): boolean {
  return doneMs >= sentMs && (doneMs - sentMs >= TIME_GAP_MS || !sameCalendarDay(sentMs, doneMs));
}

function formatClock(d: Date): string {
  return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function formatDateClock(d: Date): string {
  return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${formatClock(d)}`;
}

/** `850ms`, `12s`, `1m 05s`, `2h 03m`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Relative idle age (`1m`, `14m`, `2h`, `2h 05m`) for the live heartbeat while a turn runs. */
export function formatIdleAge(ms: number): string {
  const mins = Math.max(1, Math.floor(ms / 60_000));
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${String(rem).padStart(2, "0")}m` : `${hrs}h`;
}

/** Clock time of a message: `14:03` today, else with the date. */
export function formatSentAt(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  return sameCalendarDay(ms, now) ? formatClock(d) : formatDateClock(d);
}

/** Start–end clock range for a long turn: omits redundant dates on the same day, shows both across midnight. */
export function formatTimeRange(sentMs: number, doneMs: number, now = Date.now()): string {
  const start = new Date(sentMs);
  const end = new Date(doneMs);
  if (!sameCalendarDay(sentMs, doneMs)) return `${formatDateClock(start)} – ${formatDateClock(end)}`;
  return `${formatSentAt(sentMs, now)} – ${formatClock(end)}`;
}

/** Label for an inline time-gap divider: includes the date whenever a day boundary was crossed. */
export function formatTimeDivider(ms: number, prevMs: number | null): string {
  const d = new Date(ms);
  return prevMs == null || !sameCalendarDay(prevMs, ms) ? formatDateClock(d) : formatClock(d);
}

/** Full locale clock time (or range) for hover tooltips on steps and messages. */
export function formatClockTooltip(startMs: number, endMs?: number | null): string {
  const start = new Date(startMs);
  if (endMs == null || endMs <= startMs) return start.toLocaleString();
  const end = new Date(endMs);
  return sameCalendarDay(startMs, endMs)
    ? `${start.toLocaleString()} – ${end.toLocaleTimeString()}`
    : `${start.toLocaleString()} – ${end.toLocaleString()}`;
}

/** Start offsets of `query` in `text`, ignoring case; empty for an empty query. */
export function findAll(text: string, query: string): number[] {
  if (!query) return [];
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  // Lowercasing can expand a character (İ). DOM ranges need offsets in the original text.
  if (hay.length !== text.length || needle.length !== query.length) {
    const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return Array.from(text.matchAll(new RegExp(literal, "giu")), (match) => match.index);
  }
  const out: number[] = [];
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) out.push(i);
  return out;
}

const WORD_SEP = /[^\p{L}\p{N}]+/u;
const WORD_ALNUM = /[\p{L}\p{N}]/u;
const WORD_UPPER = /\p{Lu}/u;
const WORD_LOWER = /\p{Ll}/u;
const WORD_DIGIT = /\p{Nd}/u;
const WORD_CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

function charBefore(text: string, offset: number): string {
  const code = text.charCodeAt(offset - 1);
  if (code >= 0xdc00 && code <= 0xdfff && offset >= 2) {
    const hi = text.charCodeAt(offset - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return text.slice(offset - 2, offset);
  }
  return text[offset - 1]!;
}

function charAtOffset(text: string, offset: number): [string, number] {
  const cp = text.codePointAt(offset);
  if (cp === undefined) return ["", 0];
  return [String.fromCodePoint(cp), cp > 0xffff ? 2 : 1];
}

function startsWord(text: string, at: number): boolean {
  if (at === 0) return true;
  const prev = charBefore(text, at);
  const [ch, width] = charAtOffset(text, at);
  if (!WORD_ALNUM.test(prev) || WORD_CJK.test(ch) || WORD_CJK.test(prev)) return true;
  if (!WORD_UPPER.test(ch)) return false;
  if (WORD_LOWER.test(prev) || WORD_DIGIT.test(prev)) return true;
  if (WORD_UPPER.test(prev) && at + width < text.length) {
    const [next] = charAtOffset(text, at + width);
    return WORD_LOWER.test(next);
  }
  return false;
}

function findWordSpans(text: string, terms: readonly string[]): [number, number][] {
  const spans: [number, number][] = [];
  for (const term of terms) {
    const hay = text.toLowerCase();
    const needle = term.toLowerCase();
    if (hay.length !== text.length || needle.length !== term.length) {
      const literal = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      for (const match of text.matchAll(new RegExp(literal, "giu"))) {
        if (startsWord(text, match.index)) spans.push([match.index, match.index + match[0].length]);
      }
      continue;
    }
    for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
      if (startsWord(text, at)) spans.push([at, at + term.length]);
    }
  }
  if (spans.length <= 1) return spans;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: [number, number][] = [spans[0]!];
  for (let i = 1; i < spans.length; i++) {
    const [start, end] = spans[i]!;
    const last = merged[merged.length - 1]!;
    if (start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

const SKIP_FIND_TAGS = new Set(["STYLE", "SCRIPT", "NOSCRIPT", "SVG", "BUTTON"]);

function isUnselectable(el: Element): boolean {
  const style = getComputedStyle(el);
  return style.userSelect === "none" || style.webkitUserSelect === "none";
}

function isSkipped(el: Element): boolean {
  const tag = el.tagName.toUpperCase();
  if (SKIP_FIND_TAGS.has(tag)) return true;
  if (tag === "PRE" && el.parentElement?.getAttribute("data-mermaid-state") === "ok") return true;
  return isUnselectable(el);
}

/**
 * DOM ranges of `query` in the selectable text under `root` (matches within one text node).
 * Skips `user-select: none` chrome (`.thought summary`, `.processSummary`, `.messageTime`,
 * `.role`…): WebKit's `CSS.highlights` skips unselectable text renderers and paints the
 * highlight over the next selectable text node instead.
 */
export function findRanges(root: Node, query: string): Range[] {
  const out: Range[] = [];
  if (!query) return out;
  // Everything but the text itself is looked at only around a match: a long conversation has many nodes,
  // and their styles are costly for rows scrolled out of view.
  const searched = new Map<Node, boolean>([[root, true]]);
  const isSearched = (node: Node): boolean => {
    let known = searched.get(node);
    if (known === undefined) {
      known = (!node.parentNode || isSearched(node.parentNode)) && !(node instanceof Element && isSkipped(node));
      searched.set(node, known);
    }
    return known;
  };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const found = findAll(node.nodeValue ?? "", query);
    if (!found.length || !isSearched(node.parentNode!)) continue;
    for (const at of found) {
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + query.length);
      out.push(range);
    }
  }
  return out;
}

/**
 * DOM ranges of every alphanumeric word of `query` in selectable text under `root`, matching the
 * word, camelCase and CJK boundaries used by conversation FTS5 search (`search.rs`).
 */
export function findWordRanges(root: Node, query: string): Range[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of query.split(WORD_SEP)) {
    if (!part) continue;
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(part);
  }
  const out: Range[] = [];
  if (!terms.length) return out;
  const searched = new Map<Node, boolean>([[root, true]]);
  const isSearched = (node: Node): boolean => {
    let known = searched.get(node);
    if (known === undefined) {
      known = (!node.parentNode || isSearched(node.parentNode)) && !(node instanceof Element && isSkipped(node));
      searched.set(node, known);
    }
    return known;
  };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const spans = findWordSpans(node.nodeValue ?? "", terms);
    if (!spans.length || !isSearched(node.parentNode!)) continue;
    for (const [start, end] of spans) {
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      out.push(range);
    }
  }
  return out;
}

/**
 * Whether a range under `root` is rendered on screen and not inside a collapsed `<details>` or
 * `user-select: none` subtree; made for one pass over the ranges, as each element is looked at once.
 * WebKit hides closed `<details>` bodies with `content-visibility: hidden` (where `getClientRects()`
 * stays non-empty once opened) and forwards unrendered or unselectable `CSS.highlights` ranges onto
 * adjacent rows.
 */
export function findRangeFilter(root: Node): (range: Range) => boolean {
  const open = new Map<Element, boolean>();
  /** Whether what is directly in `el` shows, as far as `el` and the elements around it decide. */
  const isOpen = (el: Element): boolean => {
    let known = open.get(el);
    if (known === undefined) {
      const parent = el.parentElement;
      const folded =
        parent instanceof HTMLDetailsElement &&
        parent !== root &&
        !parent.open &&
        el !== parent.querySelector(":scope > summary");
      known = !folded && !isUnselectable(el) && (!parent || parent === root || isOpen(parent));
      open.set(el, known);
    }
    return known;
  };
  return (range) => {
    const el = range.startContainer.parentElement;
    if (!el || (el !== root && (!isOpen(el) || (el instanceof HTMLDetailsElement && !el.open)))) return false;
    return range.getClientRects().length > 0;
  };
}
