/** TODO patterns and matching shared by the editor, search and commit checks. */
import { create } from "zustand";
import type { FileMatches, SearchQuery, SearchScope } from "./ipc";

export interface TodoPattern {
  id: string;
  keyword: string;
  /** CSS colour token, e.g. `var(--info)`. */
  color: string;
  enabled: boolean;
}

export interface TodoFilter {
  id: string;
  name: string;
  patternIds: string[];
}

export interface TodoSettings {
  patterns: TodoPattern[];
  filters: TodoFilter[];
  caseSensitive: boolean;
  /** Only count matches that follow a comment marker on their line. */
  commentsOnly: boolean;
}

export const DEFAULT_PATTERNS: TodoPattern[] = [
  { id: "todo", keyword: "TODO", color: "var(--info)", enabled: true },
  { id: "fixme", keyword: "FIXME", color: "var(--danger)", enabled: true },
  { id: "hack", keyword: "HACK", color: "var(--warning)", enabled: true },
  { id: "xxx", keyword: "XXX", color: "var(--warning)", enabled: true },
];

export const DEFAULT_TODO_SETTINGS: TodoSettings = {
  patterns: DEFAULT_PATTERNS,
  filters: [],
  caseSensitive: true,
  commentsOnly: true,
};

export interface TodoItem {
  path: string;
  /** 0-based line. */
  line: number;
  /** UTF-16 column of the keyword in the real line. */
  col: number;
  /** Pattern keyword as configured (e.g. `TODO`). */
  keyword: string;
  /** Comment preview beginning at the keyword. */
  text: string;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const activePatterns = (s: TodoSettings) => s.patterns.filter((p) => p.enabled && p.keyword.trim());

/** A deleted selection falls back to all patterns. An existing empty filter matches nothing. */
export function todoFilterKeywords(settings: TodoSettings, id: string | null): ReadonlySet<string> | null {
  const filter = settings.filters.find((candidate) => candidate.id === id);
  if (!filter) return null;
  const ids = new Set(filter.patternIds);
  return new Set(
    activePatterns(settings)
      .filter((pattern) => ids.has(pattern.id))
      .map((pattern) => pattern.keyword.trim()),
  );
}

const keywords = (s: TodoSettings) =>
  activePatterns(s)
    .map((p) => p.keyword.trim())
    .sort((a, b) => b.length - a.length);

// What the backend's Unicode `\b` counts as a word character.
const WORD = "[\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}]";
const WORD_START = new RegExp(`^${WORD}`, "u");
const WORD_END = new RegExp(`${WORD}(?=$)`, "u");
// A mark at the end of a keyword belongs to what it follows: a letter, or an emoji (`⚠️` ends in U+FE0F).
const KEYWORD_WORD_END = /[\p{Alphabetic}\p{Nd}\p{Pc}][\p{M}\p{Join_Control}]*$/u;

/**
 * A keyword is bounded only where it starts or ends with a word character, so `@todo` and `TODO:` match beside
 * a space. Beside an ASCII one both engines use the ASCII `\b` (as IDEA's `\btodo\b`): the project scan and the
 * open editor agree on `TODO修复`. Beside another letter the boundary is a Unicode one.
 */
function boundedKeyword(keyword: string, ascii: string, unicodeStart: string, unicodeEnd: string): string {
  const start = /^\w/.test(keyword) ? ascii : WORD_START.test(keyword) ? unicodeStart : "";
  const end = /\w$/.test(keyword) ? ascii : KEYWORD_WORD_END.test(keyword) ? unicodeEnd : "";
  return start + escapeRe(keyword) + end;
}

/** Finds individual keywords, so a scan can find several patterns on one line. Null without active patterns. */
export function todoMatcher(s: TodoSettings): ((text: string) => RegExpExecArray[]) | null {
  const kws = keywords(s).map((k) => boundedKeyword(k, "\\b", "", `(?!${WORD})`));
  if (!kws.length) return null;
  const re = new RegExp(kws.join("|"), s.caseSensitive ? "gu" : "giu");
  // WebKit has no lookbehind: the start of a non-ASCII keyword is checked here.
  const insideWord = ({ 0: keyword, index }: RegExpExecArray, text: string) =>
    !/^\w/.test(keyword) && WORD_START.test(keyword) && WORD_END.test(text.slice(Math.max(0, index - 2), index));
  return (text) => {
    const out: RegExpExecArray[] = [];
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (!insideWord(m, text)) out.push(m);
      // A shorter keyword may start inside the rejected one: `TODO` in `已修复TODO` with `修复TODO`.
      else re.lastIndex = m.index + (m[0].codePointAt(0)! > 0xffff ? 2 : 1);
    }
    return out;
  };
}

export function buildTodoQuery(s: TodoSettings, scope: SearchScope = { kind: "project" }): SearchQuery | null {
  const kws = keywords(s).map((k) => boundedKeyword(k, "(?-u:\\b)", "\\b", "\\b"));
  if (!kws.length) return null;
  return {
    pattern: `(${kws.join("|")})`,
    isRegex: true,
    caseSensitive: s.caseSensitive,
    wholeWord: false,
    include: [],
    exclude: [],
    scope,
    maxMatches: 0,
    skipLargeFiles: true,
  };
}

// Comment openers that count anywhere on the line, at its start or after whitespace: // /* <!-- # -- {- (*.
// The whitespace rule drops `//` in URLs, `#` in strings, `f(*)` and `a * b`. Left over without knowing
// the language: `"x # y"` in a string and a prefix `--y`.
// `*` `;` `%` `"""` `'''` are code characters too, so they count only at the line start (LINE_START_MARKER).
// The default pattern matches a TODO anywhere inside a comment, so the keyword need not lead it.
const INLINE_MARKER = /(?:^|\s)(?:\/\/|\/\*|<!--|#|--|\{-|\(\*)/;
// Openers right after code: `foo();//TODO`, `{// TODO`, JSX `{/* TODO */}`, `</div><!-- TODO -->`. Only before
// whitespace or the keyword, which drops `${a}//${b}`, `url(//cdn`, `(//|#)` and `f(x)//2`, and only while the
// comment is open, which drops `f(/* a */b)`.
const GLUED_MARKER = /[;,(){}]\/\/(?:\s|$)|[;,({[]\/\*(?!.*?\*\/)(?:[\s*]|$)|><!--(?!.*?-->)/;
// Template comments while open: Jinja/Twig/Django `{# #}`, Razor `@* *@`, JSP `<%-- --%>`, GSP `%{-- --}%`,
// FreeMarker `<#-- -->`, Blade `{{-- --}}`, ERB `<%# %>`. `{#` needs whitespace after it, which drops Svelte's
// `{#if`, shell's `${#TODO}` and JS's `{#TODO = 1`, and no `{` before it (Handlebars `{{# `).
const TEMPLATE_MARKER =
  /(?:^|[^{])\{#-?\s(?!.*?#\})|@\*(?=\s|$)(?!.*?\*@)|<%-?#(?=\s|$)(?!.*?%>)|<%--(?=\s|$)(?!.*?--%>)|%\{--(?=\s|$)(?!.*?--\}%)|<#--(?=\s|$)(?!.*?-->)|\{\{--(?=\s|$)(?!.*?--\}\})/;
const TEMPLATE_END = /\s*(?:-?#\}|\*@|--\}[}%]|-{0,2}%>)\s*$/;
const LINE_START_MARKER = /^\s*(?:\*|;|%|"""|''')/;
// A long line the backend truncated (ide-search line.rs, `textOffset > 0`) doesn't start at the real line
// start, so neither rule can apply: any marker counts, a false positive rather than a missed TODO.
const LENIENT_MARKER = /(\/\/|\/\*|<!--|#|--|\{-|\(\*|\*|;|%|"""|''')/;

export function looksLikeComment(prefix: string, truncated = false): boolean {
  if (truncated) return LENIENT_MARKER.test(prefix);
  return [INLINE_MARKER, GLUED_MARKER, TEMPLATE_MARKER, LINE_START_MARKER].some((marker) => marker.test(prefix));
}

/** The keyword may bring the marker itself: `#TODO`, `//@todo`. */
function inComment(prefix: string, keyword: string, truncated: boolean): boolean {
  const lead = /^[\p{P}\p{S}]*/u.exec(keyword)![0];
  for (let end = 0; end <= lead.length; end++)
    if (looksLikeComment(prefix + lead.slice(0, end), truncated)) return true;
  return false;
}

function cleanText(text: string, prefix: string): string {
  // Brackets and separators may follow `*/`: JSX `{/* TODO */}`, `f(/* TODO */);`.
  const cleaned = text.replace(/\s*(\*\/[\s)\]};,]*|-->|-\}|\*\)|"""|''')\s*$/, "").replace(/\s+$/, "");
  return TEMPLATE_MARKER.test(prefix) ? cleaned.replace(TEMPLATE_END, "") : cleaned;
}

function patternFor(s: TodoSettings, matched: string): TodoPattern | undefined {
  const keyword = s.caseSensitive ? matched : matched.toLowerCase();
  return s.patterns.find((p) => {
    const pattern = p.keyword.trim();
    return p.enabled && keyword === (s.caseSensitive ? pattern : pattern.toLowerCase());
  });
}

/** Converts one file's search matches to TODO items. */
export function itemsFromMatches(fm: FileMatches, s: TodoSettings): TodoItem[] {
  const out: TodoItem[] = [];
  for (const lm of fm.matches) {
    for (const [start, end] of lm.ranges) {
      const matched = lm.text.slice(start, end);
      const p = patternFor(s, matched);
      if (!p) continue;
      if (s.commentsOnly && !inComment(lm.text.slice(0, start), matched, lm.textOffset > 0)) continue;
      out.push({
        path: fm.path,
        line: lm.line,
        col: lm.textOffset + start,
        keyword: p.keyword.trim(),
        text: cleanText(lm.text.slice(start), lm.text.slice(0, start)),
      });
    }
  }
  return out;
}

// Match the preview size of an indexed search line.
const TODO_PREVIEW_LENGTH = 500;

/** Scans document text locally (open editors), same rules as the backend search. */
export function scanText(path: string, text: string, s: TodoSettings): TodoItem[] {
  const matches = todoMatcher(s)?.(text) ?? [];
  const out: TodoItem[] = [];
  let line = 0;
  let lineStart = 0;
  let lineEnd = text.indexOf("\n");
  for (const m of matches) {
    const idx = m.index;
    while (lineEnd !== -1 && lineEnd < idx) {
      line++;
      lineStart = lineEnd + 1;
      lineEnd = text.indexOf("\n", lineStart);
    }
    const p = patternFor(s, m[0]);
    if (!p) continue;
    if (s.commentsOnly && !inComment(text.slice(lineStart, idx), m[0], false)) continue;
    const previewEnd = Math.min(lineEnd === -1 ? text.length : lineEnd, idx + TODO_PREVIEW_LENGTH);
    out.push({
      path,
      line,
      col: idx - lineStart,
      keyword: p.keyword.trim(),
      text: cleanText(text.slice(idx, previewEnd), text.slice(lineStart, idx)),
    });
  }
  return out;
}

const SETTINGS_KEY = "openidea.todo.v1";

function loadSettings(): TodoSettings {
  try {
    const raw = globalThis.localStorage?.getItem(SETTINGS_KEY);
    if (raw) return { ...DEFAULT_TODO_SETTINGS, ...JSON.parse(raw) };
  } catch {
    // ignore
  }
  return DEFAULT_TODO_SETTINGS;
}

export const useTodoSettings = create<TodoSettings>(() => loadSettings());

export function updateTodoSettings(patch: Partial<TodoSettings>) {
  useTodoSettings.setState(patch);
  try {
    globalThis.localStorage?.setItem(SETTINGS_KEY, JSON.stringify(useTodoSettings.getState()));
  } catch {
    // ignore
  }
}

/** Picks up changes saved by another window (the Settings window). */
export function syncTodoSettingsFromStorage(): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === SETTINGS_KEY) useTodoSettings.setState(loadSettings(), true);
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
