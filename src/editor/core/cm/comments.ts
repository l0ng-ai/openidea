/**
 * Comment with Line Comment, Comment with Block Comment and Enter inside a
 * line comment, as in IDEA.
 */
import {
  EditorSelection,
  EditorState,
  Facet,
  Prec,
  countColumn,
  type ChangeSpec,
  type Line,
  type SelectionRange,
  type Text,
} from "@codemirror/state";
import type { Command, EditorView } from "@codemirror/view";
import { indentString, syntaxTree } from "@codemirror/language";
import { tsxLanguage } from "@codemirror/lang-javascript";
import type { SyntaxNode } from "@lezer/common";
import { toggleBlockComment, toggleBlockCommentByLine, toggleComment } from "@codemirror/commands";
import { indentAfter } from "./newline";
import { offsetAtVisibleColumn, visibleColumn } from "./visibleColumn";

/** Code Style › <Language> › Code Generation › Comment Code. */
export interface LineCommentStyle {
  atFirstColumn: boolean;
  addSpace: boolean;
}

export const lineCommentStyle = Facet.define<LineCommentStyle, LineCommentStyle>({
  combine: (values) => values[0] ?? { atFirstColumn: true, addSpace: false },
});

const JS_COMMENT = [{ commentTokens: { line: "//", block: { open: "/*", close: "*/" } } }];

/**
 * JSX comments out children as `{/* … *\/}`, and CodeMirror offers those tokens at every JSX node.
 * Inside a tag (between attributes) and inside `{…}` only JavaScript's own comments are valid.
 */
export const jsxCodeComments = Prec.high(
  EditorState.languageData.of((state, pos, side) => {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side);
    while (node && (node.from >= pos || node.to <= pos)) node = node.parent;
    return node && /^JSX(?!Element$|Text$)/.test(node.name) ? JS_COMMENT : [];
  }),
);

function lineToken(state: EditorState, pos: number): string | undefined {
  return state.languageDataAt<{ line?: string }>("commentTokens", pos)[0]?.line;
}

function startsLineComment(text: string, token: string): boolean {
  return text.startsWith(token) && (token !== ".." || text.length === 2 || /^[ \t]/.test(text.slice(2)));
}

const leadingWs = (text: string) => /^[ \t]*/.exec(text)![0].length;

interface Block {
  startLine: number;
  endLine: number;
  ranges: number[];
  caretUpdate: "commentStart" | "down" | "restoreSelection" | null;
}

/** The view state right after the last ⌘/, to tell a repeated ⌘/ (IDEA's previous performed action). */
const afterComment = new WeakMap<EditorView, EditorState>();

/**
 * ⌘/: comments the caret / selected lines (or uncomments when every line is
 * commented). Without a selection the caret moves down — on an empty line it
 * stays after the inserted prefix; with whole lines selected the selection
 * then starts at its first line's start.
 */
export const commentLine: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  const doc = state.doc;
  const style = state.facet(lineCommentStyle);
  const repeated = afterComment.get(view) === state;

  const blocks: Block[] = [];
  const order = state.selection.ranges.map((r, i) => ({ r, i })).sort((a, b) => a.r.from - b.r.from);
  for (const { r, i } of order) {
    const startLine = doc.lineAt(r.from).number;
    let endLine = doc.lineAt(r.to).number;
    if (!r.empty && endLine > startLine && doc.line(endLine).from === r.to) endLine--;
    const last = blocks[blocks.length - 1];
    const block = last && startLine <= last.endLine + 1 ? last : null;
    const target = block ?? { startLine, endLine, ranges: [], caretUpdate: null };
    if (!block) blocks.push(target);
    target.ranges.push(i);
    target.endLine = Math.max(target.endLine, endLine);
    const wholeLines =
      r.empty || (r.from === doc.lineAt(r.from).from && r.to === doc.lineAt(r.to).from && r.to > r.from);
    const emptyLine = !doc.lineAt(r.from).text.trim();
    target.caretUpdate =
      r.empty && emptyLine && !repeated ? "commentStart" : r.empty ? "down" : wholeLines ? "restoreSelection" : null;
  }

  const tokens = blocks.map((b) =>
    lineToken(state, doc.line(b.startLine).from + leadingWs(doc.line(b.startLine).text)),
  );
  // Languages without line comments (CSS, HTML…): block comments.
  if (tokens.some((t) => !t)) {
    const first = doc.line(blocks[0]!.startLine);
    return lineBound(state, first.from + leadingWs(first.text)) ? commentEachLine(view) : blockCommentLines(view);
  }

  let allCommented = true;
  let commentedNonEmpty = false;
  blocks.forEach((b, bi) => {
    const token = tokens[bi]!;
    const single = b.startLine === b.endLine;
    for (let n = b.startLine; n <= b.endLine; n++) {
      const text = doc.line(n).text;
      const commented = startsLineComment(text.slice(leadingWs(text)), token);
      const empty = !text.trim();
      if (commented && !empty) commentedNonEmpty = true;
      if (!commented && (single || !empty)) allCommented = false;
    }
    if (allCommented && !single && !commentedNonEmpty) allCommented = false;
  });

  const changes: ChangeSpec[] = [];
  blocks.forEach((b, bi) => {
    const token = tokens[bi]!;
    // A word token (Batch `@REM`) and reStructuredText's `..` need a separator even when comment spacing is off.
    const addSpace = style.addSpace || /\w$|^\.\.$/.test(token);
    if (allCommented) {
      for (let n = b.startLine; n <= b.endLine; n++) {
        const line = doc.line(n);
        const start = line.from + leadingWs(line.text);
        if (!startsLineComment(doc.sliceString(start, line.to), token) || !line.text.trim()) continue;
        let end = start + token.length;
        if (addSpace && doc.sliceString(end, end + 1) === " ") end++;
        // Nothing but whitespace left: the line is emptied.
        if (!doc.sliceString(end, line.to).trim()) changes.push({ from: line.from, to: line.to });
        else changes.push({ from: start, to: end });
      }
      return;
    }
    const commentStart = b.caretUpdate === "commentStart";
    const prefixFor = (shifted: number, line: { to: number }) =>
      token + (addSpace && (shifted < line.to || (commentStart && shifted < doc.length)) ? " " : "");
    if (style.atFirstColumn) {
      for (let n = b.startLine; n <= b.endLine; n++) {
        const line = doc.line(n);
        changes.push({ from: line.from, insert: prefixFor(line.from + leadingWs(line.text), line) });
      }
      return;
    }
    const min = minIndent(state, b.startLine, b.endLine, token);
    for (let n = b.startLine; n <= b.endLine; n++) {
      const line = doc.line(n);
      let cols = 0;
      let i = 0;
      for (; i < line.length && cols < min; i++) {
        const ch = line.text[i];
        if (ch === " ") cols++;
        else if (ch === "\t") cols += state.tabSize - (cols % state.tabSize);
        else break;
      }
      const prefix = prefixFor(line.from + leadingWs(line.text), line);
      if (cols >= min) changes.push({ from: line.from + i, insert: prefix });
      else changes.push({ from: line.from, to: line.from + i, insert: indentString(state, min) + prefix });
    }
  });

  const set = state.changes(changes);
  const next = set.apply(doc);
  const moveCarets = !blocks.some((b) => b.ranges.length > 1 && b.startLine !== b.endLine);
  const ranges: SelectionRange[] = state.selection.ranges.map((r) => r.map(set));
  for (const [bi, b] of blocks.entries()) {
    if (!moveCarets || !b.caretUpdate) continue;
    for (const i of b.ranges) {
      const r = ranges[i]!;
      if (b.caretUpdate === "commentStart") {
        const line = next.line(b.startLine);
        let pos = line.from + leadingWs(line.text) + tokens[bi]!.length;
        pos += leadingWs(next.sliceString(pos, line.to));
        ranges[i] = EditorSelection.cursor(Math.min(pos, next.length));
      } else if (b.caretUpdate === "down") {
        const line = next.lineAt(r.head);
        if (line.number >= next.lines) continue;
        const col = visibleColumn(line.text, r.head - line.from, state.tabSize);
        const below = next.line(line.number + 1);
        ranges[i] = EditorSelection.cursor(below.from + offsetAtVisibleColumn(below.text, col, state.tabSize));
      } else {
        const from = next.lineAt(r.from).from;
        ranges[i] = r.head >= r.anchor ? EditorSelection.range(from, r.to) : EditorSelection.range(r.to, from);
      }
    }
  }
  view.dispatch({
    changes: set,
    selection: EditorSelection.create(ranges, state.selection.mainIndex),
    scrollIntoView: true,
    userEvent: allCommented ? "delete.uncomment" : "input.comment",
  });
  // Recorded as the selection after the edit, Redo puts the caret back here instead of
  // mapping the caret from before it (the line above).
  view.dispatch({ selection: view.state.selection });
  afterComment.set(view, view.state);
  return true;
};

/** A line that ends the block above it. */
const BLOCK_END = /^[ \t]*(?:[)\]}]|(?:end|fi|done|esac)\b(?!\s*[:=.(]))/;

/**
 * Where a comment on blank lines goes: with the code below them, as in IDEA, or where Enter puts code when
 * the block ends there. Never left of the indent the first of them has already.
 */
function blankIndent(state: EditorState, startLine: number, endLine: number): number {
  const { doc, tabSize } = state;
  const indentOf = ({ text }: Line) => countColumn(text.slice(0, leadingWs(text)), tabSize);
  const own = indentOf(doc.line(startLine));
  let below = endLine + 1;
  while (below <= doc.lines && !doc.line(below).text.trim()) below++;
  if (below > doc.lines) return own;
  let above = startLine - 1;
  while (above >= 1 && !doc.line(above).text.trim()) above--;
  if (above < 1 || !BLOCK_END.test(doc.line(below).text)) return Math.max(own, indentOf(doc.line(below)));
  return Math.max(own, indentAfter(state, doc.line(above)) ?? indentOf(doc.line(above)));
}

/** Smallest indent of the non-blank lines, also no deeper than a line comment right above. */
function minIndent(state: EditorState, startLine: number, endLine: number, token: string): number {
  const doc = state.doc;
  const indentOf = (text: string) => countColumn(text.slice(0, leadingWs(text)), state.tabSize);
  let min: number | null = null;
  const scan = (from: number, to: number) => {
    for (let n = from; n <= to; n++) {
      const line = doc.line(n);
      if (!line.text.trim() && n < doc.lines) continue;
      const indent = indentOf(line.text);
      min = min === null ? indent : Math.min(min, indent);
    }
  };
  scan(startLine, endLine);
  min ??= blankIndent(state, startLine, endLine);
  if (startLine > 1) {
    const above = doc.line(startLine - 1).text;
    if (startsLineComment(above.slice(leadingWs(above)), token)) min = Math.min(min, indentOf(above));
  }
  return min;
}

// --- Block comments ---------------------------------------------------------------

type Change = { from: number; to: number; insert: string };

interface CommentPair {
  open: string;
  close: string;
}

/** The block comment token pairs the language offers at `pos`, the more specific first. */
function commentPairs(state: EditorState, pos: number): CommentPair[] {
  const pairs: CommentPair[] = [];
  for (const data of state.languageDataAt<{ block?: CommentPair }>("commentTokens", pos)) {
    const block = data?.block;
    if (!block?.open || !block.close) continue;
    if (!pairs.some((p) => p.open === block.open && p.close === block.close)) pairs.push(block);
  }
  return pairs;
}

const BLOCK_SEARCH = 50;

/** A block comment around a range: the tokens' own positions, and how much of their margin to take. */
interface BlockComment {
  open: number;
  openMargin: number;
  close: number;
  closeMargin: number;
}

/**
 * The comment `pair` around `from..to`: the tokens just outside the range, or
 * just inside it when the range takes the tokens in itself.
 */
function findBlockComment(state: EditorState, pair: CommentPair, from: number, to: number): BlockComment | null {
  const doc = state.doc;
  const before = state.sliceDoc(Math.max(0, from - BLOCK_SEARCH), from);
  const after = state.sliceDoc(to, Math.min(doc.length, to + BLOCK_SEARCH));
  const spaceBefore = /\s*$/.exec(before)![0].length;
  const spaceAfter = /^\s*/.exec(after)![0].length;
  const start = before.length - spaceBefore;
  if (
    before.slice(start - pair.open.length, start) === pair.open &&
    after.slice(spaceAfter, spaceAfter + pair.close.length) === pair.close
  )
    return {
      open: from - spaceBefore,
      openMargin: spaceBefore ? 1 : 0,
      close: to + spaceAfter,
      closeMargin: spaceAfter ? 1 : 0,
    };
  const inside = to - from <= 2 * BLOCK_SEARCH;
  const head = state.sliceDoc(from, inside ? to : from + BLOCK_SEARCH);
  const tail = inside ? head : state.sliceDoc(Math.max(from, to - BLOCK_SEARCH), to);
  const headSpace = /^\s*/.exec(head)![0].length;
  const tailSpace = /\s*$/.exec(tail)![0].length;
  const end = tail.length - tailSpace - pair.close.length;
  if (
    head.slice(headSpace, headSpace + pair.open.length) === pair.open &&
    tail.slice(end, end + pair.close.length) === pair.close
  )
    return {
      open: from + headSpace + pair.open.length,
      openMargin: /\s/.test(head.charAt(headSpace + pair.open.length)) ? 1 : 0,
      close: to - tailSpace - pair.close.length,
      closeMargin: /\s/.test(tail.charAt(end - 1)) ? 1 : 0,
    };
  return null;
}

const MARKUP_TOKEN = /<!--|-->|&(?:amp;)*(?:lt;!&ndash;|ndash;&gt;)/g;
const ESCAPED_MARKUP_TOKEN = /&(?:amp;)*(?:lt;!&ndash;|ndash;&gt;)/g;

/** Opens a comment again after a `*\/` in it. The second slash tells it from a comment of the user's. */
const REOPEN = "/*/";
/** `REOPEN` where it was put, or after the space gofmt adds between two comments. */
const REOPENED = /^[ \t]*\/\*\//;

function escapeMarkupToken(token: string): string {
  if (token === "<!--") return "&lt;!&ndash;";
  if (token === "-->") return "&ndash;&gt;";
  return `&amp;${token.slice(1)}`;
}

function unescapeMarkupToken(token: string): string {
  if (token.startsWith("&amp;")) return `&${token.slice(5)}`;
  return token === "&lt;!&ndash;" ? "<!--" : "-->";
}

/** Whether `/* *\/` ends at the first `*\/` in the language at `pos`, whatever it opened inside. */
function flatComments(state: EditorState, pair: CommentPair, pos: number): boolean {
  return /^\{?\/\*$/.test(pair.open) && state.languageDataAt<boolean>("flatBlockComments", pos).includes(true);
}

/**
 * What to change in `from..to` for `pair` to comment out all of it. A `*\/` inside, of a comment or in a
 * string, would end the comment, so a new one opens right after it. Markup comments can't do that in
 * XML: their tokens are escaped, as in IDEA.
 */
function nestComments(state: EditorState, pair: CommentPair, from: number, to: number): Change[] {
  const text = state.sliceDoc(from, to);
  if (pair.open === "<!--")
    return [...text.matchAll(MARKUP_TOKEN)].map((m) => ({
      from: from + m.index,
      to: from + m.index + m[0].length,
      insert: escapeMarkupToken(m[0]),
    }));
  if (!flatComments(state, pair, from)) return [];
  return [...text.matchAll(/\*\//g)].map((m) => {
    const end = from + m.index + 2;
    return { from: end, to: end, insert: REOPEN };
  });
}

/** Takes `nestComments` back; null when an end token in `from..to` is not its work. */
function unnestComments(state: EditorState, pair: CommentPair, from: number, to: number): Change[] | null {
  const text = state.sliceDoc(from, to);
  if (pair.open === "<!--") {
    if (text.includes("-->")) return null;
    return [...text.matchAll(ESCAPED_MARKUP_TOKEN)].map((m) => ({
      from: from + m.index,
      to: from + m.index + m[0].length,
      insert: unescapeMarkupToken(m[0]),
    }));
  }
  const changes: Change[] = [];
  let pos = 0;
  for (let close = text.indexOf("*/"); close >= 0; close = text.indexOf("*/", pos)) {
    const end = close + 2;
    const reopened = REOPENED.exec(text.slice(end));
    if (!reopened) return null;
    pos = end + reopened[0].length;
    changes.push({ from: from + end, to: from + pos, insert: "" });
  }
  return changes.length && !flatComments(state, pair, from) ? null : changes;
}

/** Braces without code: `{/* … *\/}` or `{}`. */
const EMPTY_BRACES = /\{(?:\s|\/\/.*|\/\*(?:[^*]|\*(?!\/))*\*\/)*\}/g;

/**
 * The innermost node after `pos`. The parser can read what follows a JSX child without code, `{/* … *\/}`, as the
 * rest of that child's expression, so JSX with such braces is parsed again with a number in them.
 */
function jsxNodeAt(state: EditorState, pos: number): SyntaxNode {
  const inner = syntaxTree(state).resolveInner(pos, 1);
  let root: SyntaxNode | null = null;
  for (let node: SyntaxNode | null = inner; node; node = node.parent) if (node.name === "JSXElement") root = node;
  if (!root) return inner;
  const { from, to } = root;
  const text = state.sliceDoc(from, to);
  const filled = text.replace(EMPTY_BRACES, (braces, at: number) => {
    if (braces.length > 2) return `{0${" ".repeat(braces.length - 3)}}`;
    // `{}` has no room for it. After `)` it is a function's body.
    return from + at === pos || /\)\s*$/.test(text.slice(0, at)) ? braces : "0 ";
  });
  if (filled === text) return inner;
  // Blanks in front keep the positions.
  return tsxLanguage.parser.parse(" ".repeat(from) + filled).resolveInner(pos, 1);
}

/** Whether the `{` at `pos` opens the `{…}` of a JSX `parent`: an attribute's value, or a child of an element. */
function opensJsxBraces(state: EditorState, pos: number, parent: "JSXAttribute" | "JSXElement"): boolean {
  const node = jsxNodeAt(state, pos);
  const escape = node.name === "JSXEscape" ? node : node.parent;
  return escape?.name === "JSXEscape" && escape.from === pos && escape.parent?.name === parent;
}

const JSX_CHILD_COMMENT: CommentPair = { open: "{/*", close: "*/}" };
/** A line that opens or closes a Markdown code block. */
const FENCE = /^[ \t]*(?:```|~~~)/;

/** The lines the selection touches, from their first non-blank column to their end. */
function selectedLines(state: EditorState): { from: number; to: number }[] {
  const ranges: { from: number; to: number }[] = [];
  const doc = state.doc;
  for (const r of state.selection.ranges) {
    const firstLine = doc.lineAt(r.from);
    let lastLine = r.to <= firstLine.to ? firstLine : doc.lineAt(r.to);
    if (lastLine.from > firstLine.from && lastLine.from === r.to)
      lastLine = r.to === firstLine.to + 1 ? firstLine : doc.lineAt(r.to - 1);
    const last = ranges[ranges.length - 1];
    if (last && last.to > firstLine.from) last.to = lastLine.to;
    else ranges.push({ from: firstLine.from + leadingWs(firstLine.text), to: lastLine.to });
  }
  return ranges;
}

/**
 * Removes the block comment wrapping every one of `ranges`; false when one of
 * them is not commented (the caller then comments instead).
 *
 * The pair to look for is read at both ends of a range and past its last line,
 * and just outside matching tokens. A comment can span syntax contexts:
 * a JSX `{/* … *\/}` is the extreme case — it sits in JSX children,
 * while its own text parses as JavaScript, where the tokens are `/* … *\/`. The
 * widest pair wins when several fit, so the outer comment is the one removed.
 */
function uncommentBlock(view: EditorView, ranges: { from: number; to: number }[]): boolean {
  const { state } = view;
  const doc = state.doc;
  const comments = ranges.map((r) => {
    const pairs = commentPairs(state, r.from);
    for (const pos of [r.to, doc.lineAt(r.to).to])
      for (const pair of commentPairs(state, pos))
        if (!pairs.some((p) => p.open === pair.open && p.close === pair.close)) pairs.push(pair);
    let best: { pair: CommentPair; comment: BlockComment } | null = null;
    for (const pair of pairs) {
      const comment = findBlockComment(state, pair, r.from, r.to);
      // `icon={/* … */}` is a value with a comment in it.
      if (comment && pair.open === "{/*" && opensJsxBraces(state, comment.open - pair.open.length, "JSXAttribute"))
        continue;
      if (
        comment &&
        pair.open === "/*" &&
        !pairs.some((p) => p.open === JSX_CHILD_COMMENT.open) &&
        state.sliceDoc(comment.close, comment.close + 3) === JSX_CHILD_COMMENT.close &&
        state.sliceDoc(comment.open - 3, comment.open) === JSX_CHILD_COMMENT.open &&
        opensJsxBraces(state, comment.open - 3, "JSXElement")
      )
        pairs.push(JSX_CHILD_COMMENT);
      if (comment)
        for (const pos of [
          Math.max(0, comment.open - pair.open.length - 1),
          Math.min(doc.length, comment.close + pair.close.length + 1),
        ])
          for (const outer of commentPairs(state, pos))
            if (!pairs.some((p) => p.open === outer.open && p.close === outer.close)) pairs.push(outer);
      if (comment && (!best || comment.open - pair.open.length < best.comment.open - best.pair.open.length))
        best = { pair, comment };
    }
    return best;
  });
  const nested = comments.map((done) =>
    done ? unnestComments(state, done.pair, done.comment.open, done.comment.close) : null,
  );
  // End tokens from separate comments must not be removed across live code.
  for (const [i, done] of comments.entries()) {
    if (!done || nested[i]?.length) continue;
    const { pair, comment } = done;
    if (!state.sliceDoc(comment.open, comment.close).includes(pair.close)) continue;
    let node = syntaxTree(state).resolveInner(comment.open, 1);
    while (node.parent && !/comment/i.test(node.name)) node = node.parent;
    // A parser-confirmed nested comment can legitimately contain closing tokens.
    if (
      !/comment/i.test(node.name) ||
      node.from !== comment.open - pair.open.length ||
      node.to !== comment.close + pair.close.length
    )
      return true;
  }
  if (comments.some((c) => !c)) return false;

  const changes: ChangeSpec[] = [];
  for (const [i, done] of comments.entries()) {
    const { pair, comment } = done!;
    const end = comment.close + pair.close.length;
    const lines = codeBlockTokenLines(doc, pair, comment.open, comment.close);
    if (lines) {
      changes.push(...lines, ...(nested[i] ?? []));
      continue;
    }
    // The end token goes, and with it the need to open the comment around this one again.
    const reopened = flatComments(state, pair, comment.open)
      ? REOPENED.exec(state.sliceDoc(end, doc.lineAt(end).to))
      : null;
    changes.push(
      ...(nested[i] ?? []),
      { from: comment.open - pair.open.length, to: comment.open + comment.openMargin },
      { from: comment.close - comment.closeMargin, to: end + (reopened?.[0].length ?? 0) },
    );
  }
  view.dispatch({ changes, scrollIntoView: true, userEvent: "delete.uncomment" });
  return true;
}

/** On blank lines without a selection: an empty block comment with the caret between its delimiters. */
function emptyBlockComment(view: EditorView): boolean {
  const { state } = view;
  const blank = state.selection.ranges.every((r) => r.empty && !state.doc.lineAt(r.head).text.trim());
  if (!blank) return false;
  const tokens = state.languageDataAt<{ block?: { open: string; close: string } }>(
    "commentTokens",
    state.selection.main.head,
  )[0]?.block;
  if (!tokens) return false;
  view.dispatch(
    state.changeByRange((r) => ({
      changes: { from: r.head, insert: `${tokens.open}  ${tokens.close}` },
      range: EditorSelection.cursor(r.head + tokens.open.length + 1),
    })),
    { scrollIntoView: true, userEvent: "input.comment" },
  );
  return true;
}

/**
 * The lines of a `{/*` and a `*\/}` that `wrapInJsxComment` put above and below an MDX code block, to delete; null when
 * the tokens at `open` and `close` aren't such lines.
 */
function codeBlockTokenLines(doc: Text, pair: CommentPair, open: number, close: number): Change[] | null {
  const first = doc.lineAt(open);
  const last = doc.lineAt(close);
  if (pair.open !== JSX_CHILD_COMMENT.open || first.text.trim() !== pair.open || last.text.trim() !== pair.close)
    return null;
  if (!FENCE.test(doc.line(first.number + 1).text) && !FENCE.test(doc.line(last.number - 1).text)) return null;
  return [
    { from: first.from, to: first.to + 1, insert: "" },
    { from: last.from - 1, to: last.to, insert: "" },
  ];
}

/** Whether a JSX element that is not a child of another one, `(<b/>)` or `{<b/>}`, starts at `pos`. */
function startsJsxExpression(state: EditorState, pos: number): boolean {
  let node = jsxNodeAt(state, pos);
  while (node.name !== "JSXElement" && node.from === pos && node.parent) node = node.parent;
  return node.name === "JSXElement" && node.from === pos && node.parent?.name !== "JSXElement";
}

/** ⌘⇧/: block comments the selection, or takes the block comment back out. */
export const commentBlock: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  const ranges = state.selection.ranges.map((r) => ({ from: r.from, to: r.to }));
  if (uncommentBlock(view, ranges)) return true;
  const multiline = state.selection.ranges.some(
    (r) => state.doc.lineAt(r.from).number != state.doc.lineAt(r.to).number,
  );
  const bound = multiline ? lineBound(state, state.selection.main.from) : null;
  if (!bound && emptyBlockComment(view)) return true;
  // The language's own tokens at these places are those of the other side of the braces.
  const ownPair = (pos: number) => startsJsxExpression(state, pos) || opensJsxBraces(state, pos, "JSXElement");
  if (!bound && ranges.some((r) => ownPair(r.from) || hasNested(state, r))) return commentRanges(view, ranges, true);
  if (!bound) return toggleBlockComment(view);
  const { open, close } = bound.multiline;
  view.dispatch(
    state.changeByRange((r) => ({
      changes: [
        { from: r.from, insert: open },
        { from: r.to, insert: close },
      ],
      range: EditorSelection.range(r.from + open.length, r.to + open.length),
    })),
    { scrollIntoView: true, userEvent: "input.comment" },
  );
  return true;
};

/** `{/* … *\/}` is only a comment between JSX children; around an element used as a value it is an object. */
function pairAt(state: EditorState, pos: number): CommentPair | undefined {
  if (startsJsxExpression(state, pos)) return { open: "/*", close: "*/" };
  if (opensJsxBraces(state, pos, "JSXElement")) return JSX_CHILD_COMMENT;
  return state.languageDataAt<{ block?: CommentPair }>("commentTokens", pos, 1)[0]?.block;
}

function hasNested(state: EditorState, { from, to }: { from: number; to: number }): boolean {
  const pair = pairAt(state, from);
  return !!pair && nestComments(state, pair, from, to).length > 0;
}

/** Comments out those of `ranges` that aren't yet; `selected` when they are the selection. */
function commentRanges(view: EditorView, ranges: { from: number; to: number }[], selected: boolean): boolean {
  const { state } = view;
  const pairs = ranges.map(({ from, to }) => {
    const pair = pairAt(state, from);
    const commented = [pair, ...commentPairs(state, from)].some((p) => p && findBlockComment(state, p, from, to));
    return commented ? undefined : pair;
  });
  const changes: ChangeSpec[] = [];
  let shift = 0;
  const targets = ranges.map(({ from, to }, i) => {
    const pair = pairs[i];
    if (!pair) return { from: from + shift, to: to + shift };
    const open = `${pair.open} `;
    const close = ` ${pair.close}`;
    const nested = nestComments(state, pair, from, to);
    changes.push({ from, insert: open }, ...nested, { from: to, insert: close });
    const start = from + shift + open.length;
    shift += open.length + nested.reduce((sum, c) => sum + c.insert.length - (c.to - c.from), 0);
    const target = { from: start, to: to + shift };
    shift += close.length;
    return target;
  });
  const selection = state.selection.ranges.map((r, i) => {
    const { from, to } = targets[i] ?? r;
    return r.anchor <= r.head ? EditorSelection.range(from, to) : EditorSelection.range(to, from);
  });
  view.dispatch({
    changes,
    selection: selected ? EditorSelection.create(selection, state.selection.mainIndex) : undefined,
    scrollIntoView: true,
    userEvent: "input.comment",
  });
  return true;
}

/**
 * Language data `lineBoundComments` of a language whose block comment can't span lines
 * (Django's `{# #}`): `multiline` is the comment to use across lines.
 */
interface LineBoundComments {
  multiline: CommentPair;
}

function lineBound(state: EditorState, pos: number): LineBoundComments | null {
  return state.languageDataAt<LineBoundComments>("lineBoundComments", pos)[0] ?? null;
}

/**
 * ⌘/ where a block comment can't span lines: each non-blank line gets its own, or loses it
 * when every one has one. A caret alone moves down, as with line comments.
 */
function commentEachLine(view: EditorView): boolean {
  const { state } = view;
  const doc = state.doc;
  const lines = new Set<number>();
  for (const r of state.selection.ranges) {
    const first = doc.lineAt(r.from).number;
    let last = doc.lineAt(r.to).number;
    if (last > first && doc.line(last).from === r.to) last--;
    for (let n = first; n <= last; n++) lines.add(n);
  }
  const targets = [...lines]
    .sort((a, b) => a - b)
    .map((n) => doc.line(n))
    .filter((line) => line.text.trim());
  const pairs = targets.map((line) => commentPairs(state, line.from + leadingWs(line.text))[0]);
  if (!targets.length || pairs.some((p) => !p)) return blockCommentLines(view);
  const commented = targets.every((line, i) => {
    const text = line.text.trim();
    return text.startsWith(pairs[i]!.open) && text.endsWith(pairs[i]!.close);
  });
  const changes: ChangeSpec[] = targets.map((line, i) => {
    const { open, close } = pairs[i]!;
    const start = line.from + leadingWs(line.text);
    const end = line.from + line.text.trimEnd().length;
    if (!commented)
      return [
        { from: start, insert: `${open} ` },
        { from: end, insert: ` ${close}` },
      ];
    const inner = state.sliceDoc(start + open.length, end - close.length);
    return { from: start, to: end, insert: inner.replace(/^ /, "").replace(/ $/, "") };
  });
  const caret = state.selection.ranges.length === 1 && state.selection.main.empty;
  const changeSet = state.changes(changes);
  const next = caret ? doc.lineAt(state.selection.main.head).number + 1 : 0;
  view.dispatch({
    changes: changeSet,
    selection:
      caret && next <= doc.lines
        ? EditorSelection.cursor(changeSet.mapPos(doc.line(next).from + leadingWs(doc.line(next).text)))
        : state.selection.map(changeSet),
    scrollIntoView: true,
    userEvent: commented ? "delete.uncomment" : "input.comment",
  });
  return true;
}

/** The comments of HTML, of Go's HTML templates and between JSX children. */
const MARKUP_COMMENTS = new Map([
  ["{/*", "*/}"],
  ["<!--", "-->"],
  ["{{/*", "*/}}"],
]);

/** Markup comments cannot nest. Keep existing blocks intact when wrapping live lines. */
function toggleMarkupLines(view: EditorView, ranges: { from: number; to: number }[]): boolean {
  const { state } = view;
  const { doc } = state;
  const remove: ChangeSpec[] = [];
  const wrap: ChangeSpec[] = [];
  let jsx = false;
  for (const { from, to } of ranges) {
    const text = doc.sliceString(from, to);
    const pairs = commentPairs(state, from);
    let [pair] = pairs;
    if (pair?.open === "{/*") {
      jsx = true;
      // MDX files can still have `<!-- -->` from MDX 1.
      pair = pairs.find((p) => text.trimStart().startsWith(p.open));
    }
    if (!pair || MARKUP_COMMENTS.get(pair.open) !== pair.close) return false;
    const last = doc.lineAt(to).number;
    for (let n = doc.lineAt(from).number; n <= last; n++) {
      const line = doc.line(n);
      if (!line.text.trim()) continue;
      const start = line.from + leadingWs(line.text);
      if (!text.startsWith(pair.open, start - from)) {
        if (line.text.includes(pair.open) || line.text.includes(pair.close)) return false;
        wrap.push(
          { from: start, insert: `${pair.open} ` },
          { from: line.from + line.text.trimEnd().length, insert: ` ${pair.close}` },
        );
        continue;
      }
      const inner = start - from + pair.open.length;
      let close = text.indexOf(pair.close, inner);
      // The `*/}` of a comment inside this one, which `nestComments` opened again: `{/* a {/* b *//*/} */}`.
      while (jsx && text.endsWith("*//", close)) close = text.indexOf(pair.close, close + 1);
      if (close < 0) return false;
      const end = from + close + pair.close.length;
      const closingLine = doc.lineAt(end);
      if (doc.sliceString(end, closingLine.to).trim()) return false;
      n = closingLine.number;
      // A run of spaces after the opener is indentation, not a separator.
      const lines = codeBlockTokenLines(doc, pair, from + inner, from + close);
      if (lines) {
        remove.push(...lines, ...(unnestComments(state, pair, from + inner, from + close) ?? []));
        continue;
      }
      const left = inner + (text[inner] === " " && text[inner + 1] !== " " ? 1 : 0);
      const right = close - (text[close - 1] === " " ? 1 : 0);
      remove.push(
        { from: start, to: from + left },
        ...(unnestComments(state, pair, from + inner, from + close) ?? []),
        { from: from + Math.max(left, right), to: end },
      );
    }
  }
  if (!remove.length) return false;
  // Live JSX goes into one comment: a line of a tag or a code block can't have its own.
  if (jsx && wrap.length) return wrapInJsxComment(view, ranges);
  view.dispatch({
    changes: wrap.length ? wrap : remove,
    scrollIntoView: true,
    userEvent: wrap.length ? "input.comment" : "delete.uncomment",
  });
  return true;
}

/** Puts each of `ranges` into a `{/* … *\/}`. */
function wrapInJsxComment(view: EditorView, ranges: { from: number; to: number }[]): boolean {
  const { state } = view;
  let fenced = false;
  const changes = state.changes(
    ranges.flatMap(({ from, to }) => {
      const first = state.doc.lineAt(from);
      // A fence of an MDX code block needs its line to itself: with `*\/}` after it, it would open another block.
      const own = FENCE.test(first.text) || FENCE.test(state.doc.lineAt(to).text);
      fenced ||= own;
      const space = own ? state.lineBreak + first.text.slice(0, leadingWs(first.text)) : " ";
      return [
        { from, insert: JSX_CHILD_COMMENT.open + space },
        ...nestComments(state, JSX_CHILD_COMMENT, from, to),
        { from: to, insert: space + JSX_CHILD_COMMENT.close },
      ];
    }),
  );
  view.dispatch({
    changes,
    // The lines of the tokens are selected too, for the next ⌘/ to find.
    selection: fenced
      ? EditorSelection.create(
          state.selection.ranges.map((r) => {
            const from = changes.mapPos(r.from, -1);
            const to = changes.mapPos(r.to, 1);
            return r.anchor <= r.head ? EditorSelection.range(from, to) : EditorSelection.range(to, from);
          }),
          state.selection.mainIndex,
        )
      : undefined,
    scrollIntoView: true,
    userEvent: "input.comment",
  });
  return true;
}

/** ⌘/ in a language without line comments (CSS, HTML…): the block comment of the lines. */
function blockCommentLines(view: EditorView): boolean {
  const ranges = selectedLines(view.state);
  if (ranges.some((r) => r.to > view.state.doc.lineAt(r.from).to) && toggleMarkupLines(view, ranges)) return true;
  if (uncommentBlock(view, ranges)) return true;
  const { state } = view;
  if (
    ranges.every(
      (r) =>
        /^(?:\{|```|~~~)/.test(state.sliceDoc(r.from, r.from + 3)) &&
        commentPairs(state, state.doc.lineAt(r.from).from)[0]?.open === JSX_CHILD_COMMENT.open,
    )
  )
    return wrapInJsxComment(view, ranges);
  if (ranges.some((r) => hasNested(state, r))) return commentRanges(view, ranges, false);
  // Each line by its own tokens; `toggleComment` goes by the main selection's alone.
  return toggleBlockCommentByLine(view) || toggleComment(view);
}

// --- Enter in a line comment ------------------------------------------------------

/** The start of the line comment the caret is in (after its prefix), else -1. */
function lineCommentStart(state: EditorState, pos: number, token: string): number {
  if (pos < 1) return -1;
  const tree = syntaxTree(state);
  if (!tree.length) return -1;
  const node = tree.resolveInner(pos, -1);
  if (!/comment/i.test(node.type.name) || node.from >= pos) return -1;
  const line = state.doc.lineAt(pos);
  if (node.from < line.from || !state.sliceDoc(node.from, pos).startsWith(token)) return -1;
  return node.from + token.length <= pos ? node.from : -1;
}

/** Languages whose `///` (and Rust's `//!`) line comments are documentation. */
const DOC_LINE_COMMENT_LANGS = new Set(["rust", "csharp", "java", "dart", "swift", "fsharp", "fsharp.signature"]);

/**
 * Enter at the end of a `///` / `//!` documentation line continues the documentation on the
 * next line (`/// |`), as RustRover and Rider do; plain `//` comments end there. In C# and
 * Java the text after the caret goes along, so a split `<summary></summary>` stays documentation.
 */
export function enterAfterDocLineComment(language: string): Command {
  return (view) => {
    const { state } = view;
    if (!DOC_LINE_COMMENT_LANGS.has(language) || state.readOnly) return false;
    if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
    const pos = state.selection.main.head;
    const line = state.doc.lineAt(pos);
    const rest = state.sliceDoc(pos, line.to);
    const m = /^([ \t]*)(\/\/\/|\/\/!)(?!\/)/.exec(line.text);
    if (!m || (m[2] === "//!" && language !== "rust")) return false;
    if (rest.trim() && ((language !== "csharp" && language !== "java") || pos < line.from + m[0].length)) return false;
    // The lines of a text block can start with `///` too.
    if (language === "java" && lineCommentStart(state, pos, "///") < 0) return false;
    const insert = `${state.lineBreak}${m[1]}${m[2]} `;
    view.dispatch({
      changes: { from: pos, to: rest.trim() ? pos + leadingWs(rest) : line.to, insert },
      selection: { anchor: pos + insert.length },
      scrollIntoView: true,
      userEvent: "input",
    });
    return true;
  };
}

/**
 * Enter inside a `//` comment with text after the caret: the rest moves to a
 * new line that continues the comment (with the comment's own spacing).
 */
export const enterInLineComment: Command = (view) => {
  const { state } = view;
  if (state.readOnly || state.selection.ranges.some((r) => !r.empty)) return false;
  const doc = state.doc;
  const plans: Array<{ changes: ChangeSpec[]; caret: number }> = [];
  for (const r of state.selection.ranges) {
    const pos = r.head;
    const token = lineToken(state, pos);
    if (!token) return false;
    const start = lineCommentStart(state, pos, token);
    if (start < 0) return false;
    const line = doc.lineAt(pos);
    const offset = pos + leadingWs(doc.sliceString(pos, line.to));
    if (offset >= line.to) return false;
    const indent = line.text.slice(0, leadingWs(line.text));
    const onlyComment = start === line.from + indent.length;
    const br = state.lineBreak;
    if (doc.sliceString(offset, offset + token.length) === token) {
      // The rest is a comment already: break before it.
      const after = offset + token.length;
      const changes: ChangeSpec[] = [{ from: offset, insert: br + indent }];
      if (after < line.to && doc.sliceString(after, after + 1) !== " ") changes.push({ from: after, insert: " " });
      plans.push({ changes, caret: onlyComment ? token.length + 1 : 0 });
      continue;
    }
    let spacing = " ";
    let to = pos;
    if (onlyComment) {
      const own = /^[ \t]*/.exec(doc.sliceString(start + token.length, line.to))![0];
      if (own) spacing = own;
      to = offset;
    } else if (doc.sliceString(pos, pos + 1) === " ") spacing = "";
    plans.push({
      changes: [{ from: pos, to, insert: br + indent + token + spacing }],
      caret: onlyComment ? token.length + spacing.length : 0,
    });
  }
  const tr = state.changeByRange((r) => {
    const plan = plans[state.selection.ranges.indexOf(r)]!;
    const set = state.changes(plan.changes);
    // The caret lands on the new line, after its indent (and the prefix when the comment owns the line).
    let lineStart = -1;
    set.iterChanges((_fa, _ta, fromB, _tb, inserted) => {
      const text = inserted.toString();
      const at = text.indexOf(state.lineBreak);
      if (lineStart < 0 && at >= 0) lineStart = fromB + at + state.lineBreak.length;
    });
    const indent = leadingWs(doc.lineAt(r.head).text);
    return { changes: set, range: EditorSelection.cursor(lineStart + indent + plan.caret) };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: "input" }));
  return true;
};
