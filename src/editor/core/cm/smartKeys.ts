/**
 * IDEA-style Tab, smart Backspace, smart angle brackets, Tab out of
 * auto-inserted brackets and quotes, and `;` moved to the statement end.
 */
import {
  EditorSelection,
  Facet,
  Prec,
  StateEffect,
  countColumn,
  StateField,
  EditorState,
  type ChangeSpec,
  type Extension,
  type Line,
  type SelectionRange,
  type Transaction,
} from "@codemirror/state";
import { EditorView, keymap, type Command } from "@codemirror/view";
import {
  IndentContext,
  ensureSyntaxTree,
  getIndentUnit,
  getIndentation,
  indentString,
  indentUnit,
  matchBrackets,
  syntaxTree,
} from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { deleteBracketPair } from "@codemirror/autocomplete";
import { cursorLineBoundaryForward, indentMore } from "@codemirror/commands";
import { editorPrefs } from "@/platform/editorSettings";
import { visibleColumn } from "./visibleColumn";
import { csharpStringAt } from "./csharpStrings";
import { lineLiteralAt, literalAt } from "./literals";
import { SEMICOLON_LANGS, codeEnd, lineCommentToken } from "./editing";
import { languageInfo } from "./languages";
import { stringContinuationLines } from "./reformatOnBrace";

// --- Tab -------------------------------------------------------------------------------

/**
 * Tab: steps out of an auto-inserted pair (when enabled); with a selection
 * holding more than whitespace, indents the selected lines; otherwise inserts
 * whitespace at each caret up to the next indent stop (a tab character when
 * the code style uses tabs). Live templates / Emmet get Tab first.
 */
export const insertTab: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  if (tabOutOfScope(view)) return true;
  if (state.selection.ranges.some((r) => !r.empty && state.sliceDoc(r.from, r.to).trim())) return indentMore(view);
  const useTab = state.facet(indentUnit) === "\t";
  const size = Math.max(1, getIndentUnit(state));
  const tr = state.changeByRange((r) => {
    const line = state.doc.lineAt(r.from);
    const col = visibleColumn(line.text, r.from - line.from, state.tabSize);
    const insert = useTab ? "\t" : " ".repeat(size - (col % size));
    return { changes: { from: r.from, to: r.to, insert }, range: EditorSelection.cursor(r.from + insert.length) };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: "input" }));
  return true;
};

/** Tab ahead of the default `indentWithTab` (⇧Tab stays Unindent). */
export const tabKeymap: Extension = keymap.of([{ key: "Tab", run: insertTab }]);

// --- Backspace -------------------------------------------------------------------------------

/** Languages whose layout is indentation: IDEA keeps "to nearest indent position" there. */
const NEAREST_INDENT_LANGS = new Set(["python", "gdscript", "yaml", "shellscript"]);

export function smartBackspaceApplies(mode: string, language: string | undefined): boolean {
  if (mode !== "autoindent" || NEAREST_INDENT_LANGS.has(language ?? "")) return false;
  return !(language && languageInfo(language)?.editing?.indentationBased);
}

/** The change one Backspace makes at `pos` in "To proper indent position" mode, or null to delete normally. */
export function autoIndentBackspace(
  state: EditorState,
  pos: number,
): { from: number; to: number; insert: string } | null {
  const doc = state.doc;
  const line = doc.lineAt(pos);
  if (/[^ \t]/.test(doc.sliceString(line.from, pos))) return null;
  const target = getIndentation(state, line.from);
  if (target === null) return null;
  const end = pos + /^[ \t]*/.exec(doc.sliceString(pos, line.to))![0].length;
  const current = countColumn(doc.sliceString(line.from, end), state.tabSize);
  if (current > target) return { from: line.from, to: end, insert: indentString(state, target) };
  if (line.number === 1) return end > 0 ? { from: 0, to: end, insert: "" } : null;
  const prev = doc.line(line.number - 1);
  const prevEnd = prev.from + prev.text.trimEnd().length;
  if (prevEnd === prev.from && prevEnd !== 0) {
    // A blank line above: the text moves up, at its proper indent.
    return { from: prevEnd, to: end, insert: indentString(state, target) };
  }
  const before = doc.sliceString(prev.from, prevEnd);
  const after = doc.sliceString(end, line.to);
  const space = !after || !before || /[([{]$/.test(before) || /^[)\]}.,;]/.test(after) ? "" : " ";
  return { from: prevEnd, to: end, insert: space };
}

/** Backspace in leading whitespace: to the proper indent, or joined with the line above when already there. */
export const smartBackspace: Command = (view) => {
  const { state } = view;
  if (state.readOnly || state.selection.ranges.some((r) => !r.empty)) return false;
  const plans = state.selection.ranges.map((r) => autoIndentBackspace(state, r.head));
  if (plans.some((p) => !p)) return false;
  const tr = state.changeByRange((r) => {
    const p = plans[state.selection.ranges.indexOf(r)]!;
    return { changes: p, range: EditorSelection.cursor(p.from + p.insert.length) };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: "delete.backward" }));
  return true;
};

// --- End -------------------------------------------------------------------------------------

/** The proper indent of the blank `line`. */
function blankLineIndent(state: EditorState, line: Line): number {
  const { doc } = state;
  let above = line.number - 1;
  while (above >= 1 && !doc.line(above).text.trim()) above--;
  const own = () => getIndentation(state, line.from) ?? 0;
  if (above < 1 || (above < line.number - 1 && doc.sliceString(line.to).trim())) return own();
  // Right below code, or after the last of it, the line goes where Enter would put it: only that
  // tells a nested block in Python or YAML from the one around it.
  const { from, text } = doc.line(above);
  const end = from + text.trimEnd().length;
  return getIndentation(new IndentContext(state, { simulateBreak: end }), end) ?? own();
}

/** Vim's Normal and Visual modes: keys there only move the caret. */
const VIM_COMMAND_MODE = ["normal", "visual"].map((mode) => `[data-openidea-vim][data-vim-mode="${mode}"]`).join();

/** Indents each caret's blank line up to its proper indent; false when none is short of it. */
const indentBlankLines: Command = (view) => {
  const { state } = view;
  if (state.readOnly || view.dom.matches(VIM_COMMAND_MODE)) return false;
  let indented = false;
  const tr = state.changeByRange((range) => {
    const line = state.doc.lineAt(range.head);
    if (!range.empty || /[^ \t]/.test(line.text) || line.number === 1) return { range };
    // Whitespace in a multi-line string is part of its text.
    if (stringContinuationLines(state, line.from - 1, line.to).has(line.number)) return { range };
    const target = blankLineIndent(state, line);
    if (countColumn(line.text, state.tabSize) >= target) return { range };
    indented = true;
    const insert = indentString(state, target);
    return {
      changes: { from: line.from, to: line.to, insert },
      range: EditorSelection.cursor(line.from + insert.length),
    };
  });
  if (indented) view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: "input" }));
  return indented;
};

/** End: to the line's end, or with "End on blank line moves caret to indent position" to a blank line's indent. */
export const cursorLineEnd: Command = (view) => {
  const moved = cursorLineBoundaryForward(view);
  return (editorPrefs().smartKeys.endOnBlankLine && indentBlankLines(view)) || moved;
};

// --- Tab out of brackets / quotes ------------------------------------------------------------

// `<>` pairs inserted by the smart angle brackets below land here too, so Tab steps over `>`.
const PAIRS: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">", '"': '"', "'": "'", "`": "`" };

interface Scope {
  from: number;
  to: number;
}

const leaveScopes = StateEffect.define<readonly number[]>();

/** Inside each pair the editor inserted itself; Tab at a scope's end steps over the closing character. */
const tabOutScopes = StateField.define<readonly Scope[]>({
  create: () => [],
  update(scopes, tr) {
    for (const e of tr.effects) if (e.is(leaveScopes)) scopes = scopes.filter((s) => !e.value.includes(s.to));
    if (!tr.docChanged) return scopes;
    const caret = tr.startState.selection.main.head;
    let next: Scope[] = scopes.filter((s) => {
      let keep = true;
      tr.changes.iterChangedRanges((fromA, toA) => {
        const outside = fromA < s.from || toA > s.to;
        if (outside && (caret < s.from || caret > s.to || (toA >= s.from && fromA <= s.to))) keep = false;
      });
      return keep;
    });
    next = next.map((s) => ({ from: tr.changes.mapPos(s.from, -1), to: tr.changes.mapPos(s.to, 1) }));
    return [...next, ...insertedPairs(tr)];
  },
});

/** Empty scopes between bracket / quote pairs a typing or completion transaction inserted. */
function insertedPairs(tr: Transaction): Scope[] {
  const completed = tr.isUserEvent("input.complete");
  if (!completed && !tr.isUserEvent("input.type")) return [];
  const out: Scope[] = [];
  tr.changes.iterChanges((_fa, _ta, _fromB, toB, inserted) => {
    const text = inserted.toString();
    // Typing inserts just the pair; a completion inserts a whole word plus its `()`, so the
    // pair is the tail of the inserted text.
    const pair = completed ? text.slice(-2) : text;
    if (pair.length !== 2 || PAIRS[pair[0]!] !== pair[1]) return;
    const inside = toB - 1;
    // A call snippet without stops leaves the caret after `)` and a later selection-only
    // transaction moves it back inside. Register the pair while the text is inserted: that
    // transaction does not change the document, so the scope survives until the caret arrives.
    if (completed || tr.newSelection.ranges.some((r) => r.empty && r.head === inside))
      out.push({ from: inside, to: inside });
  });
  return out;
}

export const tabOutOfScope: Command = (view) => {
  const { state } = view;
  const scopes = state.field(tabOutScopes, false);
  if (!scopes?.length || state.selection.ranges.some((r) => !r.empty || !scopes.some((s) => s.to === r.head)))
    return false;
  view.dispatch({
    selection: EditorSelection.create(
      state.selection.ranges.map((r) => EditorSelection.cursor(Math.min(r.head + 1, state.doc.length))),
      state.selection.mainIndex,
    ),
    effects: leaveScopes.of(state.selection.ranges.map((r) => r.head)),
    userEvent: "select",
  });
  return true;
};

/** Settings › Smart Keys › "Jump outside closing bracket/quote with Tab" (Tab itself is `insertTab`). */
export const tabOut: Extension = tabOutScopes;

// --- closing quote ---------------------------------------------------------------------------

/** `quote` at `pos` closes the string literal or attribute value the caret is in (typed or not, the pair's end). */
export function closesStringAt(state: EditorState, pos: number, quote: string): boolean {
  if (state.sliceDoc(pos, pos + 1) !== quote) return false;
  for (
    let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(state).resolveInner(pos, 1);
    n;
    n = n.parent
  ) {
    if (n.to > pos + 1) break;
    if (n.to !== pos + 1 || n.from >= pos) continue;
    if (/String|Char|Template|Rune/.test(n.type.name)) return true;
    // Vue and Angular parse the value as code, so it is the attribute that tells.
    if (n.type.name === "Attribute" && /^[^=]*=\s*(["'])/.exec(state.sliceDoc(n.from, pos))?.[1] === quote) return true;
  }
  return false;
}

/** Typing a quote right before the closing quote of a string literal or attribute value steps over it, as in IDEA. */
export const skipClosingQuote = EditorView.inputHandler.of((view, _from, _to, text) => {
  if (!/^["'`]$/.test(text) || view.state.readOnly) return false;
  const { state } = view;
  const sel = state.selection;
  if (!sel.ranges.every((r) => r.empty && closesStringAt(state, r.head, text))) return false;
  // The quote replaces itself, as in closeBrackets(): Vim's `.` drops an insert the caret moved out of.
  view.dispatch(
    state.changeByRange((r) => ({
      changes: { from: r.head, to: r.head + 1, insert: text },
      range: EditorSelection.cursor(r.head + 1),
    })),
    { scrollIntoView: true, userEvent: "input.type" },
  );
  return true;
});

/**
 * Triple quotes of a definition's `[editing] pairs` in a language without a syntax tree (a plugin
 * language): closeBrackets pairs them only where a tree says a string can start, so the third
 * quote after `""` (a pair typed and stepped over) completes `"""|"""` here instead.
 */
export function tripleQuotePairs(pairs: readonly string[]): Extension {
  const triples = new Set(pairs.filter((p) => p.length === 3 && p[0] === p[1] && p[1] === p[2]).map((p) => p[0]!));
  if (!triples.size) return [];
  return EditorView.inputHandler.of((view, from, to, text) => {
    if (from !== to || !triples.has(text) || view.state.readOnly || syntaxTree(view.state).length > 0) return false;
    const { state } = view;
    if (state.selection.ranges.length > 1) return false;
    const line = state.doc.lineAt(from);
    const before = line.text.slice(0, from - line.from);
    const after = line.text.slice(from - line.from);
    // `""` right before, not itself inside a longer run of quotes or after a word character.
    if (!before.endsWith(text + text) || /[\w"'`]$/.test(before.slice(0, -2)) || after.startsWith(text)) return false;
    view.dispatch({
      changes: { from, insert: text + text + text + text },
      selection: EditorSelection.cursor(from + 1),
      scrollIntoView: true,
      userEvent: "input.type",
    });
    return true;
  });
}

// --- changing quotes -------------------------------------------------------------------------

interface QuotedText {
  /** Offset of the opening quote. */
  open: number;
  /** Offset after the closing quote. */
  end: number;
  /** A backslash escapes a quote inside. */
  escapes: boolean;
}

/** Nodes a string literal may hold and still be plain text, i.e. no interpolation. */
const PLAIN_STRING_PART = /Escape|Content|Quote|^["'`]$/;

/** The innermost quoted text whose opening or closing quote is the character at `pos`. */
function quotedTextAt(state: EditorState, pos: number): QuotedText | null {
  const quote = state.sliceDoc(pos, pos + 1);
  const tree = ensureSyntaxTree(state, pos + 1, 50) ?? syntaxTree(state);
  if (tree.length === 0) {
    const literal = literalAt(state, pos);
    if (literal?.kind !== "string" || literal.to - literal.from < 2) return null;
    const { from: open, to: end } = literal;
    if (pos !== open && pos !== end - 1) return null;
    return state.sliceDoc(open, open + 1) === quote && state.sliceDoc(end - 1, end) === quote
      ? { open, end, escapes: true }
      : null;
  }
  for (let n: SyntaxNode | null = tree.resolveInner(pos, 1); n; n = n.parent) {
    // Python's `f"…"` and the like: the prefix belongs to the node.
    const prefix = /String/i.test(n.name) ? /^[a-z]{0,3}(?=["'`])/i.exec(state.sliceDoc(n.from, n.from + 4))?.[0] : "";
    const open = n.from + (prefix?.length ?? 0);
    if (n.to - open < 2 || (pos !== open && pos !== n.to - 1)) continue;
    if (state.sliceDoc(open, open + 1) !== quote || state.sliceDoc(n.to - 1, n.to) !== quote) continue;
    let escapes = !/Attribute/.test(n.name) && !/r/i.test(prefix ?? "");
    for (let c = n.firstChild; c && escapes; c = c.nextSibling) escapes = PLAIN_STRING_PART.test(c.name);
    return { open, end: n.to, escapes };
  }
  return null;
}

/** Changes that turn the quotes of `text` into `typed`, or `null` when that would break the text. */
function requote(state: EditorState, { open, end, escapes }: QuotedText, typed: string): ChangeSpec[] | null {
  const quote = state.sliceDoc(open, open + 1);
  const body = state.sliceDoc(open + 1, end - 1);
  const inside: ChangeSpec[] = [];
  for (let i = 0; i < body.length; i++) {
    const escaped = body[i] === "\\";
    if (escaped) i++;
    const at = open + 1 + i;
    // Several literals, a triple quote or a doubled quote: not one pair around plain text.
    if (body[i] === quote && !escaped) return null;
    if (body[i] !== quote && body[i] !== typed) continue;
    if (typed === quote) continue;
    if (!escapes) return null;
    if (body[i] === quote) inside.push({ from: at - 1, to: at });
    else if (!escaped) inside.push({ from: at, insert: "\\" });
  }
  if (typed === quote) return [];
  return [{ from: open, to: open + 1, insert: typed }, ...inside, { from: end - 1, to: end, insert: typed }];
}

/**
 * Typing another quote over a selected quote changes both quotes of that string (`quote`), and
 * over a whole quoted text changes the quotes around it (`text`), as IDEA does. Quotes inside a
 * string literal are escaped or unescaped to match. Anything else is left to `closeBrackets()`.
 */
export function replaceQuotes(on: { quote: boolean; text: boolean }): Extension {
  return EditorView.inputHandler.of((view, from, to, typed) => {
    const { state } = view;
    const { main, ranges, mainIndex } = state.selection;
    if (!/^["'`]$/.test(typed) || state.readOnly || view.composing || from !== main.from || to !== main.to)
      return false;
    const replace = (r: SelectionRange): ChangeSpec[] | null => {
      const first = state.sliceDoc(r.from, r.from + 1);
      if (r.empty || !/["'`]/.test(first)) return null;
      const quoted = quotedTextAt(state, r.from);
      if (r.to - r.from === 1) return on.quote && quoted && first !== typed ? requote(state, quoted, typed) : null;
      if (!on.text || state.sliceDoc(r.to - 1, r.to) !== first) return null;
      const whole = quoted?.open === r.from && quoted.end === r.to;
      return requote(state, whole ? quoted : { open: r.from, end: r.to, escapes: false }, typed);
    };
    // Both quotes of one string may be selected: apply its changes once.
    const changes = new Map<string, ChangeSpec>();
    for (const r of ranges) {
      const own = replace(r);
      if (!own) return false;
      for (const c of own) changes.set(JSON.stringify(c), c);
    }
    const set = state.changes([...changes.values()]);
    view.dispatch({
      changes: set,
      selection: EditorSelection.create(
        ranges.map((r) => {
          if (r.to - r.from === 1) return EditorSelection.cursor(set.mapPos(r.to, -1));
          const start = set.mapPos(r.from + 1, -1);
          const stop = set.mapPos(r.to, -1) - 1;
          return r.anchor <= r.head ? EditorSelection.range(start, stop) : EditorSelection.range(stop, start);
        }),
        mainIndex,
      ),
      scrollIntoView: true,
      userEvent: "input.type",
    });
    return true;
  });
}

// --- closing bracket -------------------------------------------------------------------------

const OPENER: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** Count of `ch` in `text` outside string literals. */
function countOutsideStrings(text: string, ch: string): number {
  let n = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === ch) n++;
  }
  return n;
}

/**
 * Typing `)` `]` `}` right before the same bracket steps over it when it already closes a pair
 * (typed or not), as in IDEA; a line still missing a closer of that kind gets the new one.
 */
export function stepsOverCloser(state: EditorState, text: string): boolean {
  const open = OPENER[text];
  if (!open || state.readOnly) return false;
  return state.selection.ranges.every((r) => {
    if (!r.empty || state.sliceDoc(r.head, r.head + 1) !== text) return false;
    if (!matchBrackets(state, r.head + 1, -1)?.matched) return false;
    const line = state.doc.lineAt(r.head).text;
    return countOutsideStrings(line, open) <= countOutsideStrings(line, text);
  });
}

export const skipClosingBracket = EditorView.inputHandler.of((view, _from, _to, text) => {
  if (!stepsOverCloser(view.state, text)) return false;
  const sel = view.state.selection;
  view.dispatch({
    selection: EditorSelection.create(
      sel.ranges.map((r) => EditorSelection.cursor(r.head + 1)),
      sel.mainIndex,
    ),
    scrollIntoView: true,
    userEvent: "input.type",
  });
  return true;
});

// --- smart angle brackets --------------------------------------------------------------------

/**
 * `<` pairs into `<>` only where the syntax tree says a generic type argument
 * list starts, as in IDEA: after a type name in Java / Kotlin / C# /
 * TypeScript, or a Rust turbofish — under the existing Insert pair bracket
 * option, with no setting of its own. Languages without a rule never pair, so
 * a plain `<` stays literal wherever it could be a tag opener or a comparison:
 * `a < b`, `i <= n` and `x << 2` never pair (the caret sits in a value
 * position there), nor do HTML / JSX tags or literals.
 */

/** The caret is inside a literal: never pair there, whatever the language rule says. */
/** C++ template syntax, not a template literal. */
const CPP_TEMPLATE_NODE = /^Template(Function|Type|Method|ArgumentList|ParameterList|Declaration|Instantiation)$/;

function inLiteral(state: EditorState, pos: number): boolean {
  for (
    let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(state).resolveInner(pos, -1);
    n;
    n = n.parent
  )
    if (/string|comment|template|rune/i.test(n.name) && !CPP_TEMPLATE_NODE.test(n.name)) return true;
  return false;
}

/** Java: a type name (`List`, `new ArrayList`), inside type arguments, a generic-able declaration name, or a call's dot. */
function javaTypePosition(state: EditorState, pos: number): boolean {
  const n = syntaxTree(state).resolveInner(pos, -1);
  const parent = n.parent;
  if (n.name === "TypeName" || n.name === "TypeArguments" || parent?.name === "TypeArguments") return true;
  if (
    n.name === "Definition" &&
    parent &&
    [
      "ClassDeclaration",
      "InterfaceDeclaration",
      "EnumDeclaration",
      "RecordDeclaration",
      "ConstructorDeclaration",
    ].includes(parent.name)
  )
    return true;
  // Explicit type arguments of a call (`Collections.<String>emptyList()`); a dot in a package,
  // import, annotation or qualified type name is never followed by one.
  if (n.name === ".") return !["ImportDeclaration", "ScopedIdentifier", "ScopedTypeName"].includes(parent?.name ?? "");
  // A recovered expression identifier only starts a type argument list when it
  // is class-like and ends at the caret, as IDEA's `TypedHandlerUtil.isClassLikeIdentifier`
  // reads it (`List<String> x;` mid-typing): values are lowercase and constants all caps,
  // so `a < b` / `i <= n` / `x << 2` / `i < MAX` stay comparisons. Recovery can stretch
  // the node over the whitespace, comments and error tokens after the name.
  if (n.name === "Identifier" && parent?.name !== "MarkerAnnotation" && parent?.name !== "Annotation") {
    const name = state.sliceDoc(n.from, n.firstChild?.from ?? n.to).trimEnd();
    return n.from + name.length === pos && /^\p{Lu}(?:$|.*\p{Ll})/u.test(name);
  }
  return false;
}

/** TypeScript: type names and type argument lists, or a generic-able declaration name. */
function tsTypePosition(state: EditorState, pos: number): boolean {
  const n = syntaxTree(state).resolveInner(pos, -1);
  const parent = n.parent;
  if (n.name === "TypeName" || n.name === "TypeArgList" || parent?.name === "TypeArgList") return true;
  if (n.name === "TypeDefinition" && parent && ["TypeParamList", "InterfaceDeclaration"].includes(parent.name))
    return true;
  // The name of a class / function declaration, `new Array<`, or a superclass.
  if (
    n.name === "VariableDefinition" &&
    parent &&
    ["ClassDeclaration", "FunctionDeclaration", "InterfaceDeclaration"].includes(parent.name)
  )
    return true;
  if (n.name === "VariableName" && parent && ["NewExpression", "ClassDeclaration"].includes(parent.name)) return true;
  return false;
}

/** Rust: type identifiers (`Vec`), a `fn` / `trait` / `struct` name, `impl<`, or a turbofish `::<`. */
function rustTypePosition(state: EditorState, pos: number): boolean {
  const n = syntaxTree(state).resolveInner(pos, -1);
  if (n.name === "TypeIdentifier" || n.name === "TypeArgList" || n.name === "GenericFunction" || n.name === "impl")
    return true;
  if (n.name === "::" && n.parent?.name === "GenericFunction") return true;
  if (n.name === "BoundIdentifier") return n.parent?.name === "FunctionItem";
  return false;
}

/**
 * Kotlin and C# use stream parsers here, whose trees are flat token lists
 * without type contexts — so the rule is the token before the caret: a type /
 * declaration identifier, capitalized as the language's types are (`List`,
 * `Box`, `fun <T>`), never a lowercase value (`a < b`).
 */
function cLikeTypePosition(state: EditorState, pos: number): boolean {
  // The token ending where the spaces and tabs before the caret start.
  const lineStart = state.doc.lineAt(pos).from;
  let end = pos;
  while (end > lineStart && /[ \t]/.test(state.sliceDoc(end - 1, end))) end--;
  const token = syntaxTree(state).resolveInner(end, -1);
  if (token.to !== end || !token.parent) return false;
  // Kotlin puts a function's type parameters right after the `fun` keyword.
  if (token.name === "keyword") return state.sliceDoc(token.from, token.to) === "fun";
  if (!/^(?:typeName|variableName)/.test(token.name)) return false;
  const name = state.sliceDoc(token.from, token.to);
  // A type, or a generic factory call written against its `<` (`mutableListOf<`, `emptyMap<`).
  return (
    /^[A-Z]/.test(name) ||
    (end === pos && /^(\w+Of|empty[A-Z]\w*|arrayOfNulls|enumValues|enumValueOf|typeOf)$/.test(name))
  );
}

/** Standard C++ templates (and casts) written against their `<`. */
const CPP_TEMPLATES = new Set([
  "vector",
  "array",
  "deque",
  "list",
  "forward_list",
  "map",
  "multimap",
  "set",
  "multiset",
  "unordered_map",
  "unordered_multimap",
  "unordered_set",
  "unordered_multiset",
  "stack",
  "queue",
  "priority_queue",
  "pair",
  "tuple",
  "optional",
  "variant",
  "any",
  "function",
  "span",
  "basic_string",
  "unique_ptr",
  "shared_ptr",
  "weak_ptr",
  "make_unique",
  "make_shared",
  "atomic",
  "future",
  "promise",
  "initializer_list",
  "numeric_limits",
  "is_same",
  "enable_if",
  "conditional",
  "decay",
  "remove_reference",
  "static_cast",
  "dynamic_cast",
  "const_cast",
  "reinterpret_cast",
  "duration_cast",
  "get",
  "hash",
  "less",
  "greater",
  "allocator",
  "reference_wrapper",
  "string_view",
  "bitset",
  "complex",
  "valarray",
]);

/** `#include <` in C and C++. */
function includePosition(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  return /^\s*#\s*(include|include_next|import)\s*$/.test(line.text.slice(0, pos - line.from));
}

/**
 * C++: `#include <`, `template <`, and a template name written against its `<`: a standard one
 * (`std::vector<`, `static_cast<`) or a capitalized one (`Box<`), never a value (`a < b`, `i<n`)
 * or an all-caps macro.
 */
function cppTypePosition(state: EditorState, pos: number): boolean {
  if (includePosition(state, pos)) return true;
  const line = state.doc.lineAt(pos);
  const before = line.text.slice(0, pos - line.from);
  if (/\btemplate\s*$/.test(before)) return true;
  const name = /(?:^|[^\w])(\w+)$/.exec(before)?.[1];
  if (!name || /\boperator$/.test(before)) return false;
  return CPP_TEMPLATES.has(name) || (/^[A-Z]/.test(name) && /[a-z]/.test(name));
}

const ANGLE_PAIR_RULES: Record<string, (state: EditorState, pos: number) => boolean> = {
  java: javaTypePosition,
  typescript: tsTypePosition,
  typescriptreact: tsTypePosition,
  kotlin: cLikeTypePosition,
  csharp: cLikeTypePosition,
  rust: rustTypePosition,
  c: includePosition,
  cpp: cppTypePosition,
  "objective-c": includePosition,
  "objective-cpp": cppTypePosition,
};

/** The `<>` pairs the smart angle brackets inserted; `>` steps over their closing half. */
const angleScopes = StateField.define<readonly Scope[]>({
  create: () => [],
  update(scopes, tr) {
    for (const e of tr.effects) if (e.is(leaveScopes)) scopes = scopes.filter((s) => !e.value.includes(s.to));
    if (!tr.docChanged) return scopes;
    const caret = tr.startState.selection.main.head;
    let next: Scope[] = scopes.filter((s) => {
      let keep = true;
      tr.changes.iterChangedRanges((fromA, toA) => {
        const outside = fromA < s.from || toA > s.to;
        if (outside && (caret < s.from || caret > s.to || (toA >= s.from && fromA <= s.to))) keep = false;
      });
      return keep;
    });
    next = next.map((s) => ({ from: tr.changes.mapPos(s.from, -1), to: tr.changes.mapPos(s.to, 1) }));
    return [...next, ...insertedAnglePairs(tr)];
  },
});

/** Empty scopes between the `<>` pairs a typing transaction auto-inserted. */
function insertedAnglePairs(tr: Transaction): Scope[] {
  if (!tr.isUserEvent("input.type")) return [];
  const out: Scope[] = [];
  tr.changes.iterChanges((_fa, _ta, fromB, toB, inserted) => {
    if (toB - fromB !== 2 || inserted.toString() !== "<>") return;
    const inside = fromB + 1;
    if (tr.newSelection.ranges.some((r) => r.empty && r.head === inside)) out.push({ from: inside, to: inside });
  });
  return out;
}
/** The `<` pairing rule of the document's language, set by `smartAngleBrackets`. */
const angleRule = Facet.define<(state: EditorState, pos: number) => boolean>();

/**
 * Whether deleting the `<` before `gt` (a `>`) would leave `>` unmatched in its statement, as
 * IDEA's `TypedHandlerUtil.computeBracesBalance`: from the last `;`, `{` or `}` it counts `<` up
 * and `>` down, outside literals and `<<`, `<=`, `->`, `=>`, until a `;`, `{` or `}`.
 */
function unbalancedAngles(state: EditorState, gt: number): boolean {
  const code = (p: number) => !inLiteral(state, p + 1);
  let from = gt;
  while (from > 0 && !(/[;{}]/.test(state.sliceDoc(from - 1, from)) && code(from - 1))) from--;
  let balance = 0;
  for (let p = from; p < state.doc.length; p++) {
    const ch = state.sliceDoc(p, p + 1);
    if (p === gt - 1 || !/[<>;{}]/.test(ch) || (p !== gt && !code(p))) continue;
    if (ch !== "<" && ch !== ">") return false;
    // Neighbours as they are once that `<` is gone.
    const next = p + 1 === gt - 1 ? gt : p + 1;
    const prev = p - 1 === gt - 1 ? gt - 2 : p - 1;
    if (ch === "<") {
      if (/[<=]/.test(state.sliceDoc(next, next + 1))) p = next;
      else balance++;
    } else if (!/[-=]/.test(state.sliceDoc(prev, prev + 1)) && --balance < 0) return true;
  }
  return false;
}

/**
 * `closeBracketsKeymap`'s Backspace (`deleteBracketPair`), with `<` among the brackets while every
 * caret in a `<>` sits in a pair `smartAngleBrackets` inserted, or where the language pairs `<` and
 * its `>` has no other `<`, as IDEA's `JavaBackspaceHandler`.
 */
export const deletePairBackward: Command = (view) => {
  const { state } = view;
  const rule = state.facet(angleRule)[0];
  const scopes = state.field(angleScopes, false) ?? [];
  const inAngles = state.selection.ranges.filter((r) => r.empty && state.sliceDoc(r.head - 1, r.head + 1) === "<>");
  // A pair the editor inserted goes regardless of the balance, which its insertion never checked,
  // while its `angleScopes` record lives (typing `>` over it ends it).
  const pair = (head: number) =>
    scopes.some((s) => s.from === head && s.to === head) ||
    // An include's `<>` is never a comparison; preprocessor lines hold no `;` to stop the scan.
    includePosition(state, head - 1) ||
    (!inLiteral(state, head - 1) && rule!(state, head - 1) && unbalancedAngles(state, head));
  if (state.readOnly || !rule || !inAngles.length || !inAngles.every((r) => pair(r.head)))
    return deleteBracketPair(view);
  // Run it on a copy whose bracket list adds `<`; the real one also drives `<` pairing.
  const conf = state.languageDataAt<{ brackets?: string[] }>("closeBrackets", state.selection.main.head)[0];
  const brackets = [...(conf?.brackets ?? ["(", "[", "{", "'", '"']), "<"];
  const copy = EditorState.create({
    doc: state.doc,
    selection: state.selection,
    extensions: [
      EditorState.allowMultipleSelections.of(true),
      EditorState.languageData.of(() => [{ closeBrackets: { brackets } }]),
    ],
  });
  return deleteBracketPair({
    state: copy,
    dispatch: (tr) =>
      view.dispatch({
        changes: tr.changes,
        selection: tr.selection,
        scrollIntoView: true,
        userEvent: "delete.backward",
      }),
  });
};

/**
 * Smart Keys › Insert pair bracket, for `<`: pairs it where the language's
 * rule sees a type argument list start; typing `>` steps over the inserted
 * half and Backspace deletes an empty pair (Tab-out goes through `PAIRS`). No rule, no pairing.
 */
export function smartAngleBrackets(language: string | undefined): Extension {
  const isTypePosition = ANGLE_PAIR_RULES[language ?? ""];
  if (!isTypePosition) return [];
  return [
    angleScopes,
    angleRule.of(isTypePosition),
    EditorView.inputHandler.of((view, _from, _to, text) => {
      const { state } = view;
      if (state.readOnly || state.selection.ranges.some((r) => !r.empty)) return false;
      if (text === "<") {
        if (!state.selection.ranges.every((r) => !inLiteral(state, r.head) && isTypePosition(state, r.head)))
          return false;
        view.dispatch(
          state.changeByRange((r) => ({
            changes: { from: r.from, to: r.to, insert: "<>" },
            range: EditorSelection.cursor(r.from + 1),
          })),
          { scrollIntoView: true, userEvent: "input.type" },
        );
        return true;
      }
      if (text === ">") {
        const scopes = state.field(angleScopes, false) ?? [];
        if (
          !state.selection.ranges.every(
            (r) => state.sliceDoc(r.head, r.head + 1) === ">" && scopes.some((s) => s.to === r.head),
          )
        )
          return false;
        view.dispatch({
          selection: EditorSelection.create(
            state.selection.ranges.map((r) => EditorSelection.cursor(r.head + 1)),
            state.selection.mainIndex,
          ),
          effects: leaveScopes.of(state.selection.ranges.map((r) => r.head)),
          scrollIntoView: true,
          userEvent: "input.type",
        });
        return true;
      }
      return false;
    }),
  ];
}

/** Languages that join string literals with `+`. */
const PLUS_CONCAT_LANGS = new Set([
  "java",
  "csharp",
  "kotlin",
  "groovy",
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
]);

/** The one-line string literal around `pos` (parse tree, else the highlighted literals). */
function stringLiteralAt(state: EditorState, pos: number): { from: number; to: number } | null {
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent)
    if (/^(StringLiteral|String)$/.test(n.name)) return { from: n.from, to: n.to };
  const lit = lineLiteralAt(state, pos);
  return lit?.kind === "string" ? lit : null;
}

type SplitKind = "bare" | "parenthesized" | null;

/** JavaScript nodes that take a string only as it is: a module path, a type, a JSX attribute. */
const LITERAL_ONLY =
  /^(Import(Declaration|Group)|ExportGroup|DynamicImport|LiteralType|PropertyType|MethodType|JSXAttribute)$/;
/** JavaScript nodes where a string is a name or a module path, unless it follows one of `VALUE_AFTER`. */
const NAMED_BY_STRING = /^(Property|PropertyDeclaration|PatternProperty|MethodDeclaration|ExportDeclaration)$/;
const VALUE_AFTER = new Set([":", "Equals", "[", "Spread", "default"]);
/** JavaScript nodes whose operator binds tighter than `+`, or may do so (`"3" * n`, `typeof "ab"`). */
const TIGHT_PARENT = /^((Member|Call|New|TaggedTemplate|Postfix|Binary|Unary|Await)Expression|PrefixCast)$/;
/** Code before a string that is a statement of its own: a directive, `declare module "…"`, import attributes. */
const STRING_STATEMENT = /(^|[;{}]|\bmodule)\s*$|^\s*(import|export)\b/;
/** An attribute of a JSX tag that isn't closed yet: `<Foo<T> name=`. */
const OPEN_TAG_ATTRIBUTE = /<[A-Za-z][\w$.]*(<[^<>]*>)?\s[^<>;]*[\w$:-]=$/;
/** Statements that a `(` on the next line would continue. */
const ENDS_IN_EXPRESSION = /^((Expression|Return|Throw)Statement|(Variable|Export)Declaration)$/;
/** How far past a string to parse for what binds to it. */
const LOOKAHEAD = 1000;

function beforeComments(node: SyntaxNode | null): SyntaxNode | null {
  while (node && /Comment$/.test(node.name)) node = node.prevSibling;
  return node;
}

/** How the JavaScript string `lit` splits into `"a" + "b"`; null where only a literal may stand. */
function jsSplitKind(state: EditorState, lit: { from: number; to: number }, language: string): SplitKind {
  const end = Math.min(lit.to + LOOKAHEAD, state.doc.length);
  const tree = ensureSyntaxTree(state, end, 50) ?? syntaxTree(state);
  let node: SyntaxNode = tree.resolveInner(lit.from, 1);
  while (node.parent && node.to < lit.to) node = node.parent;
  const parent = node.parent;
  // Quoted text of a template literal, or of a language in one (`html`), is not a string.
  let top: SyntaxNode = node;
  while (top.parent && !top.type.isTop) top = top.parent;
  // In code that doesn't parse, a string may be read as an attribute value outside a tag.
  if (!parent || !/^(String|JSXAttributeValue)$/.test(node.name) || !/^(Script|SingleExpression)$/.test(top.name))
    return null;
  const prev = beforeComments(node.prevSibling)?.name ?? "";
  const before = state.sliceDoc(state.doc.lineAt(lit.from).from, lit.from);
  if (LITERAL_ONLY.test(parent.name)) return null;
  if (NAMED_BY_STRING.test(parent.name)) return VALUE_AFTER.has(prev) ? "bare" : null;
  if (parent.name === "ExpressionStatement" && STRING_STATEMENT.test(before)) return null;
  // Markup without a closing tag yet, or with type arguments, may parse as plain code.
  if (language.endsWith("react") && OPEN_TAG_ATTRIBUTE.test(state.sliceDoc(Math.max(0, lit.from - 500), lit.from)))
    return null;
  if (!TIGHT_PARENT.test(parent.name) || (parent.name === "MemberExpression" && prev === "[")) return "bare";
  if (parent.name === "BinaryExpression") {
    const op = parent.getChild("ArithOp");
    if (op ? state.sliceDoc(op.from, op.to) === "+" : (parent.getChild("CompareOp") ?? parent.getChild("LogicOp")))
      return "bare";
  }
  // `(` at the start of a statement would call the line above when that one doesn't end with `;`.
  let start: SyntaxNode = parent;
  while (start.parent?.from === lit.from) start = start.parent;
  const above = start.name === "ExpressionStatement" ? beforeComments(start.prevSibling) : null;
  if (above && ENDS_IN_EXPRESSION.test(above.name) && state.sliceDoc(above.to - 1, above.to) !== ";") return null;
  return "parenthesized";
}

/** What follows a string and binds tighter than `+`: member access, indexing, `!!`, `*`, `as`. */
const TIGHT_SUFFIX = /^(\s*(\?\.|\.(?!\.)|::)|[ \t]*(\[|!(?!=)|\*|as\b))/;

/** Whether the string literal splits into `"a" + "b"`, and if so whether that needs parentheses. */
function splitKind(state: EditorState, lit: { from: number; to: number }, language: string): SplitKind {
  if (/^(java|type)script/.test(language)) return jsSplitKind(state, lit, language);
  // A Groovy method named by a string, as in Spock: `def "adds numbers"() {`.
  const before = state.sliceDoc(state.doc.lineAt(lit.from).from, lit.from);
  if (language === "groovy" && /\b(def|void)\s+$/.test(before)) return null;
  // Text between two interpolations that has quotes at both ends: `<a href="$url" title="$title">`.
  if (/(\}|\$\w+)$/.test(before) || /[${]/.test(state.sliceDoc(lit.to, lit.to + 1))) return null;
  if (!TIGHT_SUFFIX.test(state.sliceDoc(lit.to, lit.to + 200))) return "bare";
  // `println ("a" + "b") * 20` would pass Groovy's println only what is in the parentheses.
  const command =
    language === "groovy" && /\w\s+$/.test(before) && !/\b(return|assert|in|case|throw|else|do|yield)\s+$/.test(before);
  return command ? null : "parenthesized";
}

/**
 * Enter inside a string literal splits it into two joined with `+` (`"hello" +` / `"world"`),
 * keeping the value, as in IDEA: in parentheses before a member access (`"ab".length()`), and not
 * at all where only a literal may stand (an import path, a JSX attribute). In other languages a
 * quoted or raw string gets a bare line break (`bareNewlineInString`); text blocks and template
 * literals get the usual newline.
 */
export function enterInStringLiteral(language: string): Command {
  return (view) => {
    if (!PLUS_CONCAT_LANGS.has(language)) return bareNewlineInString(view, language);
    const { state } = view;
    const sel = state.selection.main;
    if (!sel.empty || state.selection.ranges.length > 1) return false;
    const pos = sel.head;
    const handled = language === "csharp" ? enterInCSharpString(view, pos) : null;
    if (handled !== null) return handled;
    const lit = stringLiteralAt(state, pos);
    // A substitution cuts a raw string into pieces, which need not start with its `"""`.
    if (!lit || syntaxTree(state).resolveInner(pos, -1).name === "stringRaw") return false;
    const text = state.sliceDoc(lit.from, lit.to);
    const quote = text[0];
    const singleQuoted = quote === "'" && language !== "java" && language !== "csharp" && language !== "kotlin";
    if (!(quote === '"' || singleQuoted) || text.startsWith('"""')) return false;
    // Strictly between the quotes of a literal on one line, and not inside an escape.
    if (pos <= lit.from || pos >= lit.to || !text.endsWith(quote) || text.length < 2) return false;
    if (state.doc.lineAt(lit.from).number !== state.doc.lineAt(lit.to).number) return false;
    const before = state.sliceDoc(lit.from + 1, pos);
    if (/(^|[^\\])(\\\\)*\\$/.test(before)) return false;
    const kind = splitKind(state, lit, language);
    if (!kind) return false;
    // The continuation indent: two levels in the JVM languages and C#, one in JavaScript (IDEA's defaults).
    const unit = indentString(state, getIndentUnit(state));
    const base = /^\s*/.exec(state.doc.lineAt(pos).text)![0];
    const indent = base + (language.startsWith("javascript") || language.startsWith("typescript") ? unit : unit + unit);
    // Kotlin's `$$"…"`: without its `$$` the second half would read `$name` as a substitution.
    const line = state.doc.lineAt(lit.from);
    const prefix = language === "kotlin" ? /\$*$/.exec(line.text.slice(0, lit.from - line.from))![0] : "";
    const insert = `${quote} +${state.lineBreak}${indent}${prefix}${quote}`;
    const parens = kind === "parenthesized";
    view.dispatch({
      changes: [
        { from: lit.from - prefix.length, insert: parens ? "(" : "" },
        { from: pos, insert },
        { from: lit.to, insert: parens ? ")" : "" },
      ],
      selection: { anchor: pos + insert.length + (parens ? 1 : 0) },
      scrollIntoView: true,
      userEvent: "input",
    });
    return true;
  };
}

/** What follows a C# string and binds tighter than `+`, after any comments: member access, indexing, `!`, `switch`. */
const CSHARP_TIGHT_SUFFIX = /^(?:\s|\/\/.*(?:\n|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)*(?:\?\.|\.(?!\.)|\??\[|!(?!=)|switch\b)/;

/**
 * Enter inside a C# `$"…"` splits it into two interpolated strings joined with `+`, and inside a
 * verbatim string inserts the line break alone. `null` for the other strings and for code.
 */
function enterInCSharpString(view: EditorView, pos: number): boolean | null {
  const { state } = view;
  const lit = csharpStringAt(state.doc.toString(), pos);
  if (!lit) return null;
  if (lit.open.includes("@")) {
    if (!lit.between) return false;
    view.dispatch(state.replaceSelection(state.lineBreak), { scrollIntoView: true, userEvent: "input" });
    return true;
  }
  if (lit.open !== '$"') return null;
  if (!lit.between || lit.to === null) return false;
  const unit = indentString(state, getIndentUnit(state));
  const base = /^\s*/.exec(state.doc.lineAt(pos).text)![0];
  const cast = /\)\s*$/.test(state.sliceDoc(Math.max(0, lit.from - 100), lit.from));
  const parens = cast || CSHARP_TIGHT_SUFFIX.test(state.sliceDoc(lit.to, lit.to + 1000));
  const changes = state.changes([
    { from: lit.from, insert: parens ? "(" : "" },
    { from: pos, insert: `" +${state.lineBreak}${base}${unit}${unit}$"` },
    { from: lit.to, insert: parens ? ")" : "" },
  ]);
  view.dispatch({
    changes,
    selection: { anchor: changes.mapPos(pos, 1) },
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

/**
 * Literals that span lines by design, whose indentation is stripped or is layout: text blocks and
 * triple-quoted strings. Template literals (`` ` ``, except Go's raw strings) are left alone too.
 */
const LAYOUT_LITERAL = /^([A-Za-z_]*|\$+)("""|''')/;

/**
 * Enter strictly inside a `"…"` / `'…'` string or a raw string (`r#"…"#`, C# and F# `@"…"`, Go `` `…` ``)
 * inserts the line break alone: the line's indentation would become part of the value. After a
 * `\` (a line continuation in a quoted string) the usual indentation applies.
 */
function bareNewlineInString(view: EditorView, language: string): boolean {
  const { state } = view;
  for (const r of state.selection.ranges) {
    if (!r.empty) return false;
    const lit = literalAt(state, r.head);
    if (!lit || lit.kind !== "string" || r.head <= lit.from || r.head >= lit.to) return false;
    const open = state.sliceDoc(lit.from, Math.min(lit.to, lit.from + 8));
    const backtick = open.startsWith("`");
    if (LAYOUT_LITERAL.test(open) || (backtick && language !== "go")) return false;
    const quoted = /^([A-Za-z_]*#*|\$)["']/.exec(open)?.[0] ?? null;
    const verbatim = /^(@\$?|\$@)"/.test(open);
    if (quoted === null && !backtick && !verbatim) return false;
    const raw = backtick || verbatim || (quoted !== null && /r/i.test(quoted) && language !== "python");
    if (!raw && /(^|[^\\])(\\\\)*\\$/.test(state.sliceDoc(lit.from, r.head))) return false;
  }
  view.dispatch(
    state.changeByRange((r) => ({
      changes: { from: r.head, insert: state.lineBreak },
      range: EditorSelection.cursor(r.head + state.lineBreak.length),
    })),
    { scrollIntoView: true, userEvent: "input" },
  );
  return true;
}

// --- semicolon at statement end --------------------------------------------------------------

/** The paren group opens a control statement head, where `;` separates parts (`for`) or no `;` belongs. */
const CONTROL_HEAD = /\b(for|foreach|if|while|switch|catch|synchronized|try|using|lock|fixed|when)\s*$/;
/** `} while (…)` closes a do-while, which does end with `;`. */
const DO_WHILE_TAIL = /^\s*}\s*while\s*$/;
/** Comment continuation lines, preprocessor directives, annotations and attributes. */
const NOT_A_STATEMENT_LINE = /^\s*(\*|\/\/|\/\*|#|@|\[)/;
/** Syntax nodes around the `(` that make the group a parameter list or an annotation, not a call. */
const NOT_A_CALL = /Param|Annotation|Attribute|Decorator/;
const LITERAL = /string|comment|template|textblock|char|rune/i;
/** The next line goes on with the expression (a chained call, an operator), so the statement doesn't end here. */
const CONTINUES = /^\s*(\.|\?|:|&&|\|\||\+(?!\+)|-(?!-)|\*(?!\/)|\/(?![/*])|%|=|,)/;

/**
 * Where a `;` typed at `pos` goes to end the statement, as in IDEA's
 * `editor.move.semicolon.after.paren`: right after the last `)` when nothing
 * but closing parentheses and whitespace follow the caret on its line. `null`
 * (a plain `;`) in literals and comments, for / try / control heads,
 * declarations and annotations, and when the statement goes on below.
 */
function semicolonTarget(state: EditorState, pos: number): number | null {
  const line = state.doc.lineAt(pos);
  const before = line.text.slice(0, pos - line.from);
  const rest = line.text.slice(pos - line.from);
  if (!/^[\s)]*\)[\s)]*$/.test(rest)) return null;
  if (codeEnd(before, lineCommentToken(state, line.from)) !== before.length) return null;
  const tree = syntaxTree(state);
  for (let n: SyntaxNode | null = tree.resolveInner(pos, -1); n; n = n.parent)
    if (n.from < pos && pos < n.to && LITERAL.test(n.name)) return null;

  const target = pos + rest.lastIndexOf(")") + 1;
  const match = matchBrackets(state, target, -1);
  if (!match?.matched || !match.end) return null;
  const open = match.end.from;
  const head = state.sliceDoc(state.doc.lineAt(open).from, open);
  if (CONTROL_HEAD.test(head) && !DO_WHILE_TAIL.test(head)) return null;
  if (NOT_A_STATEMENT_LINE.test(head)) return null;
  let n: SyntaxNode | null = tree.resolveInner(open, 1);
  for (let depth = 0; n && depth < 3; n = n.parent, depth++) if (NOT_A_CALL.test(n.name)) return null;

  for (let no = line.number + 1; no <= state.doc.lines; no++) {
    const next = state.doc.line(no).text;
    if (!next.trim()) continue;
    if (CONTINUES.test(next)) return null;
    break;
  }
  return target;
}

/**
 * Settings › Smart Keys › "Move ';' typed before ')' to the end of the
 * statement": `foo(bar|)` + `;` → `foo(bar);|`, in languages that end
 * statements with `;`. When any caret doesn't qualify, every caret types a plain `;`.
 */
export function semicolonAtStatementEnd(language: string | undefined): Extension {
  if (!SEMICOLON_LANGS.has(language ?? "")) return [];
  return EditorView.inputHandler.of((view, _from, _to, text) => {
    const { state } = view;
    if (text !== ";" || state.readOnly || state.selection.ranges.some((r) => !r.empty)) return false;
    const targets = state.selection.ranges.map((r) => semicolonTarget(state, r.head));
    if (targets.some((t) => t === null) || new Set(targets).size !== targets.length) return false;
    view.dispatch(
      state.changeByRange((r) => {
        const at = semicolonTarget(state, r.head)!;
        return { changes: { from: at, insert: ";" }, range: EditorSelection.cursor(at + 1) };
      }),
      { scrollIntoView: true, userEvent: "input.type" },
    );
    return true;
  });
}

/** Whether the line before `pos` leaves a `"` or backtick string open. */
function insideQuotes(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  let open: string | null = null;
  const text = line.text.slice(0, pos - line.from);
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (open) {
      if (c === "\\") i++;
      else if (c === open) open = null;
    } else if (c === '"' || c === "`" || c === "'") open = c;
  }
  return open !== null;
}

/** Languages whose string templates write `${expression}`. */
const TEMPLATE_BRACE_LANGS = new Set([
  "kotlin",
  "groovy",
  "dart",
  "scala",
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
]);

/**
 * `{` typed right after `$` in a string pairs into `${|}` (the closing quote right after it
 * keeps `closeBrackets()` from pairing it), as IDEA does for Kotlin and JavaScript templates.
 */
export function templateBrace(language: string): Extension {
  return EditorView.inputHandler.of((view, from, to, text) => {
    if (text !== "{" || from !== to || view.state.readOnly || !TEMPLATE_BRACE_LANGS.has(language)) return false;
    const { state } = view;
    if (state.sliceDoc(from - 1, from) !== "$" || state.sliceDoc(from, from + 1) === "}") return false;
    const lit = literalAt(state, from - 1);
    if (lit?.kind !== "string" || !insideQuotes(state, from)) return false;
    // `\${` in a JavaScript template is literal text, not an expression.
    const js = language.startsWith("javascript") || language.startsWith("typescript");
    if (js && /(^|[^\\])(\\\\)*\\$/.test(state.sliceDoc(lit.from, from - 1))) return false;
    view.dispatch({ changes: { from, insert: "{}" }, selection: { anchor: from + 1 }, userEvent: "input.type" });
    return true;
  });
}

/** The document's language when `{` pairs in its format strings. */
const placeholderLanguage = Facet.define<string, string>({ combine: (values) => values[0] ?? "" });

/** Whether the string open at `pos` takes `{placeholders}`: an f-string, a C# `$"…"`, a string in a Rust macro. */
function takesPlaceholders(state: EditorState, pos: number, language: string): boolean {
  if (language === "csharp") return csharpStringAt(state.doc.toString(), pos)?.open.includes("$") ?? false;
  const holder = language === "rust" ? "MacroInvocation" : language === "python" ? "FormatString" : null;
  if (!holder || literalAt(state, pos - 1)?.kind !== "string" || !insideQuotes(state, pos)) return false;
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent)
    if (n.name === holder) return true;
  return false;
}

/**
 * Whether `{` typed at `pos` pairs although a quote follows, which keeps `closeBrackets()` from
 * pairing it: in an empty format string, or at the end of one.
 */
export function pairsPlaceholder(state: EditorState, pos: number): boolean {
  return /["']/.test(state.sliceDoc(pos, pos + 1)) && takesPlaceholders(state, pos, state.facet(placeholderLanguage));
}

export function placeholderBrace(language: string): Extension {
  return [
    placeholderLanguage.of(language),
    EditorView.inputHandler.of((view, _from, _to, text) => {
      const { state } = view;
      if (text !== "{" || state.readOnly) return false;
      if (!state.selection.ranges.every((r) => r.empty && pairsPlaceholder(state, r.head))) return false;
      view.dispatch(
        state.changeByRange((r) => ({
          changes: { from: r.head, insert: "{}" },
          range: EditorSelection.cursor(r.head + 1),
        })),
        { userEvent: "input.type", scrollIntoView: true },
      );
      return true;
    }),
  ];
}

/**
 * Rust: a `'` where a lifetime goes (`<'a>`, `&'a`, `T: 'a`, `+ 'static`, `<'a, 'b>`) stays single;
 * elsewhere it opens a char literal and pairs as usual.
 */
export const rustLifetimeQuote = EditorView.inputHandler.of((view, from, to, text) => {
  if (text !== "'" || from !== to || view.state.readOnly) return false;
  const line = view.state.doc.lineAt(from);
  // Earlier lifetimes on the line are no quotes to count around.
  const before = line.text.slice(0, from - line.from).replace(/'[A-Za-z_]\w*\b(?!')/g, "");
  const prev = before.trimEnd().slice(-1);
  const inAngles = countOutsideStrings(before, "<") > countOutsideStrings(before, ">");
  const lifetime = prev === "<" || prev === "&" || prev === "+" || (inAngles && (prev === "," || prev === ":"));
  if (!lifetime) return false;
  view.dispatch({ changes: { from, insert: "'" }, selection: { anchor: from + 1 }, userEvent: "input.type" });
  return true;
});

// --- LaTeX math delimiters -------------------------------------------------------------------

/** Styles of LaTeX tokens whose body LaTeX reads as text: comments, verbatim and URLs. */
const LATEX_RAW_TOKENS: Record<string, true> = { comment: true, monospace: true, link: true };

/** Whether LaTeX takes the text at `pos` literally: comment, verbatim body, inline verb or URL. */
function latexRawAt(state: EditorState, pos: number): boolean {
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, pos + 1), 50) ?? syntaxTree(state);
  for (let node: SyntaxNode | null = tree.resolveInner(Math.max(0, pos - 1), -1); node; node = node.parent)
    if (LATEX_RAW_TOKENS[node.type.name]) return true;
  return false;
}

/** Consecutive backslashes ending right before `pos`; an odd count escapes the next character. */
function backslashesBefore(state: EditorState, pos: number): number {
  let count = 0;
  while (pos - count > 0 && state.sliceDoc(pos - count - 1, pos - count) === "\\") count++;
  return count;
}

/** `$/\(` and `\[` pairing switch on the Smart Keys "Insert pair quote" / "Insert pair bracket" options. */
export interface LatexPairsOptions {
  quotes: boolean;
  brackets: boolean;
}

/** Typing the math delimiters of LaTeX: `$`, `\(` and `\[`. */
export function latexSmartPairs(options: LatexPairsOptions): Extension[] {
  if (!options.quotes && !options.brackets) return [];
  const input = Prec.highest(
    EditorView.inputHandler.of((view, from, to, text) => {
      const { state } = view;
      const { main } = state.selection;
      if (state.readOnly || view.composing || view.compositionStarted || view.dom.matches(VIM_COMMAND_MODE))
        return false;
      if (from !== main.from || to !== main.to) return false;
      if (text === "$") return options.quotes && latexDollar(view);
      if ((text === "(" || text === "[") && options.brackets) return latexOpener(view, text);
      if ((text === ")" || text === "]") && options.brackets) return latexCloser(view, text === ")" ? "\\)" : "\\]");
      return false;
    }),
  );
  const backspace = Prec.highest(
    keymap.of([
      {
        key: "Backspace",
        run: (view) => latexPairBackspace(view, options),
      },
    ]),
  );
  return [input, backspace];
}

/** Whether an unescaped `$` earlier on the line still waits for its closing one. */
function latexMathOpen(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  let open = false;
  for (let i = line.from; i < pos; i++) {
    const ch = line.text[i - line.from];
    if (ch === "\\") i++;
    else if (ch === "$") open = !open;
  }
  return open;
}

/** `$`: wraps a selection, steps over a `$` or pairs `$…$` where LaTeX reads math. */
function latexDollar(view: EditorView): boolean {
  const { state } = view;
  const { ranges } = state.selection;
  if (ranges.some((r) => latexRawAt(state, r.from) || backslashesBefore(state, r.from) % 2 === 1)) return false;
  const transaction = state.changeByRange((range) => {
    if (!range.empty) {
      return {
        changes: [
          { from: range.from, insert: "$" },
          { from: range.to, insert: "$" },
        ],
        range: EditorSelection.range(range.anchor + 1, range.head + 1),
      };
    }
    const next = state.sliceDoc(range.head, range.head + 1);
    // Over the closing `$`, so typing `$$` leaves `$$`.
    if (next === "$")
      return {
        changes: { from: range.head, to: range.head + 1, insert: "$" },
        range: EditorSelection.cursor(range.head + 1),
      };
    // Before text it opens math that is there already; after an unclosed `$` it closes it.
    const pair = (!next || /[\s)\]}]/.test(next)) && !latexMathOpen(state, range.head);
    return {
      changes: { from: range.head, insert: pair ? "$$" : "$" },
      range: EditorSelection.cursor(range.head + 1),
    };
  });
  view.dispatch(state.update(transaction, { scrollIntoView: true, userEvent: "input.type" }));
  return true;
}

/** `\(` / `\[`: types `(` or `[` right after a command backslash, closing with `\)` / `\]`. */
function latexOpener(view: EditorView, typed: "(" | "["): boolean {
  const { state } = view;
  const { ranges } = state.selection;
  if (
    !ranges.every(
      (range) =>
        range.empty &&
        state.sliceDoc(range.head - 1, range.head) === "\\" &&
        backslashesBefore(state, range.head) % 2 === 1 &&
        !latexRawAt(state, range.head - 1),
    )
  )
    return false;
  const closer = typed === "(" ? "\\)" : "\\]";
  const transaction = state.changeByRange((range) => ({
    changes: { from: range.head, insert: typed + closer },
    range: EditorSelection.cursor(range.head + 1),
  }));
  view.dispatch(state.update(transaction, { scrollIntoView: true, userEvent: "input.type" }));
  return true;
}

/** Typing `\)` / `\]` by hand steps over the closer the opener inserted instead of doubling it. */
function latexCloser(view: EditorView, closer: string): boolean {
  const { state } = view;
  const { ranges } = state.selection;
  if (
    !ranges.every(
      (range) =>
        range.empty &&
        state.sliceDoc(range.head - 1, range.head) === "\\" &&
        state.sliceDoc(range.head, range.head + 2) === closer,
    )
  )
    return false;
  const transaction = state.changeByRange((range) => ({
    // The backslash typed just now goes; the caret lands after the closer.
    changes: { from: range.head - 1, to: range.head, insert: "" },
    range: EditorSelection.cursor(range.head + 1),
  }));
  view.dispatch(state.update(transaction, { scrollIntoView: true, userEvent: "input.type" }));
  return true;
}

/** The pair around `head` that Backspace deletes as one change, or null. */
function latexPairDeletion(
  state: EditorState,
  head: number,
  options: LatexPairsOptions,
): { from: number; to: number } | null {
  if (options.quotes && state.sliceDoc(head - 1, head) === "$" && state.sliceDoc(head, head + 1) === "$")
    return { from: head - 1, to: head + 1 };
  if (options.brackets) {
    const before = state.sliceDoc(head - 2, head);
    const after = state.sliceDoc(head, head + 2);
    if ((before === "\\(" && after === "\\)") || (before === "\\[" && after === "\\]"))
      return { from: head - 2, to: head + 2 };
  }
  return null;
}

/** Backspace between `$…$`, `\(…\)` or `\[…\]` deletes both delimiters. */
function latexPairBackspace(view: EditorView, options: LatexPairsOptions): boolean {
  const { state } = view;
  if (state.readOnly || state.selection.ranges.some((range) => !range.empty)) return false;
  if (state.selection.ranges.some((range) => !latexPairDeletion(state, range.head, options))) return false;
  const transaction = state.changeByRange((range) => {
    const deletion = latexPairDeletion(state, range.head, options)!;
    return {
      changes: { from: deletion.from, to: deletion.to, insert: "" },
      range: EditorSelection.cursor(deletion.from),
    };
  });
  view.dispatch(state.update(transaction, { scrollIntoView: true, userEvent: "delete.backward" }));
  return true;
}
