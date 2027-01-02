/**
 * IDEA editing commands on top of @codemirror/commands.
 */
import {
  CharCategory,
  EditorSelection,
  Facet,
  StateEffect,
  StateField,
  countColumn,
  findColumn,
  type ChangeSet,
  type ChangeSpec,
  type EditorState,
  type Line,
  type SelectionRange,
  type Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import { Direction, EditorView, type Command } from "@codemirror/view";
import {
  foldedRanges,
  forceParsing,
  syntaxTree,
  getIndentUnit,
  indentString,
  getIndentation,
  ensureSyntaxTree,
  language as languageFacet,
} from "@codemirror/language";
import {
  copyLineDown,
  cursorGroupLeft,
  cursorGroupRight,
  deleteGroupForward,
  deleteLine as deleteDocLine,
  moveLineDown,
  moveLineUp,
  selectGroupLeft,
  selectGroupRight,
} from "@codemirror/commands";
import { SearchCursor } from "@codemirror/search";
import { lineContinuation } from "./lineContinuation";
import { newlineAndIndent } from "./newline";
import { humpLeft, humpRight, wordStartLeft, type WordEdges } from "../model/camelHumps";
import {
  cycleIdentifierCase,
  nextIdentifierCase,
  toIdentifierCase,
  wordSpan,
  type IdentifierCase,
} from "../model/identifierCase";
import { restartSticky } from "./stickySelection";
import { documentLanguage } from "./renderedDocs";
import { stringSeam } from "./joinStrings";
import { stringContinuationLines } from "./reformatOnBrace";
import { regExpEscapes, textEscapes } from "./textEscapes";
import { isYamlEntry, planYamlMove } from "./yamlMove";
import { charAround } from "@/platform/codePoints";
import type { WordMoveStops } from "@/platform/editorSettings";

type Tree = ReturnType<typeof syntaxTree>;
type Node = ReturnType<Tree["resolveInner"]>;

// --- moves and deletes by word ------------------------------------------------

/** Where a move stops for each "When moving by words" choice. */
function wordEdges(stops: WordMoveStops, forward: boolean): WordEdges {
  return {
    start: stops === "both" || stops === "start" || stops === (forward ? "neighbor" : "current"),
    end: stops === "both" || stops === "end" || stops === (forward ? "current" : "neighbor"),
  };
}

function humpTarget(
  state: EditorState,
  pos: number,
  forward: boolean,
  camel = true,
  edges = wordEdges("current", forward),
): number {
  const line = state.doc.lineAt(pos);
  const col = pos - line.from;
  if (forward) {
    if (col >= line.length) return Math.min(state.doc.length, line.to + 1);
    return line.from + humpRight(line.text, col, edges);
  }
  if (col <= 0) return Math.max(0, line.from - 1);
  return line.from + (camel ? humpLeft(line.text, col, edges) : wordStartLeft(line.text, col));
}

/** Like CodeMirror's moves by group, where the whitespace between words includes line breaks. */
function wordTarget(view: EditorView, range: SelectionRange, forward: boolean, edges: WordEdges): SelectionRange {
  const categorize = view.state.charCategorizer(range.head);
  const entering = forward ? edges.start : edges.end;
  const leaving = forward ? edges.end : edges.start;
  return view.moveByChar(range, forward, (first) => {
    let current = categorize(first);
    return (next) => {
      const category = categorize(next);
      if (category === current) return true;
      if (current === CharCategory.Space ? entering : leaving || category !== CharCategory.Space) return false;
      current = category;
      return true;
    };
  });
}

function moveWord(right: boolean, extend: boolean, stops: WordMoveStops): Command {
  return (view) => {
    const { selection } = view.state;
    const forward = right === (view.textDirectionAt(selection.main.head) === Direction.LTR);
    const edges = wordEdges(stops, forward);
    const next = EditorSelection.create(
      selection.ranges.map((r) => {
        if (!extend && !r.empty) return EditorSelection.cursor(forward ? r.to : r.from);
        // As CodeMirror extends a selection without a direction (a double click on macOS).
        const flip = extend && r.undirectional && r.head >= r.anchor !== forward;
        const from = flip ? EditorSelection.range(r.head, r.anchor) : r;
        const target = wordTarget(view, from, forward, edges);
        if (!extend) return target;
        const { head, goalColumn, bidiLevel, assoc } = target;
        return EditorSelection.range(from.anchor, head, goalColumn, bidiLevel ?? undefined, assoc);
      }),
      selection.mainIndex,
    );
    if (next.eq(selection)) return false;
    view.dispatch({ selection: next, scrollIntoView: true, userEvent: "select" });
    return true;
  };
}

function moveHump(forward: boolean, extend: boolean, stops: WordMoveStops): Command {
  const edges = wordEdges(stops, forward);
  return (view) => {
    const sel = EditorSelection.create(
      view.state.selection.ranges.map((r) => {
        if (!extend && !r.empty) return EditorSelection.cursor(forward ? r.to : r.from);
        const head = humpTarget(view.state, r.head, forward, true, edges);
        return extend ? EditorSelection.range(r.anchor, head) : EditorSelection.cursor(head);
      }),
      view.state.selection.mainIndex,
    );
    view.dispatch({ selection: sel, scrollIntoView: true, userEvent: "select" });
    return true;
  };
}

export interface WordMoveMode {
  camelHumps: boolean;
  stops: WordMoveStops;
}

/** The caret move (`extend`: the selection move) by word to the left or right. */
export function moveByWord(side: "left" | "right", extend: boolean, { camelHumps, stops }: WordMoveMode): Command {
  const right = side === "right";
  if (camelHumps) return moveHump(right, extend, stops);
  if (stops !== "current") return moveWord(right, extend, stops);
  if (extend) return right ? selectGroupRight : selectGroupLeft;
  return right ? cursorGroupRight : cursorGroupLeft;
}

function deleteHump(forward: boolean, camel = true): Command {
  return (view) => {
    if (view.state.readOnly) return false;
    const tr = view.state.changeByRange((r) => {
      if (!r.empty) return { changes: { from: r.from, to: r.to }, range: EditorSelection.cursor(r.from) };
      const target = humpTarget(view.state, r.head, forward, camel);
      const from = Math.min(target, r.head);
      const to = Math.max(target, r.head);
      return { changes: { from, to }, range: EditorSelection.cursor(from) };
    });
    view.dispatch(
      view.state.update(tr, { scrollIntoView: true, userEvent: forward ? "delete.forward" : "delete.backward" }),
    );
    return true;
  };
}

export const deleteHumpBackward = deleteHump(false);
export const deleteHumpForward = deleteHump(true);
/** ⌥⌫ / Ctrl+Backspace without CamelHumps: the whitespace before the caret and the word (or punctuation run) before it. */
export const deleteWordBackward = deleteHump(false, false);

/** The deletes by word the editor keys run in each mode: `[without CamelHumps, with CamelHumps]`. */
const WORD_DELETES = {
  deleteToStart: [deleteWordBackward, deleteHumpBackward],
  deleteToEnd: [deleteGroupForward, deleteHumpForward],
} satisfies Record<string, [Command, Command]>;

/** IDEA's "… in Different "CamelHumps" Mode": the word command of the mode "Use CamelHumps words" is not set to. */
export function inDifferentHumpsMode(
  op: "left" | "right" | "selectLeft" | "selectRight" | keyof typeof WORD_DELETES,
  { camelHumps, stops }: WordMoveMode,
): Command {
  if (op === "deleteToStart" || op === "deleteToEnd") return WORD_DELETES[op][camelHumps ? 0 : 1];
  const side = op === "left" || op === "selectLeft" ? "left" : "right";
  return moveByWord(side, op !== side, { camelHumps: !camelHumps, stops });
}

// --- lines / selections -------------------------------------------------------

/**
 * The whole lines `[from, to]` touches, grown to the visual lines they are
 * part of: a folded region's lines go together with the line it is shown on.
 */
export function visualLineSpan(state: EditorState, from: number, to: number): { from: number; to: number } {
  let a = state.doc.lineAt(from).from;
  let b = state.doc.lineAt(to).to;
  const folded = foldedRanges(state);
  for (let changed = true; changed;) {
    changed = false;
    folded.between(a, b, (f, t) => {
      const na = Math.min(a, state.doc.lineAt(f).from);
      const nb = Math.max(b, state.doc.lineAt(t).to);
      if (na !== a || nb !== b) {
        a = na;
        b = nb;
        changed = true;
      }
    });
  }
  return { from: a, to: b };
}

/** Visual line spans of the selection ranges, merged; `null` when no fold is involved. */
function foldedLineSpans(state: EditorState): Array<{ from: number; to: number }> | null {
  const { spans, folds } = visualLineSpans(state);
  return folds ? spans : null;
}

function visualLineSpans(state: EditorState) {
  const spans: Array<{ from: number; to: number }> = [];
  let folds = false;
  for (const r of state.selection.ranges) {
    const end = r.to > r.from && state.doc.lineAt(r.to).from === r.to ? r.to - 1 : r.to;
    const span = visualLineSpan(state, r.from, end);
    if (span.from !== state.doc.lineAt(r.from).from || span.to !== state.doc.lineAt(end).to) folds = true;
    const last = spans[spans.length - 1];
    if (last && span.from <= last.to + 1) last.to = Math.max(last.to, span.to);
    else spans.push(span);
  }
  return { spans, folds };
}

/** ⌘D: duplicate the line (caret moves to the copy) or the selection (copy selected). */
export const duplicateLineOrSelection: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  if (state.selection.ranges.every((r) => r.empty)) {
    const spans = foldedLineSpans(state);
    // On a folded region's line the whole folded block is duplicated.
    return spans ? duplicateSpans(view, spans) : copyLineDown(view);
  }
  const tr = state.changeByRange((r) => {
    if (r.empty) {
      const line = state.doc.lineAt(r.head);
      return {
        changes: { from: line.to, insert: state.lineBreak + line.text },
        range: EditorSelection.cursor(r.head + line.length + 1),
      };
    }
    const text = state.sliceDoc(r.from, r.to);
    return {
      changes: { from: r.to, insert: text },
      range: EditorSelection.range(r.to, r.to + text.length),
    };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: "input.duplicate" }));
  return true;
};

/** IDEA's Duplicate Entire Lines: every line a caret or selection touches is copied below, and the copy keeps the selection. */
export const duplicateEntireLines: Command = (view) => {
  if (view.state.readOnly) return false;
  const spans = foldedLineSpans(view.state);
  return spans ? duplicateSpans(view, spans) : copyLineDown(view);
};

/** Copies each span below itself and moves every selection range onto its copy. */
function duplicateSpans(view: EditorView, spans: Array<{ from: number; to: number }>): boolean {
  const { state } = view;
  const changes = state.changes(
    spans.map((s) => ({ from: s.to, insert: state.lineBreak + state.sliceDoc(s.from, s.to) })),
  );
  const ranges = state.selection.ranges.map((r) => {
    const s = spans.find((sp) => sp.from <= r.from && r.from <= sp.to)!;
    const onCopy = (pos: number) => changes.mapPos(s.to, -1) + pos - s.from + 1;
    return EditorSelection.range(onCopy(r.anchor), onCopy(r.head));
  });
  view.dispatch({
    changes,
    selection: EditorSelection.create(ranges, state.selection.mainIndex),
    scrollIntoView: true,
    userEvent: "input.duplicate",
  });
  return true;
}

/** ⌘⌫: Delete Line — on a folded region's line, every line of the folded block. */
export const deleteLine: Command = (view) => {
  if (!deleteLines(view)) return false;
  // Recorded as the selection after the edit, Redo puts the caret back here rather than
  // where the pre-deletion caret maps to (the end of the line above).
  view.dispatch({ selection: view.state.selection });
  return true;
};

function deleteLines(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const { spans, folds } = visualLineSpans(state);
  // CodeMirror moves the caret one line down from where it is: the line after the block only when the
  // block is the caret's line.
  const onItsLine = (r: SelectionRange) =>
    spans.some((s) => s.from <= r.head && r.head <= s.to && state.doc.lineAt(s.from).to === s.to);
  if (!folds && state.selection.ranges.every(onItsLine)) return deleteDocLine(view);
  const len = state.doc.length;
  const changes = state.changes(
    spans.map((s) => (s.to < len ? { from: s.from, to: s.to + 1 } : { from: Math.max(0, s.from - 1), to: s.to })),
  );
  const doc = changes.apply(state.doc);
  const ranges = state.selection.ranges.map((r) => {
    const head = state.doc.lineAt(r.head);
    const col = countColumn(head.text, state.tabSize, r.head - head.from);
    const line = doc.lineAt(changes.mapPos(r.head, -1));
    return EditorSelection.cursor(line.from + findColumn(line.text, col, state.tabSize));
  });
  view.dispatch({
    changes,
    selection: EditorSelection.create(ranges, state.selection.mainIndex),
    scrollIntoView: true,
    userEvent: "delete.line",
  });
  return true;
}

// --- occurrences --------------------------------------------------------------

interface OccurrenceSearch {
  /** The sequence started from a bare caret: occurrences match whole words only. */
  wholeWords: boolean;
  /** The last search found nothing: the next one starts from the top. */
  notFound: boolean;
}

const setOccurrenceSearch = StateEffect.define<OccurrenceSearch>();

/** State of a run of Add Selection for Next Occurrence; any other selection change or edit ends it. */
export const occurrenceSearch = StateField.define<OccurrenceSearch | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setOccurrenceSearch)) return e.value;
    return tr.docChanged || tr.selection ? null : value;
  },
});

const IDENT = /^[\p{L}\p{N}_$]$/u;

/** Both UTF-16 offsets of a supplementary character have the same word membership. */
function identAt(state: EditorState, pos: number): boolean {
  if (pos < 0 || pos >= state.doc.length) return false;
  const ch = state.sliceDoc(pos, pos + 1);
  if (!/[\ud800-\udfff]/.test(ch)) return IDENT.test(ch);
  const from = ch.charCodeAt(0) < 0xdc00 ? pos : pos - 1;
  return from >= 0 && from + 2 <= state.doc.length && IDENT.test(state.sliceDoc(from, from + 2));
}

/** The identifier at or right before `pos`. */
export function identifierAt(state: EditorState, pos: number): { from: number; to: number } | null {
  let from = pos;
  let to = pos;
  while (from > 0 && identAt(state, from - 1)) from--;
  while (to < state.doc.length && identAt(state, to)) to++;
  return from < to ? { from, to } : null;
}

function isWholeWord(state: EditorState, from: number, to: number): boolean {
  if (identAt(state, from - 1) && identAt(state, from)) return false;
  return !(identAt(state, to) && identAt(state, to - 1));
}

/** Case-sensitive matches of `text` from `from` on (whole words only when asked). */
function* matches(state: EditorState, text: string, from: number, wholeWords: boolean) {
  const cursor = new SearchCursor(state.doc, text, from);
  for (cursor.next(); !cursor.done; cursor.next()) {
    const { from: a, to: b } = cursor.value;
    if (!wholeWords || isWholeWord(state, a, b)) yield { from: a, to: b };
  }
}

/** A selection of `m` with the head on the same side as in `like`. */
const rangeLike = (like: SelectionRange, m: { from: number; to: number }) =>
  like.head === like.from && like.from !== like.to
    ? EditorSelection.range(m.to, m.from)
    : EditorSelection.range(m.from, m.to);

/**
 * ⌃G: Add Selection for Next Occurrence. From a bare caret it selects the
 * word (and the run then matches whole words); with a selection it adds the
 * next match after the last added one. Nothing found reports `notFound` (the
 * caller hints); the next invocation then searches from the top.
 */
export function nextOccurrence(view: EditorView): "selected" | "added" | "notFound" | "none" {
  const { state } = view;
  const main = state.selection.main;
  if (main.empty) {
    const word = identifierAt(state, main.head);
    if (!word) return "none";
    view.dispatch({
      selection: state.selection.replaceRange(EditorSelection.range(word.from, word.to)),
      effects: setOccurrenceSearch.of({ wholeWords: true, notFound: false }),
      scrollIntoView: true,
      userEvent: "select",
    });
    return "selected";
  }
  const run = state.field(occurrenceSearch, false) ?? null;
  const wholeWords = !!run?.wholeWords;
  const text = state.sliceDoc(main.from, main.to);
  const hit = matches(state, text, run?.notFound ? 0 : main.to, wholeWords).next().value;
  if (!hit) {
    view.dispatch({ effects: setOccurrenceSearch.of({ wholeWords, notFound: true }) });
    return "notFound";
  }
  if (state.selection.ranges.some((r) => r.from < hit.to && hit.from < r.to)) {
    view.dispatch({ effects: setOccurrenceSearch.of({ wholeWords, notFound: !!run?.notFound }) });
    return "none";
  }
  view.dispatch({
    selection: state.selection.addRange(rangeLike(main, hit)),
    effects: [setOccurrenceSearch.of({ wholeWords, notFound: false }), EditorView.scrollIntoView(hit.from)],
    userEvent: "select",
  });
  return "added";
}

/** ⌃⌘G: select every occurrence of the selection, or of the word at the caret (whole words). */
export const selectAllOccurrences: Command = (view) => {
  const { state } = view;
  let main = state.selection.main;
  let wholeWords = false;
  if (main.empty) {
    const word = identifierAt(state, main.head);
    if (!word) return false;
    main = EditorSelection.range(word.from, word.to);
    wholeWords = true;
  }
  const text = state.sliceDoc(main.from, main.to);
  const ranges: SelectionRange[] = [];
  let mainIndex = 0;
  for (const m of matches(state, text, 0, wholeWords)) {
    if (m.from === main.from) mainIndex = ranges.length;
    ranges.push(rangeLike(main, m));
  }
  if (!ranges.length) return false;
  view.dispatch({ selection: EditorSelection.create(ranges, mainIndex), userEvent: "select" });
  return true;
};

// --- move statement -----------------------------------------------------------

interface LineSpan {
  from: number; // line start
  to: number; // line end (excl. break)
}

/** Nodes whose children are statements / members (plus the top node). */
const CONTAINER =
  /^(Program|Script|Module|SourceFile|Chunk|Document|StyleSheet|JsonText|Object|Array|BlockMapping|BlockSequence|Suite|CompoundStatement|DeclarationList|FieldDeclarationList|StatementList)$|Block$|Body$/;
/** Function / class-like nodes: Move Statement never carries code into or out of them. */
const GUARD = /Function|Method|Class|Interface|Constructor|Enum|Struct|Trait|Impl|Lambda|Arrow|Closure|Func/;
const NOT_GUARD = /Body|Block|Call|Name|Type|Keyword|Modifier|List|Param|Signature|Invocation|Reference|Access/;

const isContainer = (n: Node | null) => !n || !n.parent || CONTAINER.test(n.type.name);
const isGuard = (n: Node) =>
  (GUARD.test(n.type.name) && !NOT_GUARD.test(n.type.name)) || isMemberBody(n) || isMethodBody(n);

/** The members of a class or another type, also of an anonymous one, or the arms of a `match`: no place for a statement from around it. */
const isMemberBody = (n: Node) =>
  /^(ClassBody|RecordBody|StructBody|InterfaceBody|EnumBody|AnnotationTypeBody|ModuleBody|MatchBlock)$/.test(
    n.type.name,
  ) ||
  (n.type.name === "DeclarationList" && !/Namespace|Linkage|Mod/.test(n.parent?.type.name ?? ""));

/** The block of an object literal's method, an initializer or a `match` arm, which have no function node of their own. */
const isMethodBody = (n: Node) =>
  n.type.name === "StaticBlock" ||
  (n.type.name === "Block" &&
    !!n.parent &&
    (/^(Property|MatchArm|StaticInitializer)$/.test(n.parent.type.name) || isMemberBody(n.parent)));

function firstToken(state: EditorState, lineNo: number): number | null {
  const line = state.doc.line(lineNo);
  const indent = /^\s*/.exec(line.text)![0].length;
  return indent === line.length ? null : line.from + indent;
}

/** The statement (or member, comment, block-closing brace) that starts at the first token of a line. */
function statementStartingAt(state: EditorState, lineNo: number): Node | null {
  const pos = firstToken(state, lineNo);
  if (pos === null) return null;
  for (let n: Node | null = syntaxTree(state).resolveInner(pos, 1); n && n.parent; n = n.parent) {
    if (n.from !== pos) return null;
    if (isContainer(n.parent) && n.type.name !== "{") return n;
  }
  return null;
}

/** The outermost string, comment or bracketed part around `pos` within its statement; null between statements. */
function partAround(state: EditorState, pos: number): Node | null {
  let part: Node | null = null;
  for (let n: Node | null = syntaxTree(state).resolveInner(pos, 0); n && n.parent; n = n.parent) {
    if (CONTAINER.test(n.type.name)) break;
    const inside = /Comment|String|Heredoc|Nowdoc|TextBlock/.test(n.type.name);
    let depth = 0;
    for (let c = inside ? null : n.firstChild; c && c.to <= pos; c = c.nextSibling)
      if (/^[([{]$/.test(c.type.name)) depth++;
      else if (/^[)\]}]$/.test(c.type.name)) depth--;
    if (inside || depth > 0) part = n;
  }
  return part;
}

/**
 * The nearest line from `lineNo` on, going by `step`, that a moved statement stops at: a blank line
 * between statements, a statement start or the closing brace of a block. Past either end of the
 * document when there is none.
 */
function stopLine(state: EditorState, lineNo: number, step: 1 | -1): number {
  const { doc } = state;
  while (lineNo >= 1 && lineNo <= doc.lines) {
    if (firstToken(state, lineNo) === null) {
      const part = partAround(state, doc.line(lineNo).from);
      if (!part) break;
      // Its last line starts inside it, its first one may start the statement.
      lineNo = step > 0 ? doc.lineAt(part.to).number + 1 : doc.lineAt(part.from).number;
    } else if (statementStartingAt(state, lineNo)) break;
    else lineNo += step;
  }
  return lineNo;
}

/** The statement containing the first token of the caret line. */
function statementAround(state: EditorState, pos: number): Node | null {
  const start = firstToken(state, state.doc.lineAt(pos).number);
  if (start === null) return null;
  for (let n: Node | null = syntaxTree(state).resolveInner(start, 1); n && n.parent; n = n.parent)
    // A `{` on a line of its own belongs to the statement it opens the block of.
    if (isContainer(n.parent) && n.type.name !== "{") return n;
  return null;
}

/** The statement ending on a line (at its last token); where a function / class body ends, the whole declaration. */
function statementEndingOn(state: EditorState, lineNo: number): Node | null {
  const line = state.doc.line(lineNo);
  const end = line.from + line.text.trimEnd().length;
  if (end === line.from) return null;
  for (let n: Node | null = syntaxTree(state).resolveInner(end, -1); n && n.parent; n = n.parent) {
    if (!isContainer(n.parent)) continue;
    const owner = n.parent.parent;
    if (n.to === n.parent.to && (isGuard(n.parent) || (owner && isGuard(owner)))) continue;
    return state.doc.lineAt(n.to).number === lineNo ? n : null;
  }
  return null;
}

/** A function / class (or a statement holding one, e.g. a call with a callback) moves as one unit. */
function holdsGuard(n: Node): boolean {
  if (isGuard(n)) return true;
  for (let c = n.firstChild; c; c = c.nextSibling)
    if ((isGuard(c) || !CONTAINER.test(c.type.name)) && holdsGuard(c)) return true;
  return false;
}

/** Moving `cur` across lines `[s, e]` would carry it into or out of a function / class. */
function crossesGuard(state: EditorState, cur: Node, s: number, e: number): boolean {
  const from = state.doc.line(s).from;
  const to = state.doc.line(e).to;
  let crosses = false;
  syntaxTree(state).iterate({
    from,
    to,
    enter: (n) => {
      if (crosses) return false;
      if (!isGuard(n.node)) return;
      if (n.from <= cur.from && n.to >= cur.to) {
        const gs = state.doc.lineAt(n.from).number;
        const ge = state.doc.lineAt(n.to).number;
        if ((gs >= s && gs <= e) || (ge >= s && ge <= e)) crosses = true;
      } else if (n.from < from || n.to > to) crosses = true;
    },
  });
  return crosses;
}

/** Comment lines directly above line `a` (a declaration's doc comment moves with it). */
function leadingCommentStart(state: EditorState, a: number): number {
  while (a > 1) {
    let n = statementStartingAt(state, a - 1);
    if (!n || !/Comment/.test(n.type.name)) {
      // A doc comment spanning several lines, found from its last line, also behind `*/ // note`.
      n = statementEndingOn(state, a - 1);
      while (
        n?.prevSibling &&
        /Comment/.test(n.type.name) &&
        /Comment/.test(n.prevSibling.type.name) &&
        state.doc.lineAt(n.prevSibling.to).number === a - 1
      )
        n = n.prevSibling;
      if (
        !n ||
        !/Comment/.test(n.type.name) ||
        !isDocComment(state, n) ||
        firstToken(state, state.doc.lineAt(n.from).number) !== n.from
      )
        break;
    }
    a = state.doc.lineAt(n.from).number;
  }
  return a;
}

// A `/**` doc comment, except Rust's `/***`, which is a plain comment there.
function isDocComment(state: EditorState, n: Node): boolean {
  const head = state.sliceDoc(n.from, n.from + 4);
  return /^\/\*\*(?!\/)/.test(head) && !(head === "/***" && state.facet(languageFacet)?.name === "rust");
}

export type StatementMove = { spec: TransactionSpec } | "noop" | "line";

/** A `case` / `default` label whose branch body follows as its siblings (Go, JavaScript, Java). */
const CASE_LABEL = /^(Case|CaseLabel|DefaultLabel|SwitchLabel)$/;

/**
 * Move Statement on a `case` label of a switch whose branches are flat
 * (label, then the body as siblings): the branch, from its first stacked
 * label to its last non-blank line, swaps with the neighbouring branch, as
 * IDEA's case block mover does. `noop` at the first / last branch.
 */
function planCaseMove(state: EditorState, label: Node, up: boolean): StatementMove {
  const doc = state.doc;
  const block = label.parent!;
  const close = doc.lineAt(block.to).number;
  const isLabel = (l: number) => {
    const n = statementStartingAt(state, l);
    return !!n && CASE_LABEL.test(n.type.name) && n.parent?.from === block.from && n.parent.to === block.to;
  };
  const start = (l: number) => {
    while (l > 1 && isLabel(l - 1)) l--;
    return l;
  };
  // The line where the branch starting at `l` ends: its last non-blank line before the next branch or the closing brace.
  const end = (l: number) => {
    let k = l + 1;
    while (k < close && isLabel(k)) k++;
    while (k < close && !isLabel(k)) k++;
    k--;
    while (k > l && firstToken(state, k) === null) k--;
    return k;
  };
  const a = start(doc.lineAt(label.from).number);
  const b = end(a);
  let s: number;
  let e: number;
  if (up) {
    let p = a - 1;
    while (p > 0 && doc.line(p).from > block.from && !isLabel(p)) p--;
    if (p < 1 || doc.line(p).from <= block.from || !isLabel(p)) return "noop";
    s = start(p);
    e = end(s);
  } else {
    let n = b + 1;
    while (n < close && !isLabel(n)) n++;
    if (n >= close) return "noop";
    s = n;
    e = end(n);
  }
  const [first, second] = up
    ? [
        { s, e },
        { s: a, e: b },
      ]
    : [
        { s: a, e: b },
        { s, e },
      ];
  const from = doc.line(first.s).from;
  const to = doc.line(second.e).to;
  const textFirst = state.sliceDoc(from, doc.line(first.e).to);
  const textSecond = state.sliceDoc(doc.line(second.s).from, to);
  const between = state.sliceDoc(doc.line(first.e).to, doc.line(second.s).from);
  const head = state.selection.main.head;
  const movedFrom = up ? from : from + textSecond.length + between.length;
  return {
    spec: {
      changes: { from, to, insert: textSecond + between + textFirst },
      selection: EditorSelection.cursor(movedFrom + (head - doc.line(a).from)),
      scrollIntoView: true,
      userEvent: "move.line",
    },
  };
}

/**
 * Move Statement as in IDEA: the statement around the caret (whole lines)
 * moves past the next statement; into a block when the neighbour is a block
 * header or closing brace, but never into or out of a function or class (then
 * nothing happens). A neighbouring function / class (or a statement holding
 * one) is passed as a unit. The moved lines take the indentation of their new
 * place. `line` when there is no statement at the caret (move the line).
 */
export function planStatementMove(state: EditorState, up: boolean): StatementMove {
  const head = state.selection.main.head;
  const cur = statementAround(state, head);
  if (!cur) return "line";
  if (CASE_LABEL.test(cur.type.name) && cur.parent) return planCaseMove(state, cur, up);
  if (isYamlEntry(cur)) return planYamlMove(state, cur, up);
  const doc = state.doc;
  if (/^[{}]$/.test(cur.type.name)) {
    for (let g: Node | null = cur.parent; g; g = g.parent)
      if (isGuard(g)) {
        const curLine = doc.lineAt(cur.from).number;
        if (doc.lineAt(g.from).number === curLine || doc.lineAt(g.to).number === curLine) return "noop";
        break;
      }
  }
  let a = doc.lineAt(cur.from).number;
  const b = doc.lineAt(cur.to).number;
  if (holdsGuard(cur)) a = leadingCommentStart(state, a);
  let s: number;
  let e: number;
  if (up) {
    e = a - 1;
    if (e < 1) return "noop";
    const prev = statementEndingOn(state, e);
    if (prev && prev.from < cur.from && holdsGuard(prev)) s = leadingCommentStart(state, doc.lineAt(prev.from).number);
    else {
      s = stopLine(state, e, -1);
      if (s < 1) return "noop";
    }
  } else {
    s = b + 1;
    if (s > doc.lines) return "noop";
    let next = statementStartingAt(state, s);
    // A doc comment goes with the declaration below it; other comments are a step of their own, as in IDEA.
    if (next && /Comment/.test(next.type.name) && isDocComment(state, next)) {
      let decl = next.nextSibling;
      while (decl && /Comment/.test(decl.type.name)) decl = decl.nextSibling;
      // Only when moving back up would take the comment along too (no blank line in between).
      if (decl && holdsGuard(decl) && leadingCommentStart(state, doc.lineAt(decl.from).number) <= s) next = decl;
    }
    if (next && next.to > cur.to && holdsGuard(next)) e = doc.lineAt(next.to).number;
    else e = stopLine(state, s + 1, 1) - 1;
  }
  if (crossesGuard(state, cur, s, e)) return "noop";
  const moved: LineSpan = { from: doc.line(a).from, to: doc.line(b).to };
  const other: LineSpan = { from: doc.line(s).from, to: doc.line(e).to };
  const [first, second] = up ? [other, moved] : [moved, other];
  // A top-level JSON value (one per line in JSON Lines) moves whole or keeps everything inside it.
  let inJsonValue = false;
  const within = (v: Node, span: LineSpan) => v.from >= span.from && v.to <= span.to;
  for (const v of jsonValues(state) ?? []) {
    if (v.from < first.from && v.to > second.to) inJsonValue = true;
    else if (v.from < second.to && v.to > first.from && !within(v, moved) && !within(v, other)) return "noop";
  }
  const insert = state.sliceDoc(second.from, second.to) + state.lineBreak + state.sliceDoc(first.from, first.to);
  let changes = state.changes({ from: first.from, to: second.to, insert });
  let movedFrom = up ? first.from : first.from + (second.to - second.from) + state.lineBreak.length;
  let movedTo = movedFrom + (moved.to - moved.from);
  let caret = movedFrom + (head - moved.from);
  if (inJsonValue) {
    // Commas first: re-indenting asks the parser which object the moved member is in now. The lines
    // whose next member changed are the one above the blocks and the last of each.
    const above = doc.lineAt(first.from).number - 1;
    const lines = (span: LineSpan) => doc.lineAt(span.to).number - doc.lineAt(span.from).number + 1;
    const commas = jsonCommas(state.update({ changes }).state, [
      above,
      above + lines(second),
      above + lines(second) + lines(first),
    ]);
    changes = changes.compose(commas);
    [movedFrom, movedTo, caret] = [commas.mapPos(movedFrom, 1), commas.mapPos(movedTo, -1), commas.mapPos(caret, 1)];
  }
  const after = state.update({ changes }).state;
  const reindent = shiftToIndentation(after, movedFrom, movedTo);
  return {
    spec: {
      changes: reindent ? changes.compose(reindent) : changes,
      selection: EditorSelection.cursor(reindent ? reindent.mapPos(caret, 1) : caret),
      scrollIntoView: true,
      userEvent: "move.line",
    },
  };
}

/** The top-level values of a JSON document; `null` in other languages. */
function jsonValues(state: EditorState): Node[] | null {
  const top = syntaxTree(state).topNode;
  if (top.name !== "JsonText") return null;
  const values: Node[] = [];
  for (let c = top.firstChild; c; c = c.nextSibling) if (!c.type.isError) values.push(c);
  return values;
}

/**
 * Commas after every JSON member and element but the last, on `lines` (1-based) of `state`:
 * a moved line takes its place's comma rather than its own, as IDEA's JSON line mover does.
 */
function jsonCommas(state: EditorState, lines: number[]): ChangeSet {
  const token = lineCommentToken(state, 0);
  const code = (n: number) => {
    const text = state.doc.line(n).text;
    return text.slice(0, codeEnd(text, token)).trimEnd();
  };
  const changes: ChangeSpec[] = [];
  for (const n of new Set(lines)) {
    if (n < 1 || n > state.doc.lines) continue;
    const text = code(n);
    let next = "";
    for (let m = n + 1; m <= state.doc.lines && !next; m++) next = code(m).trimStart();
    if (!text || next.startsWith(",")) continue;
    const end = state.doc.line(n).from + text.length;
    const last = !next || /^[}\]]/.test(next);
    if (last && text.endsWith(",")) changes.push({ from: end - 1, to: end });
    else if (!last && !/[,{[:]$/.test(text)) changes.push({ from: end, insert: "," });
  }
  return state.changes(changes);
}

/**
 * Shifts the lines of `[from, to]` so the first one gets the indentation the language computes for it.
 * Lines that start inside a multi-line string are part of its value and stay as they are.
 */
function shiftToIndentation(state: EditorState, from: number, to: number) {
  if (!syntaxTree(state).length) return null;
  const first = state.doc.lineAt(from);
  const proper = getIndentation(state, first.from);
  if (proper === null) return null;
  const delta = proper - countColumn(/^\s*/.exec(first.text)![0], state.tabSize);
  if (!delta) return null;
  const inString = stringContinuationLines(state, from, to);
  const changes: ChangeSpec[] = [];
  for (let pos = from; pos <= to;) {
    const line = state.doc.lineAt(pos);
    pos = line.to + 1;
    if (inString.has(line.number)) continue;
    const ws = /^\s*/.exec(line.text)![0];
    if (ws.length === line.length) continue;
    const col = Math.max(0, countColumn(ws, state.tabSize) + delta);
    changes.push({ from: line.from, to: line.from + ws.length, insert: indentString(state, col) });
  }
  return state.changes(changes);
}

function moveStatement(up: boolean): Command {
  return (view) => {
    if (view.state.readOnly) return false;
    if (view.state.selection.ranges.length === 1 && view.state.selection.main.empty) {
      // The statement and its neighbours need a parsed tree around the caret.
      forceParsing(view, Math.min(view.state.doc.length, view.state.selection.main.head + 20_000), 100);
      const plan = planStatementMove(view.state, up);
      if (plan === "noop") return true;
      if (plan !== "line") {
        view.dispatch(plan.spec);
        recordSelectionAfter(view);
        return true;
      }
    }
    return up ? moveLineUp(view) : moveLineDown(view);
  };
}

/**
 * Records the caret an edit command set as the selection after its edit, which Redo restores;
 * without it Redo maps the caret from before the edit through it (elsewhere after a move).
 */
export function recordSelectionAfter(view: EditorView): void {
  view.dispatch({ selection: view.state.selection });
}

export const moveStatementUp = moveStatement(true);
export const moveStatementDown = moveStatement(false);

// --- complete statement -------------------------------------------------------

export const SEMICOLON_LANGS = new Set([
  "java",
  "c",
  "cpp",
  "csharp",
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
  "rust",
  "php",
  "dart",
  "objective-c",
  "objective-cpp",
  "groovy",
  "zig",
]);
/** Blocks close with a keyword (`end`) or by indentation: never complete them with braces. */
export const KEYWORD_BLOCK_LANGS = new Set([
  "python",
  "gdscript",
  "ruby",
  "lua",
  "elixir",
  "haskell",
  "shellscript",
  "fish",
  "julia",
  "erlang",
  "fsharp",
  "fsharp.signature",
  "ocaml",
  "ocaml.interface",
  "yaml",
  "markdown",
  "mdx",
  "plaintext",
  "makefile",
  "cmake",
  "toml",
  "ini",
  "properties",
  "sql",
  "r",
  "perl",
  "powershell",
  "bat",
]);
/** A line opening an indented body in `end` / layout languages (Ruby, Lua, Elixir, Haskell…). */
const KEYWORD_HEAD =
  /\b(do(\s*\|[^|]*\|)?|then|where|of)$|^\s*(def|defp|defmodule|class|module|function|local function|if|unless|elsif|elseif|else|while|until|for|case|begin)\b/;
const BLOCK_HEAD =
  /^\s*(if|else|elseif|for|foreach|while|do|switch|try|catch|finally|fn|fun|func|function|class|struct|enum|impl|trait|interface|object|match|when|loop|unsafe|mod|namespace)\b/;
/** Languages whose `struct` / `class` / `union` / `enum` definitions end with `};`. */
const C_TYPE_LANGS = new Set(["c", "cpp", "objective-c", "objective-cpp"]);
/** `struct S`, `class A : public B`, `enum class E : int`, `template <typename T> class A`. */
const C_TYPE_HEAD =
  /^\s*(template\s*<[^>]*>\s*)?(typedef\s+)?(struct|class|union|enum(\s+(class|struct))?)(\s+[\w:]+)?(\s+final)?(\s*:\s*[^{};()]+)?\s*$/;
/** A function header that names the function but has no parameter list yet. */
const FUNCTION_NAME_ONLY = new RegExp(
  String.raw`^\s*((pub(\([^)]*\))?|async|const|unsafe|extern|export|default|static|private|public|protected|internal|open|override|suspend|inline|operator|infix|tailrec)\s+)*(func|fn|fun|function)\s+[\w$]+(<[^>]*>)?$`,
);

/** Languages whose `if` / `for` / `while`… take their condition in parentheses. */
const PAREN_CONDITION_LANGS = new Set([
  "java",
  "c",
  "cpp",
  "csharp",
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
  "php",
  "dart",
  "kotlin",
  "groovy",
  "objective-c",
  "objective-cpp",
]);
/** A condition keyword with nothing after it yet (`for`, `} else if`). */
export const BARE_CONDITION = /^\s*(\}\s*)?(else\s+)?(if|elseif|for|foreach|while|switch|catch|synchronized)$/;
const MODIFIERS =
  "public|protected|private|internal|static|final|abstract|sealed|non-sealed|open|data|export|default|async|override|partial|readonly|unsafe|const|extern|inline|virtual|synchronized|native|strictfp|transient";
const ANNOTATIONS = String.raw`(@[\w.]+(\([^)]*\))?\s+)*`;
/** A type declaration behind modifiers or annotations (`public final class A`, `@Entity record R(...)`). */
const DECLARATION_HEAD = new RegExp(
  String.raw`^\s*${ANNOTATIONS}((${MODIFIERS})\s+)+(class|interface|enum|record|struct|trait|object|function|fun|fn|func|impl|@interface)\b`,
);
/** Words that start a statement, not a declaration's type. */
const STATEMENT_WORDS = /^\s*(return|throw|new|else|yield|assert|case|goto|await|delete|typeof)\b/;
/** A Java / C# method or constructor header: `[modifiers] [<T>] Type name(params) [throws X]`, or `modifiers Name(params)`. */
const METHOD_HEAD = new RegExp(
  String.raw`^\s*${ANNOTATIONS}(((${MODIFIERS})\s+)*(<[^>]*>\s+)?[\w$][\w$.<>\[\],?]*(\s*<[^>]*>)?(\[\])*\s+|((${MODIFIERS})\s+)+)[\w$]+\s*\([^;{}=]*\)(\s*throws\s+[\w$.,\s]+)?$`,
);
const METHOD_HEAD_LANGS = new Set(["java", "csharp", "groovy"]);

/** Whether `code` (a line without its comment) opens a block that ⌘⇧↵ completes with `{ }`. */
export function isBlockHead(code: string, language: string): boolean {
  if (KEYWORD_BLOCK_LANGS.has(language) || /[{;,]$/.test(code)) return false;
  if (BLOCK_HEAD.test(code) || DECLARATION_HEAD.test(code) || FUNCTION_NAME_ONLY.test(code)) return true;
  if (C_TYPE_LANGS.has(language) && C_TYPE_HEAD.test(code)) return true;
  return (
    METHOD_HEAD_LANGS.has(language) &&
    !STATEMENT_WORDS.test(code) &&
    !/\b(abstract|native)\b/.test(code) &&
    METHOD_HEAD.test(code)
  );
}

/** The quote of a string or char literal `code` leaves open, if any (Rust's `'a` is a lifetime). */
export function unclosedQuote(code: string, language: string): string | null {
  const quotes = language === "rust" ? '"' : "\"'`";
  let open: string | null = null;
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (open) {
      if (c === "\\") i++;
      else if (c === open) open = null;
    } else if (quotes.includes(c)) open = c;
  }
  return open;
}

/** A Python compound statement's header, which ends with `:`. */
const PYTHON_HEAD =
  /^\s*((async\s+)?(def|for|with)\b|(class|if|elif|while|except)\b|(else|try|finally)\s*$|(match|case)\s+(?![=:.([])\S)/;
/** Languages with `=>` arrow functions. */
const ARROW_LANGS = new Set(["javascript", "javascriptreact", "typescript", "typescriptreact", "dart", "csharp"]);
const CLOSER: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/** The closers for brackets `code` opens and leaves open, innermost first (string literals skipped). */
function missingClosers(code: string): string {
  const open: string[] = [];
  let quote: string | null = null;
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (CLOSER[c]) open.push(CLOSER[c]!);
    else if (c === open[open.length - 1]) open.pop();
    else if (")]}".includes(c)) return "";
  }
  return quote ? "" : open.reverse().join("");
}

/**
 * Closers for brackets left open before a block header's `{` (`if (foo(x) {`),
 * with the offset in `code` right before the `{`. `null` for non-header `{`
 * lines (`foo({`, `items.map((x) => {`) and balanced headers (`if (x) {`).
 */
export function closersBeforeBrace(code: string, language: string): { offset: number; closers: string } | null {
  if (!code.endsWith("{") || KEYWORD_BLOCK_LANGS.has(language)) return null;
  const before = code.slice(0, -1).trimEnd();
  if (!before || /(?:[([,=]|=>|->)$/.test(before)) return null;
  const head = before.replace(/^\s*\}\s*/, "");
  const closers = missingClosers(head);
  if (!closers || closers.includes("}")) return null;
  if (!isBlockHead(head + closers, language)) return null;
  return { offset: before.length, closers };
}

/** Offset in `text` where a trailing line comment starts (outside string literals), else `text.length`. */
export function codeEnd(text: string, lineComment: string | undefined): number {
  if (!lineComment) return text.length;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (text.startsWith(lineComment, i)) return text.slice(0, i).trimEnd().length;
  }
  return text.length;
}

export function lineCommentToken(state: EditorState, pos: number): string | undefined {
  const tokens = state.languageDataAt<{ line?: string }>("commentTokens", pos)[0];
  return tokens?.line;
}

interface CompleteContext {
  state: EditorState;
  language: string;
  line: Line;
  full: string;
  /** The line's code without its trailing line comment. */
  text: string;
  comment: boolean;
  unit: string;
  baseIndent: string;
  br: string;
}

function completionContext(state: EditorState, language: string): CompleteContext | null {
  const line = state.doc.lineAt(state.selection.main.head);
  const full = line.text.trimEnd();
  const trimmed = full.trim();
  if (!trimmed) return null;
  const comment = /^(\/\/|#|\*|\/\*|--)/.test(trimmed);
  const text = comment ? full : full.slice(0, codeEnd(full, lineCommentToken(state, line.from)));
  return {
    state,
    language,
    line,
    full,
    text,
    comment,
    unit: indentString(state, getIndentUnit(state)),
    baseIndent: /^\s*/.exec(line.text)![0],
    br: state.lineBreak,
  };
}

const JS_COLLECTION_LANGS = new Set(["javascript", "javascriptreact", "typescript", "typescriptreact"]);
const PYTHON_DEF = /^\s*(?:async\s+)?def\s+[\p{L}\p{N}_]+/u;

/** The index of the `)` matching the `(` at `open` in `text`, or -1 when it is missing. */
function matchParen(text: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** The nearest less-indented line above is a `class ...:` header (not a nested `def`, `if`…). */
function pythonClassMember(state: EditorState, lineNumber: number, indent: number, comment: string): boolean {
  for (let n = lineNumber - 1; n >= 1; n--) {
    const raw = state.doc.line(n).text;
    const own = raw.search(/\S/);
    if (own < 0) continue;
    const code = raw.slice(0, codeEnd(raw.trimEnd(), comment)).trim();
    if (!code) continue;
    if (own >= indent) continue;
    return /^class\s+[\p{L}\p{N}_]+/u.test(code) && code.endsWith(":");
  }
  return false;
}

/** A `@staticmethod` decorator directly above the `def` (other decorators may sit between). */
function pythonStaticMethodAbove(state: EditorState, lineNumber: number, indent: number, comment: string): boolean {
  for (let n = lineNumber - 1; n >= 1; n--) {
    const raw = state.doc.line(n).text;
    const own = raw.search(/\S/);
    if (own < 0) continue;
    const code = raw.slice(0, codeEnd(raw.trimEnd(), comment)).trim();
    if (!code) continue;
    if (own !== indent || !code.startsWith("@")) break;
    if (/^@staticmethod\b/.test(code)) return true;
  }
  return false;
}

/**
 * Complete a Python `def` header: give a bare name its `()` and an empty parameter
 * list `self` inside a class body (unless `@staticmethod`), close it and add `:`,
 * then move to the indented body line.
 */
function pythonDefCompletion(ctx: CompleteContext): TransactionSpec | null {
  const { state, line, full, text, unit, baseIndent, br } = ctx;
  const m = PYTHON_DEF.exec(text);
  if (!m) return null;
  const nameEnd = m[0].length;
  const rest = text.slice(nameEnd).trimStart();
  if (rest && !rest.startsWith("(")) return null;
  const comment = lineCommentToken(state, line.from) ?? "#";
  const indent = /^\s*/.exec(line.text)![0].length;
  const classMember =
    pythonClassMember(state, line.number, indent, comment) &&
    !pythonStaticMethodAbove(state, line.number, indent, comment);
  const colon = text.endsWith(":") ? "" : ":";
  // A complete header (`def f():`) only moves to its body; an unfinished one gets `self`.
  const wantSelf = classMember && !text.endsWith(":");
  const newline = br + baseIndent + unit;
  const changes: ChangeSpec[] = [];
  let delta = 0;
  if (!rest) {
    const insert = `${wantSelf ? "(self)" : "()"}${colon}`;
    changes.push({ from: line.from + nameEnd, insert });
    delta += insert.length;
  } else {
    const open = text.indexOf("(", nameEnd);
    const close = matchParen(text, open);
    if (close < 0) {
      const empty = text.slice(open + 1).trim() === "";
      const insert = `${empty && wantSelf ? "self" : ""})${colon}`;
      changes.push({ from: line.from + text.length, insert });
      delta += insert.length;
    } else {
      if (text.slice(open + 1, close).trim() === "" && wantSelf) {
        changes.push({ from: line.from + open + 1, to: line.from + close, insert: "self" });
        delta += "self".length - (close - open - 1);
      }
      if (colon) {
        changes.push({ from: line.from + text.length, insert: colon });
        delta += colon.length;
      }
    }
  }
  changes.push({ from: line.from + full.length, to: line.to, insert: newline });
  return {
    changes,
    selection: { anchor: line.from + full.length + delta + newline.length },
    scrollIntoView: true,
    userEvent: "input.complete",
  };
}

/** Whether a JS/TS `{` opens an object literal rather than a block, class or interface body. */
function isObjectLiteralBrace(before: string): boolean {
  const s = before.trimEnd();
  if (!s) return false;
  if (/\)$/.test(s)) return false;
  if (/\b(else|try|finally|do|function|class|interface|enum|switch|for|while|if|catch|with)$/.test(s)) return false;
  if (/^\s*(case\b|default\s*:)/.test(s)) return false;
  return /(?:=|\(|\[|,|:|\?|&&|\|\||\.\.\.|\breturn\b|\byield\b|\bawait\b|\bdefault\b)$/.test(s);
}

/** Whether a Python `(` opens a tuple/grouping expression rather than a call. */
function isTupleOpener(before: string): boolean {
  const s = before.trimEnd();
  if (!s) return true;
  if (/[\p{L}\p{N}_$)\]"'`]$/u.test(s)) return /\b(return|yield|await|not|and|or|in|is)$/.test(s);
  return true;
}

/** Brackets and quotes on one line are balanced. */
function bracketsBalanced(code: string): boolean {
  const open: string[] = [];
  let quote: string | null = null;
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "[" || c === "{") open.push(c);
    else if (c === ")" || c === "]" || c === "}") {
      const want = c === ")" ? "(" : c === "]" ? "[" : "{";
      if (open.pop() !== want) return false;
    }
  }
  return !quote && !open.length;
}

interface EnclosingCollection {
  ch: string;
  /** The opener line's text before the bracket. */
  before: string;
  line: number;
}

/** Brackets still open before `line` (innermost last), from a text scan ignoring strings and comments. */
function enclosingCollections(state: EditorState, line: Line, comment: string | undefined): EnclosingCollection[] {
  const stack: EnclosingCollection[] = [];
  let quote: string | null = null;
  for (let n = 1; n < line.number; n++) {
    const text = state.doc.line(n).text;
    if (quote !== "`") quote = null;
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = null;
        continue;
      }
      if (comment && text.startsWith(comment, i)) break;
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "(" || c === "[" || c === "{") stack.push({ ch: c, before: text.slice(0, i), line: n });
      else if (c === ")" || c === "]" || c === "}") {
        const want = c === ")" ? "(" : c === "]" ? "[" : "{";
        let at = stack.length - 1;
        while (at >= 0 && stack[at]!.ch !== want) at--;
        if (at >= 0) stack.length = at;
        else stack.length = 0;
      }
    }
  }
  return stack;
}

/** The next non-blank, non-comment line starts with `ch`. */
function nextLineStartsWith(state: EditorState, lineNo: number, ch: string, comment: string | undefined): boolean {
  for (let n = lineNo + 1; n <= state.doc.lines; n++) {
    const text = state.doc.line(n).text.trim();
    if (!text || (comment && text.startsWith(comment))) continue;
    return text.startsWith(ch);
  }
  return false;
}

/** A simple key on its own line in a `{...}` literal: string, number, identifier or dotted name. */
function isCollectionKey(code: string): boolean {
  if (/^[rbfuRBFU]{0,2}(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/.test(code)) return true;
  if (/^[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)*$/u.test(code)) return true;
  return /^-?\d+(?:\.\d+)?$/.test(code);
}

/**
 * Complete an element of a multiline Python/JS/TS collection: a dict/object key
 * gets `: ` (caret stays on the line for the value), any other element without a
 * trailing comma gets `,` and a new line at the element indent.
 */
function collectionCompletion(ctx: CompleteContext): TransactionSpec | null {
  const { state, language, line, full, text, baseIndent, br } = ctx;
  const trimmedCode = text.trim();
  if (!trimmedCode || /^[)\]}]/.test(trimmedCode)) return null;
  const comment =
    lineCommentToken(state, line.from) ??
    (language === "python" ? "#" : JS_COLLECTION_LANGS.has(language) ? "//" : undefined);
  const stack = enclosingCollections(state, line, comment);
  const open = stack[stack.length - 1];
  if (!open) return null;
  let kind: "brace" | "bracket" | "paren";
  if (open.ch === "{") {
    if (language !== "python" && !isObjectLiteralBrace(open.before)) return null;
    kind = "brace";
  } else if (open.ch === "[") {
    kind = "bracket";
  } else if (open.ch === "(" && language === "python" && isTupleOpener(open.before)) {
    kind = "paren";
  } else {
    return null;
  }
  // `{ name }` is a whole property in JavaScript, so a bare name there is an element, not a key.
  const shorthand = language !== "python" && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(trimmedCode);
  // The element above has no `:` in a Python set.
  const above = line.number - 1 > open.line ? state.doc.line(line.number - 1).text.trim() : "";
  const inSet = language === "python" && above.endsWith(",") && !above.includes(":") && !above.startsWith("**");
  if (kind === "brace" && !shorthand && !inSet && !trimmedCode.includes(":") && isCollectionKey(trimmedCode)) {
    const at = line.from + text.length;
    return {
      changes: { from: at, insert: ": " },
      selection: { anchor: at + 2 },
      scrollIntoView: true,
      userEvent: "input.complete",
    };
  }
  if (trimmedCode.endsWith(",")) return null;
  if (!bracketsBalanced(text)) return null;
  if (/[,[{(:;=+\-*/%&|^<>!?~\\]$/.test(trimmedCode)) return null;
  if (
    language === "python" &&
    /^(?:async\s+)?(?:for|if|elif|else|while|with|def|class|try|except|finally|import|from|return|raise|assert|pass|break|continue|global|nonlocal|del|match|case)\b/.test(
      trimmedCode,
    )
  )
    return null;
  // A parenthesized expression's last element is not given a trailing comma before its `)`.
  if (kind === "paren" && nextLineStartsWith(state, line.number, ")", comment)) return null;
  const newline = br + baseIndent;
  const changes: ChangeSpec[] = [
    { from: line.from + text.length, insert: "," },
    { from: line.from + full.length, to: line.to, insert: newline },
  ];
  return {
    changes,
    selection: { anchor: line.from + full.length + 1 + newline.length },
    scrollIntoView: true,
    userEvent: "input.complete",
  };
}

/** Languages whose syntax tree tells {@link continuesBelow} where a statement ends. */
const TREE_STATEMENT_LANGS = new Set([...JS_COLLECTION_LANGS, "python", "php"]);
/** Nodes that hold whole statements or members: a line ending inside one may still end a statement. */
const STATEMENT_LIST =
  /^(?:DeclareStatement|Block|Body|ClassBody|SwitchBody|EnumBody|ObjectType|DeclarationList|ColonBlock|MatchBody)$/;

/** Where the code after `pos` starts, past blank space and comments (an unfinished node may span those). */
function nextCode(state: EditorState, tree: Tree, pos: number): number {
  for (;;) {
    pos += /^\s*/.exec(state.sliceDoc(pos))![0].length;
    const node = tree.resolveInner(pos, 1);
    if (!node.name.endsWith("Comment") || node.to <= pos) return pos;
    pos = node.to;
  }
}

/**
 * The statement on the line already goes on below, so the line needs no closer or `;`:
 * `open` when a construct begun on this line does (`foo(` with its `)` further down),
 * `inside` when the line may be a whole element of brackets opened above it.
 */
function continuesBelow({ state, language, line, text, comment }: CompleteContext): "open" | "inside" | null {
  if (comment || !TREE_STATEMENT_LANGS.has(language)) return null;
  const end = line.from + text.length;
  // A partly parsed tree has nodes that end wherever parsing stopped.
  const tree = ensureSyntaxTree(state, state.doc.length, 200);
  if (!tree) return null;
  const next = nextCode(state, tree, line.to);
  let node: Node | null = tree.resolveInner(end, -1);
  while (node && (node.from >= end || node.to <= next)) {
    // The statement ends here even if an `else` or `while` goes on with the one around it.
    if (node.name.endsWith("Statement") && node.parent && !STATEMENT_LIST.test(node.parent.name)) return null;
    node = node.parent;
  }
  if (!node || node.type.isTop) return null;
  const list = STATEMENT_LIST.test(node.name);
  // A block opened on this line (`run(() => { a();`) has its brackets closed below as well.
  if (list && (node.from < line.from || !missingClosers(text))) return null;
  // An error further out may mean the parser took this line for something else (JSX text).
  let outer: Node = node;
  while (outer.parent && !outer.parent.type.isTop) outer = outer.parent;
  let broken = false;
  outer.cursor().iterate((n) => {
    if (n.type.isError) broken = true;
    return !broken;
  });
  if (broken) return null;
  // `foo()` above a line starting with `(` or `[` parses as one expression but is rarely meant as one.
  if (/[\p{L}\p{N}_$)\]"'`]$/u.test(text) && !missingClosers(text) && "([`".includes(state.sliceDoc(next, next + 1)))
    return null;
  const inBrackets = node.from < line.from && /^[([{]/.test(state.sliceDoc(node.from, node.from + 1));
  // `"a"` above `"b"`, or `a` above `*rest` or `-1`: more likely a new element than one expression.
  const newElement = node.name === "ContinuedString" || /^(?:\*\*?|[-+])[^\s*]/.test(state.sliceDoc(next, next + 3));
  return inBrackets || newElement ? "inside" : "open";
}

/** A backslash at the end of `code` joins the next line to it; an even number of them does not. */
function endsInBackslash(code: string): boolean {
  return /\\*$/.exec(code)![0].length % 2 === 1;
}

/** A statement that is no expression, so no arrow function's body. */
const STATEMENT_ONLY = /^\s*(?:break|continue|return|let|var|if|for|while|do|try|case)\b/;

/** The code below `line` is indented deeper and can be the body of an arrow function `line` ends with. */
function arrowBodyBelow(state: EditorState, line: Line): boolean {
  for (let n = line.number + 1; n <= state.doc.lines; n++) {
    const { text } = state.doc.line(n);
    const indent = text.search(/\S/);
    if (indent < 0 || /^\s*(?:\/[/*]|\*)/.test(text)) continue;
    return indent > line.text.search(/\S/) && !/^\s*[.?)\]},;:]/.test(text) && !STATEMENT_ONLY.test(text);
  }
  return false;
}

/** The Python line ends an expression begun above it, so its `for` or `if` is no block header. */
function endsPythonExpression(state: EditorState, line: Line, text: string): boolean {
  // `for a in b]`: a closer without its opener.
  if (!bracketsBalanced(text + missingClosers(text))) return true;
  if (line.number === 1) return false;
  const above = state.doc.line(line.number - 1).text;
  return endsInBackslash(above.slice(0, codeEnd(above, "#")));
}

/** Python/JS/TS completions that must run before the generic line rules (and before tree-sitter's token fixes). */
function specialCompletion(ctx: CompleteContext): TransactionSpec | null {
  if (ctx.comment) return null;
  if (ctx.language === "python") {
    const def = pythonDefCompletion(ctx);
    if (def) return def;
  }
  if (ctx.language === "python" || JS_COLLECTION_LANGS.has(ctx.language)) return collectionCompletion(ctx);
  return null;
}

/** The Python-specific part of Complete Current Statement, for callers that consult tree-sitter first. */
export function pythonCompleteStatementSpec(state: EditorState): TransactionSpec | null {
  const ctx = completionContext(state, "python");
  return ctx ? specialCompletion(ctx) : null;
}

/** Add `insert` after the line's code, then a new line indented for the next statement. */
function newLineCompletion(ctx: CompleteContext, insert: string): TransactionSpec {
  const { state, language, line, full, text, unit, baseIndent, br } = ctx;
  const opensBlock =
    text.endsWith("{") ||
    insert === ":" ||
    text.endsWith(":") ||
    (KEYWORD_BLOCK_LANGS.has(language) &&
      KEYWORD_HEAD.test(text) &&
      !(language === "python" && endsPythonExpression(state, line, text)) &&
      !/^\s*module\b.*\bwhere$/.test(text));
  const nextIndent = baseIndent + (opensBlock ? unit : "");
  // Indent the new line as the finished statement's next line: without the `;` the line is
  // still an unfinished statement and gets a continuation indent.
  let finished = state;
  let lineEnd = line.to;
  if (insert) {
    finished = state.update({ changes: { from: line.from + text.length, insert } }).state;
    lineEnd += insert.length;
    ensureSyntaxTree(finished, lineEnd, 50);
  }
  const indentHere = getIndentation(finished, lineEnd);
  const newline = br + (indentHere !== null && !opensBlock ? indentString(state, indentHere) : nextIndent);
  const changes: ChangeSpec[] = [];
  if (insert) changes.push({ from: line.from + text.length, insert });
  changes.push({ from: line.from + full.length, to: line.to, insert: newline });
  return {
    changes,
    selection: { anchor: line.from + full.length + insert.length + newline.length },
    scrollIntoView: true,
    userEvent: "input.complete",
  };
}

/**
 * The text-based Complete Current Statement (⌘⇧↵) on the caret line: a `;`
 * (before a trailing comment), a `{ }` block after a block header, `:` in
 * Python, then a new line. `null` on an empty line.
 */
export function completeStatementSpec(state: EditorState, language: string): TransactionSpec | null {
  const ctx = completionContext(state, language);
  if (!ctx) return null;
  const { line, full, text, comment, unit, baseIndent, br } = ctx;
  // `if a and \` goes on below, and so does `(x) =>` above its body.
  if (
    (language === "python" && endsInBackslash(text)) ||
    (ARROW_LANGS.has(language) && text.endsWith("=>") && arrowBodyBelow(state, line))
  )
    return newLineCompletion(ctx, "");
  const continues = continuesBelow(ctx);
  const special = continues === "open" ? null : specialCompletion(ctx);
  if (special) return special;
  // A header still gets its block, unless the `{` is on the next line.
  const head = BARE_CONDITION.test(text) || /=>$/.test(text) || isBlockHead(text, language);
  if (continues && (!head || missingClosers(text) || nextLineStartsWith(state, line.number, "{", undefined)))
    return newLineCompletion(ctx, "");
  const braces = !KEYWORD_BLOCK_LANGS.has(language);
  if (braces && !comment && PAREN_CONDITION_LANGS.has(language) && BARE_CONDITION.test(text)) {
    // `for` → `for (|) {` + `}`: the condition comes first.
    const from = line.from + text.length;
    const insert = ` () {${br}${baseIndent}}`;
    return {
      changes: { from, to: line.to, insert },
      selection: { anchor: from + 2 },
      scrollIntoView: true,
      userEvent: "input.complete",
    };
  }
  if (braces && !comment && ARROW_LANGS.has(language) && /=>$/.test(text)) {
    // `const f = (x) =>` → a block body; brackets still open and the `;` follow it (`});`).
    const open = missingClosers(text);
    const semi = SEMICOLON_LANGS.has(language) && (open || /^\s*(export\s+)?(const|let|var)\b/.test(text)) ? ";" : "";
    const from = line.from + text.length;
    const insert = ` {${br}${baseIndent}${unit}${br}${baseIndent}}${open}${semi}`;
    return {
      changes: {
        from,
        to: line.from + full.length,
        insert: insert.slice(0, 2) + full.slice(text.length) + insert.slice(2),
      },
      selection: { anchor: from + 2 + full.length - text.length + br.length + baseIndent.length + unit.length },
      scrollIntoView: true,
      userEvent: "input.complete",
    };
  }
  // Brackets the line opened and left open (`foo(a`, `= { name: "Ada"`, `if (foo(x) {`) close first.
  const beforeBrace = comment ? null : closersBeforeBrace(text, language);
  let closers = beforeBrace ? beforeBrace.closers : comment || /[{,]$/.test(text) ? "" : missingClosers(text);
  if (closers) {
    // `{ name: "Ada"` → `{ name: "Ada" }`: the brace spaced like its opener, then the `;`.
    if (closers.endsWith("}") && /\{\s/.test(text)) closers = closers.replace(/\}$/, " }");
    if (closers.endsWith("}") && SEMICOLON_LANGS.has(language)) closers += ";";
    const at = line.from + (beforeBrace ? beforeBrace.offset : text.length);
    const first = state.changes({ from: at, insert: closers });
    const next = state.update({ changes: first, selection: { anchor: first.mapPos(line.to, 1) } }).state;
    const rest = completeStatementSpec(next, language);
    const second = next.changes(rest?.changes ?? []);
    return {
      changes: first.compose(second),
      selection: rest?.selection ?? { anchor: first.mapPos(line.to, 1) },
      scrollIntoView: true,
      userEvent: "input.complete",
    };
  }
  if (braces && !comment && isBlockHead(text, language)) {
    // `func f` / `fn f` / `fun f` → `f()`: a function needs its parameter list.
    const params = FUNCTION_NAME_ONLY.test(text) ? "()" : "";
    // A C / C++ type definition ends with `};`.
    const close = C_TYPE_LANGS.has(language) && C_TYPE_HEAD.test(text) ? "};" : "}";
    const insert = `${params} {${br}${baseIndent}${unit}${br}${baseIndent}${close}`;
    const from = line.from + text.length;
    return {
      // A trailing comment moves to the end of the header line.
      changes: {
        from,
        to: line.from + full.length,
        insert: insert.slice(0, params.length + 2) + full.slice(text.length) + insert.slice(params.length + 2),
      },
      selection: {
        anchor: from + params.length + 2 + full.length - text.length + br.length + baseIndent.length + unit.length,
      },
      scrollIntoView: true,
      userEvent: "input.complete",
    };
  }
  let insert = "";
  if (SEMICOLON_LANGS.has(language) && !comment && text.trim() && !/[;{},:]$/.test(text))
    insert = (unclosedQuote(text, language) ?? "") + ";";
  if (
    ((language === "python" && PYTHON_HEAD.test(text) && !endsPythonExpression(state, line, text)) ||
      (language === "gdscript" && BLOCK_HEAD.test(text.replace(/^\s*(def|elif|static\s+func)\b/, "if")))) &&
    !text.endsWith(":")
  )
    insert = ":";
  return newLineCompletion(ctx, insert);
}

/** ⌘⇧↵: finish the current line (closing `;` or a `{ }` block) and move to the next line. */
export function completeStatement(language: string): Command {
  return (view) => {
    if (view.state.readOnly) return false;
    const spec = completeStatementSpec(view.state, language);
    if (!spec) return false;
    view.dispatch(spec);
    return true;
  };
}

// --- comments ------------------------------------------------------------------------

export { commentBlock, commentLine } from "./comments";

// --- smart keys ------------------------------------------------------------------

/** What Start New Line inserts instead of an empty line at a single caret, null for the usual line. */
export const newLineOverride = Facet.define<(state: EditorState) => TransactionSpec | null>();

function newLineCommand(before: boolean): Command {
  return (view) => {
    const { state } = view;
    if (state.readOnly) return false;
    if (before) {
      // A new line above each caret line, indented like that line (one level deeper above a closing bracket).
      const unit = indentString(state, getIndentUnit(state));
      const tr = state.changeByRange((r) => {
        const line = state.doc.lineAt(r.head);
        const own = /^[ \t]*/.exec(line.text)![0];
        // Without a parsed language there's nothing to compute from: keep the line's indent.
        const computed = syntaxTree(state).length ? getIndentation(state, line.from) : null;
        let indent = computed !== null ? indentString(state, computed) : own;
        if (/^\s*[)\]}]/.test(line.text) && indent.length <= own.length) indent = own + unit;
        return {
          changes: { from: line.from, insert: indent + state.lineBreak },
          range: EditorSelection.cursor(line.from + indent.length),
        };
      });
      view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: "input" }));
      return true;
    }
    if (state.selection.ranges.length === 1) {
      for (const override of state.facet(newLineOverride)) {
        const spec = override(state);
        if (!spec) continue;
        view.dispatch({ ...spec, scrollIntoView: true, userEvent: "input" });
        return true;
      }
    }
    // Put each caret at the end of its line, then break and indent there.
    const atEnd = state.update({
      selection: EditorSelection.create(
        state.selection.ranges.map((r) => EditorSelection.cursor(state.doc.lineAt(r.head).to)),
        state.selection.mainIndex,
      ),
    }).state;
    let result: Transaction | null = null;
    newlineAndIndent({ state: atEnd, dispatch: (tr) => (result = tr) });
    if (!result) return false;
    const tr: Transaction = result;
    view.dispatch({ changes: tr.changes, selection: tr.selection, scrollIntoView: true, userEvent: "input" });
    return true;
  };
}

/** ⇧↵: Start New Line (below the caret line, whatever the caret column). */
export const startNewLine = newLineCommand(false);
/** ⌘⌥↵: Start New Line Before Current. */
export const startNewLineBefore = newLineCommand(true);

interface CommentPair {
  open: string;
  close: string;
}

/** The block comment tokens the language offers at `pos`, the more specific first. */
function blockCommentTokens(state: EditorState, pos: number): CommentPair | undefined {
  return state
    .languageDataAt<{ block?: CommentPair }>("commentTokens", pos)
    .find((tokens) => tokens?.block?.open && tokens.block.close)?.block;
}

interface EndComment {
  from: number;
  /** Before trailing whitespace. */
  to: number;
  token: string;
}

/** The line comment `line` ends with, after code or as the whole line. */
function endLineComment(state: EditorState, tree: Tree, line: Line): EndComment | null {
  const to = line.to - /[ \t]*$/.exec(line.text)![0].length;
  if (to === line.from) return null;
  for (let n: Node | null = tree.resolveInner(to, -1); n; n = n.parent) {
    if (!/comment/i.test(n.type.name)) continue;
    const token = lineCommentToken(state, n.from);
    const text = state.sliceDoc(n.from, to);
    const block = blockCommentTokens(state, n.from);
    // A block comment opened by the line token (Lua's `--[[`) isn't one.
    if (n.from < line.from || !token || !text.startsWith(token) || (block && text.startsWith(block.open))) return null;
    return { from: n.from, to, token };
  }
  return null;
}

/** The line comment (`//`, `#`, `--`) the parser sees around `pos` on `line`, not a block comment. */
function lineCommentAt(state: EditorState, tree: Tree, line: Line, pos: number, side: -1 | 1): Node | null {
  for (let n: Node | null = tree.resolveInner(pos, side); n; n = n.parent) {
    if (!/comment/i.test(n.type.name)) continue;
    const text = state.sliceDoc(n.from, n.to);
    const block = blockCommentTokens(state, n.from);
    return n.from >= line.from && /^(?:\/\/|#|--)/.test(text) && !(block && text.startsWith(block.open)) ? n : null;
  }
  return null;
}

/**
 * Whether joining `next` to `cur` continues a line comment, so the next line's marker goes. With a parsed
 * tree, only a line comment ending `cur` followed by a comment line counts: not `#define`, a Markdown
 * `#123` or a `"#"` string.
 */
function continuesLineComment(
  state: EditorState,
  tree: Tree,
  cur: Line,
  next: Line,
  lead: number,
  carried: boolean,
  curTrim: string,
  marker: string,
): boolean {
  if (state.facet(languageFacet) && tree.length >= next.to) {
    const start = next.from + lead;
    return (
      !carried &&
      !!lineCommentAt(state, tree, cur, cur.from + curTrim.length, -1) &&
      lineCommentAt(state, tree, next, start, 1)?.from === start
    );
  }
  return new RegExp(`(^|\\s)${marker.replace(/[-/#]/g, "\\$&")}`).test(curTrim);
}

/** The end comments of lines `first`..`last` that would turn code joined after them into comment text. */
function commentsBeforeCode(state: EditorState, tree: Tree, first: number, last: number): Map<number, EndComment> {
  const found = new Map<number, EndComment>();
  let code = false;
  for (let n = last; n >= first; n--) {
    const line = state.doc.line(n);
    const comment = endLineComment(state, tree, line);
    if (comment && code) found.set(n, comment);
    const start = line.from + /^[ \t]*/.exec(line.text)![0].length;
    if (start < line.to && comment?.from !== start) code = true;
  }
  return found;
}

/** A line comment as a block comment, as IDEA converts it; tokens in its text would end it early or nest one. */
function asBlockComment(text: string, token: string, block: CommentPair): string {
  let body = text.slice(token.length);
  for (const t of [block.close, block.open]) if (t.length > 1) body = body.replaceAll(t, `${t[0]} ${t.slice(1)}`);
  if (body.startsWith(" ") && !body.endsWith(" ")) body += " ";
  return block.open + body + block.close;
}

/** Languages where a line starting with `.` goes on with a member access; elsewhere it may start a word. */
const LEADING_DOT_MEMBER = new Set([
  "arduino",
  "arkts",
  "astro",
  "c",
  "cpp",
  "csharp",
  "dart",
  "fsharp",
  "gdscript",
  "groovy",
  "java",
  "javascript",
  "javascriptreact",
  "kotlin",
  "objective-c",
  "objective-cpp",
  "python",
  "ruby",
  "rust",
  "scala",
  "swift",
  "typescript",
  "typescriptreact",
  "zig",
]);

/** Whether `before` and `after`, trimmed at the line break between them, join without a space. */
function joinsTight(language: string, before: string, after: string): boolean {
  if (!before.trim() || !after) return true;
  // `{` and `[[` are words in a shell, so `{echo` is another command.
  if (
    language === "shellscript" &&
    (/(?:(?:^|[\s();&|])\{|(?:^|\s)\[\[?)$/.test(before) || /^(?:\}|\]\]?)/.test(after))
  )
    return false;
  if (/[([{]$/.test(before)) return true;
  // `a.b()`, not `= .red` or `x ?? .red` in Swift, nor `[a, ...b]`.
  if (after.startsWith("."))
    return LEADING_DOT_MEMBER.has(language) && /(?:[\p{L}\p{N}_$)\]}"'`]|\S[!>/]|[^\s?]\?)$/u.test(before);
  return /^[)\]},;]/.test(after);
}

/** Where a carried comment goes: into a block comment in place, or to the end of the joined line. */
type Carry = "block" | "end";

interface JoinedRange {
  changes: ChangeSet;
  caret: number;
  /** Lines whose carried comment the parser must read back as a comment, with its place in the result. */
  placed: Array<{ lines: number[]; from: number; to: number; exact: boolean }>;
  /** The selection end, past comments moved to the end of the joined line. */
  end: number;
}

function joinRange(
  state: EditorState,
  tree: Tree,
  r: SelectionRange,
  first: Line,
  last: Line,
  comments: Map<number, EndComment>,
  carry: Map<number, Carry>,
): JoinedRange {
  const changes: ChangeSpec[] = [];
  const blocks: Array<{ line: number; from: number; text: string }> = [];
  const moved: Array<{ line: number; gap: string; text: string }> = [];
  let caret = r.head;
  // The text above a run of blank lines that no space follows yet.
  let above = "";
  for (let n = first.number; n < last.number; n++) {
    const cur = state.doc.line(n);
    const next = state.doc.line(n + 1);
    const trail = /[ \t]*$/.exec(cur.text)![0].length;
    const seam = comments.has(n) ? null : stringSeam(state, cur, next);
    if (seam) {
      changes.push(seam);
      if (n === first.number) caret = seam.from;
      continue;
    }
    const lead = /^[ \t]*/.exec(next.text)![0].length;
    const nextText = next.text.slice(lead);
    let curTrim = cur.text.slice(0, cur.length - trail);
    const comment = comments.get(n);
    if (comment && carry.get(n) === "block") {
      const text = asBlockComment(
        state.sliceDoc(comment.from, comment.to),
        comment.token,
        blockCommentTokens(state, comment.from)!,
      );
      changes.push({ from: comment.from, to: comment.to, insert: text });
      blocks.push({ line: n, from: comment.from, text });
    } else if (comment && carry.get(n) === "end") {
      const indent = /^[ \t]*/.exec(cur.text)![0].length;
      const codeTo = cur.from + indent + state.sliceDoc(cur.from + indent, comment.from).trimEnd().length;
      changes.push({ from: codeTo, to: comment.to });
      moved.push({
        line: n,
        gap: state.sliceDoc(codeTo, comment.from),
        text: state.sliceDoc(comment.from, comment.to),
      });
      curTrim = state.sliceDoc(cur.from, codeTo);
    }
    const continuation = lineContinuation(state, cur, next);
    const codeEnd = continuation?.from ?? cur.to - trail;
    if (continuation) curTrim = state.sliceDoc(cur.from, codeEnd);
    // Drop the comment marker of a joined line comment (`// a` + `// b` → `// a b`).
    const marker = continuation || carry.has(n + 1) ? null : /^(\/\/+|#+|--)\s?/.exec(nextText);
    const skip =
      marker && continuesLineComment(state, tree, cur, next, lead, carry.has(n), curTrim, marker[1]!)
        ? marker[0].length
        : 0;
    if (curTrim.trim()) above = curTrim;
    const sep =
      continuation?.separator ?? (joinsTight(state.facet(documentLanguage), above, nextText.slice(skip)) ? "" : " ");
    if (sep) above = "";
    changes.push({ from: codeEnd, to: next.from + lead + skip, insert: sep });
    if (n === first.number) caret = codeEnd;
  }
  const at = last.to - /[ \t]*$/.exec(last.text)![0].length;
  const tail = moved.map((m) => (m.gap || " ") + m.text).join("");
  if (tail) changes.push({ from: at, insert: tail });
  const set = state.changes(changes);
  const placed = blocks.map((b) => {
    const from = set.mapPos(b.from, -1);
    return { lines: [b.line], from, to: from + b.text.length, exact: true };
  });
  if (tail) {
    const to = set.mapPos(at, 1);
    const from = to - tail.length + (moved[0]!.gap || " ").length;
    placed.push({ lines: moved.map((m) => m.line), from, to, exact: false });
  }
  return { changes: set, caret, placed, end: set.mapPos(r.to, tail && r.to >= at ? 1 : -1) };
}

/** The carried comments that the parser reads otherwise in the joined text, by line. */
function misread(state: EditorState, joined: JoinedRange): number[] {
  if (!joined.placed.length) return [];
  const after = state.update({ changes: joined.changes }).state;
  const to = Math.max(...joined.placed.map((p) => p.to));
  const tree = ensureSyntaxTree(after, to, 100) ?? syntaxTree(after);
  return joined.placed
    .filter((p) => {
      let n: Node | null = tree.resolveInner(p.from, 1);
      while (n && !/comment/i.test(n.type.name)) n = n.parent;
      return !n || (p.exact && (n.from !== p.from || n.to !== p.to));
    })
    .flatMap((p) => p.lines);
}

/**
 * ⌃⇧J: Join Lines — the next line (or the selected lines) joined with single spaces. A line
 * comment that code would follow becomes a block comment, as in IDEA, or moves to the end of
 * the joined line where the language has no block comment the parser reads back as one there.
 * The halves of a string split over the lines become one literal (`stringSeam`).
 */
export const joinLines: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  const tr = state.changeByRange((r) => {
    const first = state.doc.lineAt(r.from);
    let last = state.doc.lineAt(r.to);
    if (last.number === first.number || (!r.empty && r.to === last.from && last.number - 1 === first.number)) {
      if (first.number === state.doc.lines) return { range: r };
      last = state.doc.line(first.number + 1);
    } else if (!r.empty && r.to === last.from) {
      last = state.doc.line(last.number - 1);
    }
    const tree = ensureSyntaxTree(state, last.to, 100) ?? syntaxTree(state);
    const comments = commentsBeforeCode(state, tree, first.number, last.number);
    const carry = new Map<number, Carry>();
    for (const [n, c] of comments) carry.set(n, blockCommentTokens(state, c.from) ? "block" : "end");
    let joined = joinRange(state, tree, r, first, last, comments, carry);
    // Ruby's `=begin` needs a line of its own, and Lua's mode closes block comments with `]]--`,
    // which starts a line comment: such a comment moves to the end instead. One that would land in
    // a string there (the last line opens a multi-line string) stays where it was.
    for (let round = 0; round < 2; round++) {
      const wrong = misread(state, joined);
      if (!wrong.length) break;
      for (const n of wrong) {
        if (carry.get(n) === "block") carry.set(n, "end");
        else carry.delete(n);
      }
      joined = joinRange(state, tree, r, first, last, comments, carry);
    }
    const { changes, caret, end } = joined;
    return {
      changes,
      range: r.empty
        ? EditorSelection.cursor(changes.mapPos(caret, -1))
        : EditorSelection.range(changes.mapPos(r.from, 1), end),
    };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: "input.join" }));
  return true;
};

/** The parts of `from..to` between its escape sequences; one without letters (`\_`) does not divide it. */
function besidesEscapes(state: EditorState, from: number, to: number): Array<{ from: number; to: number }> {
  const escapes = [...textEscapes(state, from, to), ...regExpEscapes(state, from, to)];
  syntaxTree(state).iterate({
    from,
    to,
    enter: (n) => {
      // JSX's `{…}`, Less's `~"…"` and Jinja's `{% autoescape %}` have such names too.
      if (/escape/i.test(n.type.name) && state.sliceDoc(n.from, n.from + 1) === "\\")
        escapes.push({ from: n.from, to: n.to });
    },
  });
  escapes.sort((a, b) => a.from - b.from);
  const parts: Array<{ from: number; to: number }> = [];
  let at = from;
  for (const e of escapes) {
    if (!/[\p{L}\p{N}]/u.test(state.sliceDoc(e.from, e.to))) continue;
    if (e.from > at) parts.push({ from: at, to: e.from });
    at = Math.max(at, e.to);
  }
  if (at < to) parts.push({ from: at, to });
  return parts;
}

/** Escape sequences keep their case: `\n` must not become `\N`. */
function caseOf(state: EditorState, from: number, to: number, lower: boolean): string {
  let out = "";
  let pos = from;
  for (const part of besidesEscapes(state, from, to)) {
    const text = state.sliceDoc(part.from, part.to);
    out += state.sliceDoc(pos, part.from) + (lower ? text.toLowerCase() : text.toUpperCase());
    pos = part.to;
  }
  return out + state.sliceDoc(pos, to);
}

interface CaseEdit {
  from: number;
  to: number;
  insert: string;
}

/** A caret's word can overlap another caret's word or part of a selection. Merge before converting. */
function caseTargets(state: EditorState, expand: (pos: number) => SelectionRange | null): EditorSelection {
  const ranges = state.selection.ranges.map((r) => (r.empty ? (expand(r.head) ?? r) : r));
  return EditorSelection.create(ranges, state.selection.mainIndex);
}

function changeCase(view: EditorView, targets: EditorSelection, edit: (range: SelectionRange) => CaseEdit[]): boolean {
  const edits = targets.ranges.flatMap((range) => (range.empty ? [] : edit(range)));
  if (!edits.length) return false;
  const changes = view.state.changes(edits);
  const selection = targets.map(changes);
  view.dispatch({ changes, selection, userEvent: "input.case" });
  return true;
}

/**
 * ⌘⇧U: Toggle Case of the selections (the word at a caret, which stays
 * selected): lower case when any of them has an upper-case letter, else upper.
 */
export const toggleCase: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  const targets = caseTargets(state, (pos) => state.wordAt(pos));
  // Escapes keep their spelling (`\u00AF`), so only the letters lower-casing would change count.
  const lower = targets.ranges.some((t) => caseOf(state, t.from, t.to, true) !== state.sliceDoc(t.from, t.to));
  return changeCase(view, targets, ({ from, to }) => [{ from, to, insert: caseOf(state, from, to, lower) }]);
};

/** Toggle Case of plain text, as in a text field: lower case when it has an upper-case letter, else upper. */
export const toggleCaseText = (text: string): string =>
  text.toLowerCase() !== text ? text.toLowerCase() : text.toUpperCase();

/** A word for Toggle Case at a text field's caret. */
export const CASE_WORD_CHAR = /[\p{L}\p{M}\p{N}_$]/u;

const NAME_CHAR = /[\p{L}\p{M}\p{N}_$-]/u;

/** A name for Cycle Identifier Case at a text field's caret. */
export const CYCLE_NAME_CHAR = NAME_CHAR;

/** Cycle Identifier Case of the name in plain text, as in a text field; null when it has none. */
export const cycleCaseText = (
  text: string,
  enabled: Readonly<Partial<Record<IdentifierCase, boolean>>> = {},
): string | null => {
  const span = wordSpan(text);
  if (!span) return null;
  const next = cycleIdentifierCase(text.slice(span.from, span.to), enabled);
  return next === null ? null : text.slice(0, span.from) + next + text.slice(span.to);
};

/**
 * ⇧⌥U: Cycle the Case of the identifier at each caret (which stays selected)
 * or of each selection, from the style it is written in: snake_case →
 * SCREAMING_SNAKE_CASE → kebab-case → camelCase → PascalCase.
 */
export const cycleCase = (
  view: EditorView,
  enabled: Readonly<Partial<Record<IdentifierCase, boolean>>> = {},
): boolean => {
  const { state } = view;
  if (state.readOnly) return false;
  /** The `-`-joined name at or right before `pos`, without the letters of an escape sequence next to it. */
  const nameAt = (pos: number): { from: number; to: number } | null => {
    const char = (at: number) => {
      if (at < 0 || at >= state.doc.length) return false;
      const line = state.doc.lineAt(at);
      return NAME_CHAR.test(charAround(line.text, at - line.from));
    };
    if (!char(pos) && !char(pos - 1)) return null;
    let from = pos;
    let to = pos;
    while (char(from - 1)) from--;
    while (char(to)) to++;
    return besidesEscapes(state, from, to).find((part) => part.from <= pos && pos <= part.to) ?? null;
  };
  /** The names between the escape sequences of `range`, all in the style that comes next for the first one. */
  const edit = (range: { from: number; to: number }): CaseEdit[] => {
    let style: IdentifierCase | null = null;
    return besidesEscapes(state, range.from, range.to).flatMap((part) => {
      const span = wordSpan(state.sliceDoc(part.from, part.to));
      if (!span) return [];
      const from = part.from + span.from;
      const to = part.from + span.to;
      const text = state.sliceDoc(from, to);
      style ??= nextIdentifierCase(text, enabled);
      return style ? [{ from, to, insert: toIdentifierCase(text, style) }] : [];
    });
  };
  const targets = caseTargets(state, (pos) => {
    const name = nameAt(pos);
    const change = name && edit(name)[0];
    return change ? EditorSelection.range(change.from, change.to) : null;
  });
  return changeCase(view, targets, edit);
};

export const transpose: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  const { selection } = state;

  if (selection.ranges.every((r) => r.empty)) {
    const original = Array.from(state.doc.toString());
    const chars = [...original];
    const offsets = [0];
    for (const char of chars) offsets.push(offsets[offsets.length - 1]! + char.length);
    const indexAt = (offset: number) => {
      let low = 0;
      let high = offsets.length - 1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        const at = offsets[mid]!;
        if (at === offset) return mid;
        if (at < offset) low = mid + 1;
        else high = mid - 1;
      }
      return -1;
    };
    let changed = false;
    const caretIndices = selection.ranges.map((range) => {
      const at = indexAt(range.head);
      if (at <= 0) return at;
      const lineEnd = at === chars.length || chars[at] === "\n";
      const end = lineEnd ? at : at + 1;
      if (end < 2) return at;
      [chars[end - 2], chars[end - 1]] = [chars[end - 1]!, chars[end - 2]!];
      changed = true;
      return end;
    });
    if (!changed) return false;
    const changes: { from: number; to: number; insert: string }[] = [];
    let at = 0;
    while (at < chars.length) {
      if (chars[at] === original[at]) {
        at++;
        continue;
      }
      const start = at;
      while (at < chars.length && chars[at] !== original[at]) at++;
      changes.push({ from: offsets[start]!, to: offsets[at]!, insert: chars.slice(start, at).join("") });
    }
    // A later swap can change the UTF-16 width of the character before an earlier caret.
    let index = 0;
    let offset = 0;
    const ranges = caretIndices.map((end, i) => {
      if (end < 0) return selection.ranges[i]!;
      while (index < end) offset += chars[index++]!.length;
      return EditorSelection.cursor(offset);
    });
    view.dispatch({
      changes,
      selection: EditorSelection.create(ranges, selection.mainIndex),
      scrollIntoView: true,
      userEvent: "input.transpose",
    });
    recordSelectionAfter(view);
    return true;
  }

  if (selection.ranges.length < 2 || selection.ranges.some((r) => r.empty)) return false;
  // changeByRange maps later ranges through earlier replacements when lengths differ.
  const ordered = selection.ranges.map((range, index) => ({ range, index })).sort((a, b) => b.range.to - a.range.to);
  const texts = ordered.map(({ range }) => state.sliceDoc(range.from, range.to));
  const replacements = new Map(ordered.map(({ index }, i) => [index, texts[(i + 1) % texts.length]!]));
  const tr = state.changeByRange((r) => {
    const insert = replacements.get(selection.ranges.indexOf(r))!;
    return {
      changes: { from: r.from, to: r.to, insert },
      range: EditorSelection.range(r.from, r.from + insert.length),
    };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: "input.transpose" }));
  recordSelectionAfter(view);
  return true;
};

/** ⌥⇧G: Add Carets to Ends of Selected Lines. */
export const addCaretsToLineEnds: Command = (view) => {
  const { state } = view;
  const ranges: SelectionRange[] = [];
  for (const r of state.selection.ranges) {
    if (r.empty) {
      ranges.push(r);
      continue;
    }
    const first = state.doc.lineAt(r.from).number;
    let last = state.doc.lineAt(r.to).number;
    if (last > first && state.doc.lineAt(r.to).from === r.to) last--;
    for (let n = first; n <= last; n++) ranges.push(EditorSelection.cursor(state.doc.line(n).to));
  }
  if (ranges.length === state.selection.ranges.length && state.selection.ranges.every((r) => r.empty)) return false;
  view.dispatch({
    selection: EditorSelection.create(ranges, ranges.length - 1),
    scrollIntoView: true,
    userEvent: "select",
  });
  return true;
};

/** Swap Selection Boundaries: moves each selection's caret to its other end, keeping the selection. */
export const swapSelectionBoundaries: Command = (view) => {
  const { selection } = view.state;
  if (selection.ranges.every((r) => r.empty)) return false;
  view.dispatch({
    selection: EditorSelection.create(
      selection.ranges.map((r) => EditorSelection.range(r.head, r.anchor)),
      selection.mainIndex,
    ),
    effects: restartSticky.of(null),
    scrollIntoView: true,
    userEvent: "select",
  });
  return true;
};

/**
 * IDEA's Select Line at Caret: each caret or selection grows to the whole lines it touches,
 * with the line break after them; a folded region's lines go together with the line it is shown on.
 */
export const selectLineAtCaret: Command = (view) => {
  const { state } = view;
  const ranges = state.selection.ranges.map((r) => {
    const span = visualLineSpan(state, r.from, r.to);
    const to = Math.min(span.to + 1, state.doc.length);
    return EditorSelection.range(span.from, to);
  });
  view.dispatch({
    selection: EditorSelection.create(ranges, state.selection.mainIndex),
    scrollIntoView: true,
    userEvent: "select",
  });
  return true;
};

/** ⌃⇧G: Unselect Occurrence — drops the most recently added selection; a single one collapses to its caret. */
export const unselectOccurrence: Command = (view) => {
  const { state } = view;
  const sel = state.selection;
  const run = state.field(occurrenceSearch, false) ?? null;
  const effects = setOccurrenceSearch.of({ wholeWords: !!run?.wholeWords, notFound: false });
  if (sel.ranges.length < 2) {
    if (sel.main.empty) return false;
    view.dispatch({ selection: EditorSelection.cursor(sel.main.head), effects, userEvent: "select" });
    return true;
  }
  const ranges = sel.ranges.filter((_, i) => i !== sel.mainIndex);
  // The previous occurrence becomes main: the one closest before the removed one, else the last.
  const removed = sel.main.from;
  let main = ranges.length - 1;
  for (let i = ranges.length - 1; i >= 0; i--)
    if (ranges[i]!.from < removed) {
      main = i;
      break;
    }
  view.dispatch({
    selection: EditorSelection.create(ranges, main),
    effects,
    scrollIntoView: true,
    userEvent: "select",
  });
  return true;
};
