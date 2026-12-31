/**
 * Smart Keys › Reformat block on typing '}': when a typed `}` closes a
 * multi-line `{ … }` block, reformat the block with the language server's
 * range formatting when available, and fall back to syntax-tree re-indentation
 * otherwise. Edits merge into the typing undo step via {@link joinBraceReformat}.
 */
import { Transaction, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import {
  IndentContext,
  StreamLanguage,
  StringStream,
  ensureSyntaxTree,
  forceParsing,
  getIndentation,
  indentString,
  language as languageFacet,
  matchBrackets,
  syntaxTree,
} from "@codemirror/language";
import { Tree, type NodeProp, type SyntaxNode } from "@lezer/common";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import {
  blockRangeFormatter,
  reformatOnBraceAnnotation,
  type BlockFormatContext,
  type BlockRangeFormatter,
} from "@/editor/api";
import { formatExcluded, guardFormatChanges, protectedRegions, type FormatGuardOptions } from "@/platform/formatGuard";
import { useProject } from "@/platform/project";
import { literalAt, literalRanges } from "./literals";

/** Text-like languages where `{ … }` in prose is not an indented code block. */
const PROSE_LANGS = new Set([
  "plaintext",
  "markdown",
  "mdx",
  "asciidoc",
  "restructuredtext",
  "log",
  "diff",
  "ignore",
  "gitattributes",
]);

const PARSE_BUDGET_MS = 50;
/** Matches `@codemirror/language`'s `MaxIndentScanDist` when scanning StreamLanguage state. */
const MAX_STREAM_SCAN = 10_000;
/** The longest command, in characters, whose end is looked for. */
const MAX_COMMAND = 100_000;

/**
 * Lezer node names representing string literals (including PHP heredocs/nowdocs,
 * Java text blocks, JS/TS template strings, Rust/C++ raw strings, C++ strings).
 * Deliberately excludes bare `Template` (PHP root node) and C++ `Template*` nodes.
 */
const STRING_NODE =
  /(?:^|[^A-Za-z])(String|TextBlock|Heredoc|Nowdoc|RawString|TemplateString|VerbatimString|StringLiteral)/;
const INTERPOLATION_NODE = /Interpolation|TemplateExpression/;

const literalHighlighter = tagHighlighter([
  { tag: t.comment, class: "comment" },
  { tag: t.string, class: "string" },
  { tag: t.regexp, class: "regexp" },
  { tag: t.special(t.brace), class: "templateDelimiter" },
]);
const stringHighlighter = tagHighlighter([{ tag: t.string, class: "string" }]);

export interface BraceBlock {
  /** Start of the opening `{` line. */
  from: number;
  /** End of the typed `}` (`head`). */
  to: number;
  openLine: number;
  closeLine: number;
}

export interface ReformatOnBraceOptions {
  path: string;
  language?: string;
  guard: FormatGuardOptions;
}

/**
 * CodeMirror `history({ joinToEvent })` predicate: merges the block reformat
 * transaction into the immediately preceding `}` typing undo step.
 */
export function joinBraceReformat(tr: Transaction, isAdjacent: boolean): boolean {
  return isAdjacent || !!tr.annotation(reformatOnBraceAnnotation);
}

/**
 * Returns the committed syntax tree when it covers `pos` (or the empty tree for
 * fallback-indented languages without a parser), and `null` when an active
 * parser's committed tree stops before `pos`.
 */
function parseTreeThrough(state: EditorState, pos: number): Tree | null {
  const tree = syntaxTree(state);
  if (!state.facet(languageFacet)) return tree;
  return tree.length >= pos ? tree : null;
}

function enclosingStringNodeRange(node: SyntaxNode | null, pos: number): { from: number; to: number } | null {
  for (let cur = node; cur; cur = cur.parent) {
    if (INTERPOLATION_NODE.test(cur.name)) return null;
    if (STRING_NODE.test(cur.name) && cur.from <= pos && pos < cur.to) return { from: cur.from, to: cur.to };
  }
  return null;
}

/**
 * Structural string literal enclosing `pos`: checks the outer tree first (catching
 * `parseMixed` injected strings like Java `@Query("""…""")` and JS ``css`…` ``),
 * then the inner tree (catching strings inside embedded code like Markdown fences).
 */
function structuralStringAt(tree: Tree, pos: number): { from: number; to: number } | null {
  if (tree.length === 0) return null;
  return (
    enclosingStringNodeRange(tree.resolve(pos, 1), pos) ?? enclosingStringNodeRange(tree.resolveInner(pos, 1), pos)
  );
}

function isHighlightedLiteralAt(tree: Tree, pos: number): boolean {
  if (tree.length === 0) return false;
  let hit = false;
  highlightTree(
    tree,
    literalHighlighter,
    (from, to) => {
      if (from <= pos && pos < to) hit = true;
    },
    pos,
    Math.min(tree.length, pos + 1),
  );
  return hit;
}

function isInsideLiteral(state: EditorState, tree: Tree, pos: number): boolean {
  if (tree.length === 0) return literalAt(state, pos) !== null;
  return structuralStringAt(tree, pos) !== null || isHighlightedLiteralAt(tree, pos);
}

/** Whether PHP code ending at `to` has a line after the first that starts in the markup of `?> … <?php`. */
function hasMarkupLines(state: EditorState, tree: Tree, from: number, to: number): boolean {
  const firstEnd = state.doc.lineAt(from).to;
  let found = false;
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (node.name !== "TextInterpolation") return;
      if (node.from < to && node.to > firstEnd) {
        // The closing brace itself is in the markup: a block of a `<script>` or `<style>`.
        if (node.to >= to) found = false;
        else if (state.doc.lineAt(node.from).to < node.to) found = true;
      }
      return false;
    },
  });
  return found;
}

/**
 * The multi-line `{ … }` block closed by a `}` right before `head`, or `null`
 * when `head` is not after a `}`, the brace is inside a string/comment/regex,
 * no matching `{` exists, the syntax tree is incomplete on a large file, or
 * both braces sit on the same line.
 */
export function findClosingBlock(state: EditorState, head: number, language?: string): BraceBlock | null {
  if (head < 1 || head > state.doc.length) return null;
  const bracePos = head - 1;
  if (state.sliceDoc(bracePos, head) !== "}") return null;
  // Prose documents don't indent `{ … }`, unless the caret is inside an embedded code block
  // (e.g. a fenced block in Markdown) that contributes its own `indentOnInput`.
  if (language && PROSE_LANGS.has(language) && state.languageDataAt("indentOnInput", head).length === 0) return null;

  const tree = parseTreeThrough(state, head);
  if (!tree) return null;
  if (isInsideLiteral(state, tree, bracePos)) return null;

  const match = matchBrackets(state, head, -1, { brackets: "{}" });
  if (!match?.matched || !match.end) return null;
  if (match.end.from >= bracePos || state.sliceDoc(match.end.from, match.end.to) !== "{") return null;
  if (isInsideLiteral(state, tree, match.end.from)) return null;
  // `<% if (a) { %> … <% } %>`: what is between the scriptlets is markup, not a block of code.
  const page = tree.topNode.getChild("Template") ?? tree.topNode;
  const open = page.childAfter(match.end.from);
  const crossesTags = open?.from !== page.childAfter(bracePos)?.from;
  if (crossesTags && (language === "gsp" || ((language === "jsp" || language === "ejs") && open?.name === "Scriptlet")))
    return null;

  const openLine = state.doc.lineAt(match.end.from);
  const closeLine = state.doc.lineAt(bracePos);
  if (openLine.number >= closeLine.number) return null;
  return { from: openLine.from, to: head, openLine: openLine.number, closeLine: closeLine.number };
}

function stringLiteralRanges(
  state: EditorState,
  tree: Tree,
  from: number,
  to: number,
): Array<{ from: number; to: number }> {
  if (tree.length === 0) {
    return literalRanges(state)
      .filter((r) => r.kind === "string" && r.to > from && r.from < to)
      .map((r) => ({ from: r.from, to: r.to }));
  }
  const out: Array<{ from: number; to: number }> = [];
  highlightTree(
    tree,
    stringHighlighter,
    (start, end) => {
      const last = out[out.length - 1];
      if (last && last.to >= start) last.to = Math.max(last.to, end);
      else if (end > start) out.push({ from: start, to: end });
    },
    Math.max(0, from - 1),
    Math.min(tree.length, to + 1),
  );
  return out;
}

function isStringContinuation(tree: Tree, ranges: readonly { from: number; to: number }[], lineStart: number): boolean {
  const structural = structuralStringAt(tree, lineStart);
  if (structural && structural.from < lineStart && structural.to > lineStart) return true;
  for (const r of ranges) {
    if (r.from >= lineStart) break;
    if (r.to > lineStart) return true;
  }
  return false;
}

function isStringToken(tok: string | null): boolean {
  if (!tok) return false;
  return tok.split(" ").some((name) => name === "string" || name === "stringRaw" || name.startsWith("string."));
}

/** Whether the interpolating parser is in a string: in any of its frames, or only in the `innermost` one. */
function hasActiveLiteralFrame(st: unknown, innermost = false): boolean {
  if (!st || typeof st !== "object" || !("frames" in st)) return false;
  const frames = (st as { frames?: unknown }).frames;
  if (!Array.isArray(frames)) return false;
  return (innermost ? frames.slice(-1) : frames).some(
    (f) => !!f && typeof f === "object" && !!(f as { literal?: unknown }).literal,
  );
}

interface InternalStreamParser {
  startState: (unit: number) => unknown;
  copyState?: (s: unknown) => unknown;
  blankLine?: (s: unknown, unit: number) => void;
  token: (stream: StringStream, s: unknown) => string | null;
}

interface InternalStreamLanguage {
  streamParser: InternalStreamParser;
  stateAfter: NodeProp<unknown>;
}

/** Walks `StreamLanguage`'s cached `stateAfter` checkpoints to resume just before `before`. */
function findStreamCheckpoint(
  stateAfter: NodeProp<unknown>,
  copy: (s: unknown) => unknown,
  tree: Tree,
  off: number,
  before: number,
): { state: unknown; pos: number } | null {
  const saved = off + tree.length <= before ? tree.prop(stateAfter) : undefined;
  if (saved !== undefined) return { state: copy(saved), pos: off + tree.length };
  for (let i = tree.children.length - 1; i >= 0; i--) {
    const child = tree.children[i];
    const pos = off + tree.positions[i]!;
    if (child instanceof Tree && pos < before) {
      const found = findStreamCheckpoint(stateAfter, copy, child, pos, before);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Runs a `StreamLanguage` mode from the nearest cached `stateAfter` checkpoint on `tree` before `from`:
 * `visit` gets each line up to `endLine` with the state it starts in and the style a word at its start would get,
 * and may return `false` to stop. Returns `false` when the checkpoint is too far away.
 */
function scanStream(
  state: EditorState,
  lang: StreamLanguage<unknown>,
  tree: Tree,
  from: number,
  endLine: number,
  visit: (n: number, st: unknown, nextStyle: () => string | null) => boolean | void,
  onToken?: (n: number, text: string, from: number, to: number, style: string | null) => void,
): boolean {
  const internal = lang as unknown as InternalStreamLanguage;
  const parser = internal.streamParser;
  const unit = state.tabSize;
  const copy = (s: unknown) =>
    parser.copyState ? parser.copyState(s) : s && typeof s === "object" ? { ...(s as object) } : s;
  const checkpoint =
    internal.stateAfter && tree.length > 0 ? findStreamCheckpoint(internal.stateAfter, copy, tree, 0, from) : null;
  const resumePos = checkpoint ? Math.min(checkpoint.pos + 1, state.doc.length) : 0;
  if (from - resumePos > MAX_STREAM_SCAN) return false;
  const st = checkpoint ? checkpoint.state : parser.startState(unit);
  for (let n = state.doc.lineAt(resumePos).number; n <= endLine; n++) {
    if (visit(n, st, () => parser.token(new StringStream("x", unit, unit), copy(st))) === false) return true;
    const text = state.doc.line(n).text;
    if (!text.length) {
      parser.blankLine?.(st, unit);
    } else {
      const stream = new StringStream(text, unit, unit);
      while (!stream.eol()) {
        const before = stream.pos;
        const style = parser.token(stream, st);
        if (stream.pos === before) stream.next();
        onToken?.(n, text, before, stream.pos, style);
        stream.start = stream.pos;
      }
    }
  }
  return true;
}

/**
 * For `StreamLanguage` modes (whose line-by-line tokens never span `\n`), returns the
 * 1-based line numbers in `[from, to]` that begin inside an unclosed string literal.
 */
function streamStringContinuationLines(
  state: EditorState,
  tree: Tree,
  from: number,
  to: number,
  innermost = false,
): Set<number> | null {
  const out = new Set<number>();
  const lang = state.facet(languageFacet);
  if (!(lang instanceof StreamLanguage)) return out;
  const startLine = state.doc.lineAt(from).number;
  const scanned = scanStream(state, lang, tree, from, state.doc.lineAt(to).number, (n, st, nextStyle) => {
    if (n >= startLine && n > 1 && (hasActiveLiteralFrame(st, innermost) || isStringToken(nextStyle()))) out.add(n);
  });
  return scanned ? out : null;
}

/** What a shell or PowerShell line leaves open: `$(`, strings, and heredocs, whose text starts on the next line. */
function openFrames(st: unknown): number {
  const { frames, heredocs } = st as { frames: unknown[]; heredocs?: unknown[] };
  return frames.length + (heredocs?.length ?? 0);
}

/** How the code of a line, with `"` for its strings, ends when the next line belongs to it. */
const CONTINUED = {
  shell: { spliced: /(?:^|[^\\])(?:\\\\)*\\$/, operator: /(?:^|[^\\])(?:\|&?|&&)\s*$/ },
  powershell: { spliced: /`$/, operator: /(?:^|[^`])(?:\||&&|[,=]|(?:^|[^+])\+|\s-(?:and|or|xor))\s*$/i },
};
/** What goes on with the PowerShell command before it. */
const POWERSHELL_CLAUSE = /^\s*(?:\{|\||&&|(?:else|elseif|catch|finally)\b)/i;

/**
 * The last line of the command that goes on after line `last` of the shell or PowerShell code from line `first`:
 * a heredoc, a string, `$( … )`, a pipeline or a continued line is open there, or a bracket in PowerShell. `last`
 * when nothing is, or it doesn't end.
 */
export function commandEndLine(state: EditorState, first: number, last: number): number {
  const lang = state.facet(languageFacet);
  if (!(lang instanceof StreamLanguage) || (lang.name !== "shell" && lang.name !== "powershell")) return last;
  const powershell = lang.name === "powershell";
  const { doc } = state;
  const tree = ensureSyntaxTree(state, doc.line(last).to, PARSE_BUDGET_MS) ?? syntaxTree(state);
  const limit = doc.lineAt(Math.min(doc.length, doc.line(last).to + MAX_COMMAND)).number;
  const loop = powershell && /^\s*do\b/i.test(doc.line(first).text);
  let current: unknown = null;
  let frames = 0;
  let brackets = 0;
  let inHeredoc = false;
  let code = "";
  let spliced = false;
  let operator = false;
  let end: number | null = null;
  const isOpen = () => {
    // Comments, blank lines and the text of a heredoc may come after an operator.
    spliced = CONTINUED[lang.name as "shell"].spliced.test(code);
    if (code.trim()) operator = CONTINUED[lang.name as "shell"].operator.test(code);
    code = "";
    return openFrames(current) > frames || brackets > 0 || spliced || operator;
  };
  const visit = (n: number, st: unknown, nextStyle: () => string | null) => {
    if (n < first) return true;
    const style = nextStyle();
    const inText = style === "comment" || isStringToken(style);
    if (n === first) {
      // The lines are the text of a string or a comment.
      if (inText) return false;
      frames = openFrames(st);
      current = st;
    }
    inHeredoc = !!(st as { heredocs?: unknown[] }).heredocs?.length;
    const open = isOpen() || inText;
    if (n <= last) return true;
    const { text } = doc.line(n);
    if (open || (powershell && (POWERSHELL_CLAUSE.test(text) || (loop && /^\s*(?:while|until)\b/i.test(text))))) {
      end = null;
      return true;
    }
    end ??= n - 1;
    return powershell && /^\s*(?:#.*)?$/.test(text);
  };
  scanStream(state, lang, tree, doc.line(first).from, limit, visit, (n, text, from, to, style) => {
    if (n < first || inHeredoc) return;
    const token = text.slice(from, to);
    // The shell mode takes the `#` in `a#b` for a comment.
    if (style === "comment" && (powershell || !/[^\s;&|()]$/.test(text.slice(0, from)))) return;
    code += isStringToken(style) ? '"' : token;
    if (!powershell || isStringToken(style) || token.startsWith("`")) return;
    for (const ch of token) brackets += "([{".includes(ch) ? 1 : ")]}".includes(ch) ? -1 : 0;
  });
  // The command may end with the document.
  return end ?? (current && limit === doc.lines && !isOpen() ? limit : last);
}

/**
 * 1-based numbers of the lines after the first in `[from, to]` whose indentation is part of the value
 * of a multi-line string literal. Code interpolated in a string doesn't count. Empty when the parser
 * can't reach `to` within its time budget.
 */
export function stringContinuationLines(state: EditorState, from: number, to: number): ReadonlySet<number> {
  const first = state.doc.lineAt(from).number;
  const last = state.doc.lineAt(to).number;
  if (first === last) return new Set();
  const tree = ensureSyntaxTree(state, to, PARSE_BUDGET_MS) ?? syntaxTree(state);
  const out = streamStringContinuationLines(state, tree, from, to, true) ?? new Set<number>();
  out.delete(first);
  const strings = literalRanges(state).filter(
    (r) =>
      r.kind === "string" &&
      // Zig, highlighted by the backend, starts every line of a string with `\\`; the indent before it is code.
      (tree.length > 0 || state.sliceDoc(r.from, r.from + 2) !== "\\\\"),
  );
  for (let n = first + 1; n <= last; n++) {
    const start = state.doc.line(n).from;
    // By the line break: the line itself may open with an interpolation (`${x}`) or an escape.
    if (structuralStringAt(tree, start - 1) || strings.some((r) => r.from < start && r.to >= start)) out.add(n);
  }
  return out;
}

/**
 * Syntax-tree re-indentation of every line in `[from, to]`, leaving continuation
 * lines of multi-line string literals (Java text blocks, PHP heredocs/nowdocs,
 * raw strings, C++ backslash-continued strings, template literals, injected
 * strings, and `StreamLanguage` multi-line strings) and `@formatter:off` protected
 * regions untouched.
 */
export function reindentBlockRange(
  state: EditorState,
  from: number,
  to: number,
  guard?: FormatGuardOptions,
): Array<{ from: number; to: number; insert: string }> {
  const tree = parseTreeThrough(state, to);
  // PHP's indentation rules would line the markup up with the code around it, `<pre>` text included.
  if (!tree || hasMarkupLines(state, tree, from, to)) return [];
  const strings = stringLiteralRanges(state, tree, from, to);
  const streamContinuations = streamStringContinuationLines(state, tree, from, to);
  if (!streamContinuations) return [];
  const text = guard?.formatterTagsEnabled ? state.doc.toString() : null;
  const skipped = text && guard ? protectedRegions(text, guard) : [];
  const updated: Record<number, number> = Object.create(null);
  const context = new IndentContext(state, {
    overrideIndentation: (start) => updated[start] ?? -1,
  });
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  for (let pos = from; pos <= to;) {
    const line = state.doc.lineAt(pos);
    pos = line.to + 1;
    if (streamContinuations.has(line.number) || isStringContinuation(tree, strings, line.from)) continue;
    if (skipped.some((r) => line.from >= r.from && line.from <= r.to)) continue;
    let indent = getIndentation(context, line.from);
    if (indent == null) continue;
    if (!/\S/.test(line.text)) indent = 0;
    const cur = /^[ \t]*/.exec(line.text)![0];
    const norm = indentString(state, indent);
    if (cur !== norm) {
      updated[line.from] = indent;
      changes.push({ from: line.from, to: line.from + cur.length, insert: norm });
    }
  }
  return guard && text ? guardFormatChanges(text, changes, guard) : changes;
}

/** Returns caret position and timestamp when `u` was a single-caret typing edit inserting `}`. */
function typedClosingBrace(u: ViewUpdate): { head: number; time: number | undefined } | null {
  if (!u.docChanged || u.view.composing || u.state.readOnly) return null;
  const sel = u.state.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return null;
  const head = sel.main.head;
  if (head < 1 || u.state.sliceDoc(head - 1, head) !== "}") return null;

  let typedAt = -1;
  let typedTime: number | undefined;
  for (const tr of u.transactions) {
    if (!tr.docChanged) continue;
    if (tr.isUserEvent("input.type")) {
      if (typedAt >= 0) return null;
      let count = 0;
      let end = -1;
      tr.changes.iterChanges((_fromA, _toA, fromB, toB, inserted) => {
        count++;
        const text = inserted.toString();
        if (text === "}" || (/^[ \t]*\}$/.test(text) && fromB === tr.newDoc.lineAt(toB).from)) end = toB;
      });
      if (count !== 1 || end < 0) return null;
      typedAt = end;
      typedTime = tr.annotation(Transaction.time);
    } else if (typedAt >= 0) {
      // Map through sequential follow-ups in the same dispatch (e.g. indentOnInput).
      typedAt = tr.changes.mapPos(typedAt, 1);
    } else {
      return null;
    }
  }
  return typedAt === head ? { head, time: typedTime } : null;
}

/** Reformat the closed multi-line `{ … }` block when the user types `}`. */
export function reformatOnBrace(options: ReformatOnBraceOptions): Extension {
  return ViewPlugin.fromClass(
    class {
      destroyed = false;
      seq = 0;

      update(u: ViewUpdate) {
        const typed = typedClosingBrace(u);
        if (!typed) return;
        const root = useProject.getState().project?.root ?? null;
        if (options.path && formatExcluded(options.path, root, options.guard.doNotFormat)) return;

        const mySeq = ++this.seq;
        const expectedDoc = u.state.doc;
        const expectedSelection = u.state.selection;
        const formatter = u.state.facet(blockRangeFormatter);
        const isCurrent = () =>
          !this.destroyed &&
          this.seq === mySeq &&
          !u.view.state.readOnly &&
          u.view.state.doc === expectedDoc &&
          u.view.state.selection.eq(expectedSelection);
        queueMicrotask(() => {
          void this.reformat(u.view, typed, isCurrent, formatter);
        });
      }

      async reformat(
        view: EditorView,
        typed: { head: number; time: number | undefined },
        isCurrent: () => boolean,
        formatter: BlockRangeFormatter | null,
      ) {
        if (!isCurrent()) return;
        // Commit the syntax tree through `typed.head` before matching brackets or computing indents,
        // so `syntaxTree(view.state)` is never truncated past the initial parse window.
        if (view.state.facet(languageFacet) && syntaxTree(view.state).length < typed.head) {
          forceParsing(view, typed.head, PARSE_BUDGET_MS);
          if (!isCurrent()) return;
        }
        const block = findClosingBlock(view.state, typed.head, options.language);
        if (!block) return;
        const ctx: BlockFormatContext = { from: block.from, to: block.to, typedTime: typed.time, isCurrent };
        if (formatter) {
          const handled = await formatter(view, ctx).catch(() => false);
          if (handled || !isCurrent()) return;
        }
        const state = view.state;
        const changes = reindentBlockRange(state, ctx.from, ctx.to, options.guard);
        if (!changes.length) return;
        const changeSet = state.changes(changes);
        view.dispatch({
          changes: changeSet,
          selection: state.selection.map(changeSet, -1),
          annotations: [
            reformatOnBraceAnnotation.of(true),
            ...(ctx.typedTime !== undefined ? [Transaction.time.of(ctx.typedTime)] : []),
          ],
          scrollIntoView: false,
        });
      }

      destroy() {
        this.destroyed = true;
      }
    },
  );
}
