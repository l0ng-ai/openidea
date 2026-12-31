/**
 * Edit › Fill Paragraph (IDEA's FillParagraph): re-wraps the paragraph at the
 * caret to the hard wrap column. A paragraph is a run of line comments with the
 * same marker, of ` * ` lines of a block comment, or of non-blank lines of a
 * plain text file; a blank line, a comment opener / closer, a line with code,
 * a `@tag` line or a comment that a tool reads (`//go:build`) ends it. Elsewhere in code, and in the code samples and tables of
 * a comment, the command does nothing.
 */
import { language, syntaxTree } from "@codemirror/language";
import { EditorSelection, countColumn, type EditorState, type Line } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { documentLanguage } from "./renderedDocs";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Text right after a marker: a word, an emoji, or one opening quote or bracket (`[` opens a tag) and a word; or none. */
const TEXT = /^(?:$|\s|(?!\[)["`\p{Ps}\p{Pi}]?[\p{L}\p{N}_]|\p{Emoji_Presentation}|\p{Emoji}\uFE0F)/u;
/** Other symbols up to a space belong to the marker (`#'`, `//----`). */
const SYMBOLS = /^[^\s\p{L}\p{N}_]+(?=\s|$)/u;

/**
 * The marker of a line comment: `token`, its last symbol repeated, `!` and `:` (`///`, `//!`, `#:`), and `SYMBOLS`.
 * `null` if symbols run into a word, as in the directives `//#region` and `//@ts-ignore`.
 */
function lineMarker(token: string, text: string): string | null {
  const repeat = /\w$/.test(token) ? "" : escape(token.slice(-1));
  const marker = new RegExp(`^${escape(token)}[${repeat}!:]*`).exec(text)?.[0];
  if (marker == null) return null;
  const rest = text.slice(marker.length);
  if (TEXT.test(rest)) return marker;
  const symbols = SYMBOLS.exec(rest)?.[0];
  return symbols ? marker + symbols : null;
}

function inComment(state: EditorState, pos: number): boolean {
  return /comment/i.test(syntaxTree(state).resolveInner(pos, 1).name);
}

/** The marker a paragraph line starts with (indentation plus `//`, `#`, `*`), or `null` if the line can't be filled. */
function markerOf(state: EditorState, line: Line): string | null {
  const indent = /^[ \t]*/.exec(line.text)![0];
  if (!state.facet(language)) return indent;
  const at = line.from + indent.length;
  const tokens = state.languageDataAt<{ line?: string; block?: { open: string } }>("commentTokens", at)[0];
  const rest = line.text.slice(indent.length);
  // A shebang or a block comment opened by the line token (Lua's `--[[`) isn't a line comment.
  if ((line.number === 1 && rest.startsWith("#!")) || (tokens?.block && rest.startsWith(tokens.block.open)))
    return null;
  const lineComment = tokens?.line ? lineMarker(tokens.line, rest) : null;
  if (lineComment && inComment(state, at)) return indent + lineComment;
  if (/^\*(?!\/)/.test(rest) && inComment(state, at)) return indent + "*";
  return null;
}

/** A Markdown list item in a comment, up to its text. */
const LIST_ITEM = /^(?:[-*+•]|\d{1,9}[.)])\s+/;
/** A word that would start a list item if a line began with it. */
const LIST_MARKER = /^(?:[-*+•]|\d{1,9}[.)])$/;

/** Comment lines that a tool reads, by their text after the marker: each works only on a line of its own. */
const DIRECTIVES = [
  // Linters, formatters, type checkers and coverage.
  /^\s*(?:eslint|oxlint|stylelint)-(?:disable|enable)\b/,
  /^\s*(?:prettier|biome|deno-lint|deno-fmt|dprint|swift-format|tflint)-ignore\b/,
  /^\s*(?:tslint|swiftlint|rubocop|standard|phpcs|cspell|spell-checker|sqlfluff):\s?(?:disable|enable|ignore|todo|on|off)\b/,
  /^\s*(?:type|ty|pyright|pyre|steep|zizmor|trivy|luacheck|stylua|coverage):\s*ignore\b/,
  /^\s*(?:fmt:\s*(?:on|off|skip)|yapf:\s*(?:disable|enable)|isort:\s*(?:on|off|skip|skip_file|split)|flake8:\s*noqa)\b/,
  /^\s*(?:ruff:\s*(?:noqa|isort|disable|enable)|pylint:\s*(?:disable|enable|skip-file)|pyright:\s*(?:basic|strict))\b/,
  /^\s*(?:(?:mypy|pyright|cython|distutils|checkov|yaml-language-server):\s*[\w$-]+\s*=|mypy:\s*[\w-]+\s*(?:,|$))/,
  /^\s*(?:type:\s*\(.*\)\s*->|typed:\s*(?:ignore|false|true|strict|strong)\b|pragma: no ?(?:cover|branch)\b)/,
  /^\s*(?:(?:istanbul|c8|v8) ignore|@ts-(?:ignore|expect-error|nocheck|check)|no(?:qa|sec|semgrep|inspection))\b/,
  /^\s*(?:NO(?:LINT(?:NEXTLINE|BEGIN|END)?|SONAR|PMD)|ReSharper (?:disable|restore)|cppcheck-suppress)\b/,
  /^\s*(?:@formatter:|clang-format |dart format |CHECKSTYLE[.:]\s*)(?:on|off)\b/i,
  /^\s*(?:shellcheck [\w-]+=|hadolint (?:global )?(?:ignore|shell)=|yamllint (?:disable|enable)\b|IWYU pragma:)/,
  // Folding regions, notebook cells and injected languages.
  /^(?:region\b|\s*(?:endregion\b|%%|language=\w))/,
  // Declarations about the file.
  /^\s*(?:SPDX-[\w-]+:|swift-tools-version:|-\*-.*-\*-|vim?:\s*(?:set?\s|\w+=)|ex:\s*set?\s.*:)/,
  /^\s*(?:(?:frozen_string_literal|warn_indent|shareable_constant_value):|(?:en)?coding[:=]\s*[-\w.]+\s*$)/,
  // Job schedulers, zsh completions and cloud-init.
  /^(?:(?:SBATCH|PBS|BSUB)\s+-|compdef\s|(?:autoload|cloud-config)\s*$)/,
];
const LANGUAGE_DIRECTIVES: Record<string, RegExp | undefined> = {
  dart: /^\s*ignore(?:_for_file)?: \w/,
  // `//go:build`, `// +build`, `//export F`, `//nolint:x`, the C of `import "C"` and the mark of generated code.
  go: /^(?:[a-z0-9]+:[a-z0-9]|(?:line|extern|export)\s|\s*(?:nolint\b|\+[a-z]|#\s*(?:cgo|include|define|undef|if|ifn?def|else|elif|endif|pragma|error)\b|Code generated .* DO NOT EDIT\.$))/,
  // Migrations (goose, sql-migrate, Liquibase) and sqlc queries.
  sql: /^(?:(?:liquibase|changeset|rollback)\s|\s*(?:\+(?:goose|migrate)\s|name: \w+ :\w))/,
};

const isDirective = (state: EditorState, text: string) =>
  DIRECTIVES.some((d) => d.test(text)) || !!LANGUAGE_DIRECTIVES[state.facet(documentLanguage)]?.test(text);

const isBlank = (text: string | undefined) => !text?.trim();
const TABLE_ROW = /^\|.*\|$/;

/** The columns of indentation of a comment line's text, a tab being four. */
const indentOf = (text: string) => /^\s*/.exec(text.replace(/^\t/, " \t"))![0].replace(/\t/g, "    ").length;

/**
 * A test for the indented blocks that are code in the documentation of `language`, to call on each line outside a
 * fence in turn with its list marker; `opens` tells that the line doesn't continue the text above it.
 */
function indentedCode(language: string): (text: string, item: string, opens: boolean) => boolean {
  if (language === "go") {
    // Go takes a run of indented lines for a list if the first one is an item. The lines right below an item that
    // isn't indented are its text.
    let run: "item" | "list" | "code" | null = null;
    return (text, item) => {
      if (isBlank(text)) run = run === "item" ? null : run;
      else if (!/^(?: [ \t]|\t)/.test(text)) run = item ? "item" : null;
      else run ??= LIST_ITEM.test(text.trim()) ? "list" : "code";
      return run === "code" && !isBlank(text);
    };
  }
  if (language !== "rust") return () => false;
  // Markdown: four columns past the text, which in a list is the text of the item.
  let base = 1;
  return (text, item, opens) => {
    if (isBlank(text)) return false;
    const indent = indentOf(text);
    if (opens && indent >= base + 4) return true;
    if (item) base = indent + item.length;
    else if (opens) base = base > 1 ? Math.max(1, Math.min(base, indent)) : 1;
    return false;
  };
}

/** Whether a `<pre>` opened in `text` goes on below it; one in inline code is only mentioned. */
const opensPre = (text: string) =>
  /<pre\b(?!.*<\/pre>)/i.test(text.replace(/`[^`]*`|\{@(?:code|literal)\b[^{}]*\}/g, ""));

/** The index of the line that ends the code sample opened by line `i`, or `i` if it opens none. */
function sampleEnd(texts: string[], i: number): number {
  const text = texts[i]!;
  const fence = /^\s*(?:(?:[-*+•]|\d{1,9}[.)]|@\w+)\s+)?(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(text);
  const mark = fence && (fence[1] ?? fence[2])!;
  if (!mark && !opensPre(text)) return i;
  const end = mark ? new RegExp(`^\\s*${mark}${mark[0]}*\\s*$`) : /<\/pre>/i;
  for (let k = i + 1; k < texts.length; k++) {
    if (end.test(texts[k]!)) return k;
    if (!mark && opensPre(texts[k]!)) break;
  }
  return i;
}

/**
 * The comment around `line`: `code` holds the lines of a closed Markdown fence or `<pre>`, those from `@example` to
 * the next tag, and the indented blocks of Go and Rust documentation; `items` the list markers, with the space after
 * them, by line.
 */
function scanComment(state: EditorState, line: Line, marker: string) {
  const code = new Set<number>();
  const items = new Map<number, string>();
  const { doc } = state;
  // Only a block comment ends at `*/`: a line comment may hold one in a sample.
  const block = marker.trim() === "*";
  const textOf = (n: number): string | null => {
    if (n < 1 || n > doc.lines) return null;
    const { from, text } = doc.line(n);
    const inside =
      text.startsWith(marker) && !(block && text.includes("*/")) && inComment(state, from + marker.length - 1);
    return inside ? text.slice(marker.length) : null;
  };
  const own = marker.trim() ? textOf(line.number) : null;
  if (own == null) return { code, items };
  const above: string[] = [];
  let first = line.number;
  for (let text = textOf(first - 1); text != null; text = textOf(first - 1)) {
    above.push(text);
    first--;
  }
  const texts = [...above.reverse(), own];
  for (let n = line.number + 1, text = textOf(n); text != null; text = textOf(++n)) texts.push(text);
  if (block) {
    // A sample may open on the line of `/**` and end on the line of `*/`.
    const next = first + texts.length;
    const closer = next <= doc.lines ? /^(.*?)\*\//.exec(doc.line(next).text)?.[1] : undefined;
    if (closer != null) texts.push(closer.startsWith(marker) ? closer.slice(marker.length) : closer);
    const opener = first > 1 ? /^\s*\/\*+(?!.*\*\/)(.*)$/.exec(doc.line(first - 1).text)?.[1] : undefined;
    if (opener != null) {
      texts.unshift(opener);
      first--;
    }
  }

  const indented = indentedCode(state.facet(documentLanguage));
  let example = false;
  /** The column of the text of the last numbered item. */
  let numbered = 0;
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i]!;
    const tag = /^\s*@(\w+)/.exec(text)?.[1];
    if (tag) example = tag === "example";
    const end = sampleEnd(texts, i);
    if (end > i) {
      for (; i < end; i++) code.add(first + i);
      code.add(first + i);
      continue;
    }
    const opens = i === 0 || code.has(first + i - 1) || isBlank(texts[i - 1]) || TABLE_ROW.test(texts[i - 1]!.trim());
    let item = LIST_ITEM.exec(text.trim())?.[0] ?? "";
    // Right after text only `1.` starts a list, as in Markdown; other numbers continue one.
    if (/^(?!1\D)\d/.test(item) && !opens && indentOf(text) >= numbered) item = "";
    if (indented(text, item, opens) || example) {
      code.add(first + i);
      continue;
    }
    if (item) items.set(first + i, item);
    if (/^\d/.test(item)) numbered = indentOf(text) + item.length;
    else if (opens && !isBlank(text) && indentOf(text) < numbered) numbered = 0;
  }
  return { code, items };
}

/** The text of `line` after `marker`, or `null` if the line isn't part of a paragraph with that marker. */
function contentOf(state: EditorState, line: Line, marker: string, code: Set<number>): string | null {
  if (code.has(line.number) || markerOf(state, line) !== marker) return null;
  const text = line.text.slice(marker.length).trim();
  if (marker.trim() && (TABLE_ROW.test(text) || isDirective(state, line.text.slice(marker.length)))) return null;
  return text && !text.includes("*/") ? text : null;
}

/** Whitespace between words. Only no-break spaces (`10\u00A0km`) don't separate: they belong to the word. */
const GAP = /\s*[^\S\u00A0\u2007\u202F\uFEFF]\s*/;

const solid = (s: string) => s.replace(/\s/g, "").length;

export function fillParagraph(view: EditorView, width: number): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const head = state.selection.main.head;
  const caretLine = state.doc.lineAt(head);
  const marker = markerOf(state, caretLine);
  if (marker == null) return false;
  const { code, items } = scanComment(state, caretLine, marker);
  const content = (n: number) =>
    n < 1 || n > state.doc.lines ? null : contentOf(state, state.doc.line(n), marker, code);
  if (content(caretLine.number) == null) return false;
  // In a comment a `@tag`, `<p>` or list item starts a paragraph of its own.
  const comment = !!marker.trim();
  const starts = (n: number) => comment && (/^(?:@|<\/?(?:p|pre|ul|ol|li)\b)/i.test(content(n) ?? "") || items.has(n));
  let first = caretLine.number;
  while (!starts(first) && content(first - 1) != null) first--;
  let last = caretLine.number;
  while (!starts(last + 1) && content(last + 1) != null) last++;

  const item = items.get(first) ?? "";
  const indent = marker + /^[ \t]*/.exec(state.doc.line(first).text.slice(marker.length))![0];
  // The other lines of a list item line up with its text.
  const prefixOf = (i: number) => indent + (i ? item.replace(/[^\t]/g, " ") : item);
  let lines: string[] = [];
  const words: string[] = [];
  let before = 0;
  for (let n = first; n <= last; n++) {
    const line = state.doc.line(n);
    const text = content(n)!;
    if (n < caretLine.number) before += solid(text);
    else if (n === caretLine.number) {
      const offset = head - line.from - marker.length;
      before += offset > 0 ? solid(line.text.slice(marker.length, marker.length + offset)) : 0;
    }
    words.push(...(n === first ? text.slice(item.length) : text).split(GAP));
  }
  /** The words that must not start a line: there the text would be a directive that it only mentions. */
  const joined = new Set<number>();
  for (;;) {
    lines = [];
    const firstWords = [0];
    let current = "";
    for (let i = 0; i < words.length; i++) {
      const start = i;
      let word = words[i]!;
      // A dash or a number at the start of a line would make a list item of the text.
      while (comment && i + 1 < words.length && (LIST_MARKER.test(words[i + 1]!) || joined.has(i + 1)))
        word += ` ${words[++i]}`;
      const next = current ? `${current} ${word}` : word;
      if (current && countColumn(prefixOf(lines.length) + next, state.tabSize) > width) {
        lines.push(current);
        firstWords.push(start);
        current = word;
      } else current = next;
    }
    lines.push(current);
    const gap = prefixOf(1).slice(marker.length);
    const mention = firstWords.find((_, k) => comment && k > 0 && isDirective(state, gap + lines[k]!));
    if (mention == null) break;
    joined.add(mention);
  }

  const from = state.doc.line(first).from;
  const to = state.doc.line(last).to;
  const insert = lines.map((l, i) => prefixOf(i) + l).join(state.lineBreak);
  if (insert === state.sliceDoc(from, to)) return true;
  // Keep the caret after the same non-blank character of the paragraph's text; the list marker stays where it is.
  before -= solid(item);
  let caret = before < 0 ? head : from + insert.length;
  for (let i = 0, pos = from, left = before; left >= 0 && i < lines.length; i++) {
    const text = lines[i]!;
    if (left <= solid(text)) {
      let k = 0;
      for (let seen = 0; seen < left; k++) if (!/\s/.test(text[k]!)) seen++;
      caret = pos + prefixOf(i).length + k;
      break;
    }
    left -= solid(text);
    pos += prefixOf(i).length + text.length + 1;
  }
  const changes = state.changes({ from, to, insert });
  const { ranges, mainIndex } = state.selection;
  view.dispatch({
    changes,
    selection: EditorSelection.create(
      ranges.map((r, i) => (i === mainIndex ? EditorSelection.cursor(caret) : r.map(changes))),
      mainIndex,
    ),
    scrollIntoView: true,
    userEvent: "input.fill",
  });
  return true;
}
