/**
 * `language=` comments (`languageComments.ts`) in Kotlin. Its mode is a tokenizer without expression
 * nodes to mount a nested parse on, and the backend's highlights cover the strings anyway, so the
 * literal after the comment is found in the text and its colours are marks above both.
 */
import { highlightingFor, LanguageDescription, syntaxTree, type Language } from "@codemirror/language";
import { EditorState, Prec, StateEffect, type Extension, type Range as MarkRange } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import { highlightTree } from "@lezer/highlight";
import {
  commentMode,
  languageIdCompletion,
  LANGUAGE_IDS,
  type CommentedString,
  type LanguageResolver,
} from "./languageComments";

type Range = { from: number; to: number };

const COMMENT = /\/[/*][ \t]*language[ \t]*=[ \t]*([\w.+#-]+)/g;
const SPACE = /\s*/y;
const WORD = /[\p{L}\p{N}_]+/uy;
const CHAR = /'(?:\\.|[^\\'\n])+'/y;
const QUOTED_NAME = /`[^`\n]+`/y;
const MEMBER = /\?\.|::|!!|\./y;
const TRAILING_LAMBDA = /[ \t]+(?=\{)/y;
const OPENING_QUOTE = /\$*"/y;
/** What follows the `$` of a substitution: `${…}`, `$name`, `` $`name` ``. */
const SUBSTITUTION = /\{|[\p{L}_][\p{L}\p{N}_]*|`[^`\n]+`/uy;
const ANNOTATION = /@(?:[a-z]+:)?(?:(?=\[)|[\p{L}\p{N}_.]+)/uy;
/** Declarations and statements that are not a string's own. */
const NOT_TARGET =
  /(?:(?:public|private|protected|internal|open|abstract|final|sealed|data|inner|enum|annotation|value|inline|external|override|suspend|operator|infix|tailrec|expect|actual|companion|fun)\s+)*(?:fun|class|interface|object|typealias|import|package|constructor|init|if|for|while|do|when|try)\b/y;
const IF = /if\b/y;
/** A line ending like this goes on after the line break… */
const OPEN_END = /(?:[=*/%&|:.,]|->|[^+]\+|[^-]-|\b(?:in|is|as|by|else))$/;
/** …and so does one followed by a line starting like this. */
const CONTINUATION = /\s*(?:\??\.|\?:|&&|\|\||=(?!=)|:(?!:)|(?:as|else)\b)/y;

/** The end of `pattern` (sticky) at `at`, or `at` when it doesn't match there. */
function skip(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : at;
}

/** The end of the comment at `at`, or `at`. Block comments nest. */
function skipComment(text: string, at: number): number {
  if (text.startsWith("//", at)) {
    const end = text.indexOf("\n", at);
    return end < 0 ? text.length : end;
  }
  if (!text.startsWith("/*", at)) return at;
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text.startsWith("/*", i)) depth++;
    else if (text.startsWith("*/", i)) depth--;
    else continue;
    i++;
    if (depth === 0) return i + 1;
  }
  return text.length;
}

/** Skips whitespace, line breaks and comments. */
function skipBlank(text: string, at: number): number {
  for (let i = at; ;) {
    const next = skipComment(text, skip(SPACE, text, i));
    if (next === i) return i;
    i = next;
  }
}

interface Literal {
  end: number;
  /** Its text without quotes, escapes and substitutions. */
  content: Range[];
  substitutions: Range[];
}

/** The string literal at `at`. */
function readString(text: string, at: number): Literal | null {
  const quote = skip(OPENING_QUOTE, text, at) - 1;
  if (quote < at) return null;
  // `$$"…"`: a substitution takes as many `$` as stand before the quote.
  const dollars = Math.max(1, quote - at);
  const raw = text.startsWith('"""', quote);
  const content: Range[] = [];
  const substitutions: Range[] = [];
  let start = quote + (raw ? 3 : 1);
  const push = (to: number) => {
    if (to > start) content.push({ from: start, to });
  };
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (raw ? text.startsWith('"""', i) : ch === '"' || ch === "\n") {
      // Quotes before the last three belong to the text: `""""a""""`.
      if (raw) while (text[i + 3] === '"') i++;
      push(i);
      return { end: raw ? i + 3 : ch === '"' ? i + 1 : i, content, substitutions };
    }
    if (ch === "\\" && !raw) {
      push(i);
      start = i = Math.min(text.length, i + (text[i + 1] === "u" ? 6 : text[i + 1] === "\n" ? 1 : 2));
    } else if (ch === "$") {
      let name = i;
      while (text[name] === "$") name++;
      const end = name - i >= dollars ? skip(SUBSTITUTION, text, name) : name;
      if (end > name) {
        push(name - dollars);
        start = i = text[name] === "{" ? skipBrackets(text, name) : end;
        substitutions.push({ from: name - dollars, to: i });
      } else i = name;
    } else i++;
  }
  push(text.length);
  return { end: text.length, content, substitutions };
}

/** The end of a token whose text is not code: a comment, string, character or quoted name; or `at`. */
function skipOpaque(text: string, at: number): number {
  if (!"/\"$'`".includes(text[at]!)) return at;
  const end = skipComment(text, at);
  if (end > at) return end;
  return readString(text, at)?.end ?? skip(QUOTED_NAME, text, skip(CHAR, text, at));
}

/** The end of the bracketed code opening at `at`. */
function skipBrackets(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length;) {
    const end = skipOpaque(text, i);
    if (end > i) {
      i = end;
      continue;
    }
    if ("([{".includes(text[i]!)) depth++;
    else if (")]}".includes(text[i]!) && --depth === 0) return i + 1;
    i++;
  }
  return text.length;
}

/** The end of the type arguments `<…>` at `at`, or `at` when the `<` there compares. */
function skipTypeArguments(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "<") depth++;
    else if (ch === ">" && text[i - 1] !== "-") depth--;
    else if (!/[\p{L}\p{N}_\s.,?*()>-]/u.test(ch)) return at;
    if (depth === 0) return i > at ? i + 1 : at;
  }
  return at;
}

/** The end of a name, call or literal between two `+`, or `at`. */
function skipOperand(text: string, at: number): number {
  for (let i = at; ;) {
    let end = "([{".includes(text[i] ?? " ") ? skipBrackets(text, i) : skip(WORD, text, i);
    if (end === i) end = skip(MEMBER, text, i);
    if (end === i) end = skip(CHAR, text, skip(QUOTED_NAME, text, i));
    if (end === i && i > at) end = Math.max(skipTypeArguments(text, i), skip(TRAILING_LAMBDA, text, i));
    if (end === i) return i;
    i = end;
  }
}

/** String literals joined with `+`. */
interface Joined {
  /** The starts of the literals. */
  starts: number[];
  /** Their text, in order. */
  ranges: Range[];
}

/** The literal at `at` and those joined to it with `+`. */
function joined(text: string, at: number, inBrackets: boolean): Joined {
  const out: Joined = { starts: [], ranges: [] };
  let i = at;
  for (;;) {
    const literal = readString(text, i);
    if (literal) {
      out.starts.push(i);
      out.ranges.push(...literal.content);
    }
    i = literal?.end ?? skipOperand(text, i);
    // `+` on a new line starts a statement of its own, except inside brackets.
    const plus = skipBlank(text, i);
    if (text[plus] !== "+" || (!inBrackets && text.slice(i, plus).includes("\n"))) return out;
    i = skipBlank(text, plus + 1);
  }
}

/**
 * The first string literal, with those joined to it, of the declaration, statement or argument at `from`, which is
 * inside `(` or `[` (`inBrackets`), and where a value and not a statement is expected (`value`).
 */
function fragmentAfter(text: string, from: number, inBrackets: boolean, value: boolean): Joined | null {
  let i = skip(SPACE, text, from);
  for (let end; (end = skip(ANNOTATION, text, i)) > i; i = skipBlank(text, end))
    while (text[end] === "[" || text[end] === "(") end = skipBrackets(text, end);
  if (skip(NOT_TARGET, text, i) > i && !(value && skip(IF, text, i) > i)) return null;
  let depth = 0;
  /** The end of the code read so far, and its last word. */
  let last = i;
  let word = "";
  /** The code read so far ends with the condition of an `if`: its value may be on the next line. */
  let condition = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (readString(text, i)) return joined(text, i, inBrackets || depth > 0);
    let end = skipComment(text, i);
    if (end > i || /\s/.test(ch)) {
      if (
        ch === "\n" &&
        !inBrackets &&
        depth === 0 &&
        !condition &&
        !OPEN_END.test(text.slice(Math.max(0, last - 5), last))
      )
        if (skip(CONTINUATION, text, i) === i) return null;
      i = Math.max(end, i + 1);
      continue;
    }
    if (ch === "}" || ch === ";" || (depth === 0 && ",)]".includes(ch))) return null;
    end = skip(WORD, text, i);
    condition = ch === "(" && word === "if";
    if (end > i) word = text.slice(i, end);
    else {
      // Not the string's: a lambda or body, an index, the condition of an `if` or `when` expression.
      if (ch === "{" || ch === "[" || condition || (ch === "(" && word === "when")) end = skipBrackets(text, i);
      else if (ch === "<" && word) end = Math.max(i + 1, skipTypeArguments(text, i));
      else {
        if (ch === "(") depth++;
        if (ch === ")") depth--;
        end = Math.max(i + 1, skipOpaque(text, i));
      }
      word = "";
    }
    last = i = end;
  }
  return null;
}

export interface KotlinFragment {
  id: string;
  /** The embedded text in the document, in order. */
  ranges: Range[];
}

/** Reads the code of `text` from its start, to one position after another; `token` gets the start of each token. */
function codeReader(text: string, token?: (at: number, inBrackets: boolean) => void) {
  /** The brackets open at `at`, and the end of the code before it. */
  const open: string[] = [];
  let at = 0;
  let last = 0;
  const inBrackets = () => /[([]/.test(open.at(-1) ?? "");
  return (to: number) => {
    while (at < to) {
      token?.(at, inBrackets());
      const ch = text[at]!;
      if ("([{".includes(ch)) open.push(ch);
      else if (")]}".includes(ch)) open.pop();
      const comment = skipComment(text, at);
      const end = Math.max(comment, skipOpaque(text, at), at + 1);
      if (comment === at && !/\s/.test(ch)) last = end;
      at = end;
    }
    /** Not in a string or comment. */
    const code = at === to;
    return {
      code,
      inBrackets: code && inBrackets(),
      value: code && /(?:[=(,[+]|\breturn)$/.test(text.slice(Math.max(0, last - 7), last)),
    };
  };
}

/** The `language=` comments of a Kotlin document that name a string, as far as it is parsed. */
function namedStrings(state: EditorState): { id: string; comment: Range; string: Joined }[] {
  const text = state.doc.toString();
  const tree = syntaxTree(state);
  const out: { id: string; comment: Range; string: Joined }[] = [];
  const read = codeReader(text);
  for (const m of text.matchAll(COMMENT)) {
    // Not in a string, in another comment or in KDoc.
    const node = tree.resolveInner(m.index, 1);
    if (node.name !== "comment" || node.from !== m.index) continue;
    // Past the comment, it is in a substitution of a string: taken as a statement.
    const { inBrackets, value } = read(m.index);
    const to = skipComment(text, m.index);
    const string = fragmentAfter(text, to, inBrackets, value);
    if (string) out.push({ id: m[1]!, comment: { from: m.index, to }, string });
  }
  return out;
}

/** The strings named by the `language=` comments of a Kotlin document, as far as it is parsed. */
export function kotlinCommentFragments(state: EditorState): KotlinFragment[] {
  return namedStrings(state)
    .filter(({ string }) => string.ranges.length)
    .map(({ id, string }) => ({ id, ranges: string.ranges }));
}

/** The string at `pos`, but not in a substitution, for Inject language and Uninject language. */
function stringAt(state: EditorState, pos: number): CommentedString | null {
  const text = state.doc.toString();
  /** The joined literals by the start of each. */
  const strings = new Map<number, Joined>();
  let found: { string: Joined; literal: Literal } | null = null;
  codeReader(text, (at, inBrackets) => {
    const literal = readString(text, at);
    if (!literal) return;
    if (!strings.has(at)) {
      const string = joined(text, at, inBrackets);
      for (const start of string.starts) strings.set(start, string);
    }
    if (pos <= literal.end) found = { string: strings.get(at)!, literal };
  })(pos + 1);
  if (!found) return null;
  const { string, literal } = found as { string: Joined; literal: Literal };
  if (literal.substitutions.some((r) => r.from < pos && pos < r.to)) return null;

  const before = string.starts[0]!;
  const comment = namedStrings(state).findLast((n) => n.string.starts[0] === before)?.comment ?? null;
  const above = skip(SPACE, text, state.doc.lineAt(before).from);
  const { code, inBrackets, value } = codeReader(text)(above);
  const named = code && fragmentAfter(text, above, inBrackets, value)?.starts[0] === before;
  return { comment, above: named ? above : null, before };
}

/** Whether a line changed by `u` has a `language=` comment, or text that looks like one. */
function changesComment(u: ViewUpdate): boolean {
  let found = false;
  u.changes.iterChangedRanges((_fromA, _toA, from, to) => {
    const { doc } = u.state;
    found ||= doc.sliceString(doc.lineAt(from).from, doc.lineAt(to).to).search(COMMENT) >= 0;
  });
  return found;
}

const modeLoaded = StateEffect.define<null>();
/** The fragment's text without a colour of its own is code, not the string's. */
const fragmentMark = Decoration.mark({ class: "cm-injected-language" });
const theme = EditorView.baseTheme({ ".cm-injected-language": { color: "var(--fg-editor)" } });

function highlighter(resolve: LanguageResolver) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      fragments: KotlinFragment[] = [];
      /** Whether the document has had a `language=` comment: without one, typing reads only the changed lines. */
      commented: boolean;
      /** Parsed fragments by language and text: typing elsewhere reuses them. */
      trees = new Map<string, Tree>();
      loading = new Set<LanguageDescription>();
      alive = true;

      constructor(readonly view: EditorView) {
        this.commented = view.state.doc.toString().search(COMMENT) >= 0;
        if (this.commented) this.fragments = kotlinCommentFragments(view.state);
        this.decorations = this.build();
      }

      update(u: ViewUpdate) {
        this.commented ||= u.docChanged && changesComment(u);
        if (!this.commented) return;
        const parsed = u.docChanged || syntaxTree(u.state) !== syntaxTree(u.startState);
        if (parsed) this.fragments = kotlinCommentFragments(u.state);
        if (
          parsed ||
          u.viewportChanged ||
          u.transactions.some((t) => t.reconfigured || t.effects.some((e) => e.is(modeLoaded)))
        )
          this.decorations = this.build();
      }

      destroy() {
        this.alive = false;
      }

      mode(id: string): Language | null {
        const mode = commentMode(id, resolve);
        if (!(mode instanceof LanguageDescription)) return mode;
        if (!this.loading.has(mode)) {
          this.loading.add(mode);
          mode.load().then(
            () => this.alive && this.view.dispatch({ effects: modeLoaded.of(null) }),
            () => {},
          );
        }
        return null;
      }

      build(): DecorationSet {
        const { state, viewport } = this.view;
        const marks: MarkRange<Decoration>[] = [];
        const trees = new Map<string, Tree>();
        for (const { id, ranges } of this.fragments) {
          if (ranges[0]!.from > viewport.to || ranges.at(-1)!.to < viewport.from) continue;
          const mode = this.mode(id);
          if (!mode) continue;
          const code = ranges.map((r) => state.sliceDoc(r.from, r.to)).join("");
          const key = `${id}\n${code}`;
          const tree = this.trees.get(key) ?? mode.parser.parse(code);
          trees.set(key, tree);
          /** The marks of `code` from `from` to `to`, which may lie in several of the ranges. */
          const add = (mark: Decoration, from: number, to: number) => {
            let at = 0;
            for (const r of ranges) {
              const start = Math.max(r.from + from - at, r.from, viewport.from);
              const end = Math.min(r.from + to - at, r.to, viewport.to);
              if (start < end) marks.push(mark.range(start, end));
              at += r.to - r.from;
            }
          };
          add(fragmentMark, 0, code.length);
          highlightTree(tree, { style: (tags) => highlightingFor(state, tags) }, (from, to, cls) =>
            add(Decoration.mark({ class: cls }), from, to),
          );
        }
        this.trees = trees;
        return Decoration.set(marks, true);
      }
    },
    { decorations: (v) => v.decorations },
  );
}

/** Highlights the strings named by a `language=` comment in Kotlin, and completes their language id. */
export function kotlinLanguageComments(resolve: LanguageResolver): Extension {
  const data = [{ openideaCompletion: languageIdCompletion(LANGUAGE_IDS), commentedStringAt: stringAt }];
  return [
    // Above the backend's highlights: the marks nest inside the string's, so their colours win.
    Prec.highest(highlighter(resolve)),
    theme,
    EditorState.languageData.of(() => data),
  ];
}
