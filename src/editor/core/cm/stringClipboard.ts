import { Annotation, ChangeSet, EditorState, Facet, Prec, Text, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree, getIndentUnit, indentString } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { rubyPlaces } from "./rubyInterpolation";

/** Files where `name="…"` may be a JSX attribute, which has no escapes, even if the tree shows a string. */
const JSX = new Set(["javascriptreact", "typescriptreact"]);
const JS = new Set([...JSX, "javascript", "typescript"]);
const LANGUAGES = new Set([
  ...JS,
  "java",
  "kotlin",
  "python",
  "rust",
  "go",
  "c",
  "cpp",
  "csharp",
  "swift",
  "ruby",
  "sql",
]);
/** Ruby's `'…'`, where only `\\` and `\'` are escapes. */
const RUBY_SINGLE = "ruby-single";
const BYTE_LANGUAGES = new Set(["go", "c", "cpp", "ruby"]);
const BYTE_ESCAPE = /^\\[x0-7]/;

interface PlainString {
  quote: string;
  language: string;
  /**
   * `\/` is an escape: a JavaScript string, not one of a language embedded in a template literal.
   * In SQL, whether `\` starts an escape at all.
   */
  slash: boolean;
  /** `\xC3` and `\303` are bytes of UTF-8 text, not code points. */
  bytes: boolean;
  /** Indentation of the following lines when a multi-line paste becomes a `+` concatenation, else null. */
  splitIndent: string | null;
  /** The escape that ends where the paste goes, else "". */
  before: string;
}

/** Whether the dialect of the SQL file reads backslash escapes in `'…'`, asked at each copy and paste. */
export const sqlBackslashEscapes = Facet.define<() => boolean>();

export const sqlReadsBackslashes = (state: EditorState) =>
  state.facet(sqlBackslashEscapes).some((escapes) => escapes());

const SQL_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  "0": "\0",
  Z: "\x1a",
  "%": "\\%",
  _: "\\_",
};

/** Marks a paste whose lines are indented already, such as one split into a `+` concatenation. */
export const indentedPaste = Annotation.define<boolean>();

/**
 * JavaScript nodes where `"a" + "b"` can stand for a string: anywhere in the node (""), or only
 * after the given child (a property's value, not its name).
 */
const CONCAT_PARENTS: Record<string, string> = {
  VariableDeclaration: "",
  AssignmentExpression: "",
  ArgList: "",
  ArrayExpression: "",
  ParenthesizedExpression: "",
  ConditionalExpression: "",
  SequenceExpression: "",
  ArrowFunction: "",
  ReturnStatement: "",
  ThrowStatement: "",
  YieldExpression: "",
  CaseLabel: "",
  ParamList: "",
  ArrayPattern: "",
  Interpolation: "",
  JSXEscape: "",
  Property: ":",
  PropertyDeclaration: "Equals",
  PatternProperty: "Equals",
  MemberExpression: "[",
  ExportDeclaration: "default",
};

/** Characters after a string that show how the expression goes on (`.split(…)`, `* 2`, `as const`). */
const LOOKAHEAD = 1000;

/** Whether a string can become `"a" + "b"` without parentheses and keep the meaning of the code. */
function concatenable(state: EditorState, { from, to }: SyntaxNode): boolean {
  // A tree parsed only up to the caret ends there, hiding what follows the string.
  const tree = ensureSyntaxTree(state, Math.min(to + LOOKAHEAD, state.doc.length), 50);
  let node = tree?.resolveInner(from, 1);
  while (node && node.name !== "String") node = node.parent ?? undefined;
  const parent = node?.from === from && node.to === to ? node.parent : null;
  if (!parent) return false;
  if (parent.name === "BinaryExpression") {
    const op = parent.getChild("ArithOp");
    return op ? state.sliceDoc(op.from, op.to) === "+" : !!(parent.getChild("CompareOp") ?? parent.getChild("LogicOp"));
  }
  const after = CONCAT_PARENTS[parent.name];
  if (!after) return after === "";
  const child = parent.getChild(after);
  return !!child && child.from < from;
}

function readEscape(text: string, at: number, language: string, slash = false): { end: number; value: string } {
  const rest = text.slice(at + 1);
  const ch = rest[0];
  if (language === RUBY_SINGLE && ch !== "\\" && ch !== "'") {
    const end = Math.min(at + 2, text.length);
    return { end, value: text.slice(at, end) };
  }
  const basic: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\\": "\\", '"': '"', "'": "'" };
  if (!["rust", "swift"].includes(language)) basic.b = "\b";
  if (!["kotlin", "rust", "swift"].includes(language)) basic.f = "\f";
  if (["python", "go", "c", "cpp", "csharp", "ruby"].includes(language)) basic.a = "\x07";
  if (!["java", "kotlin", "rust", "swift"].includes(language)) basic.v = "\v";
  if (language === "csharp" || language === "ruby") basic.e = "\x1b";
  if (slash) basic["/"] = "/";
  if (language === "kotlin") basic.$ = "$";
  if (language === "java" || language === "ruby") basic.s = " ";
  if (language === "c" || language === "cpp") basic["?"] = "?";
  if (ch && basic[ch] !== undefined) return { end: at + 2, value: basic[ch] };
  let numeric: RegExpExecArray | null = null;
  let radix = 16;
  if (ch === "u") {
    if (language === "rust") numeric = /^u\{([\da-fA-F][\da-fA-F_]{0,6})\}/.exec(rest);
    else if (language === "swift") numeric = /^u\{([\da-fA-F]{1,8})\}/.exec(rest);
    else if (language === "ruby") numeric = /^u\{\s*([\da-fA-F]{1,6})\s*\}/.exec(rest);
    else if (JS.has(language)) numeric = /^u\{([\da-fA-F]+)\}/.exec(rest);
    if (!numeric && !["rust", "swift"].includes(language))
      numeric = (language === "java" ? /^u+([\da-fA-F]{4})/ : /^u([\da-fA-F]{4})/).exec(rest);
  } else if (ch === "U" && ["python", "go", "c", "cpp", "csharp"].includes(language)) {
    numeric = /^U([\da-fA-F]{8})/.exec(rest);
  } else if (ch === "x" && !["java", "kotlin", "swift"].includes(language)) {
    if (language === "c" || language === "cpp") numeric = /^x([\da-fA-F]+)/.exec(rest);
    else if (language === "csharp") numeric = /^x([\da-fA-F]{1,4})/.exec(rest);
    else if (language === "ruby") numeric = /^x([\da-fA-F]{1,2})/.exec(rest);
    else numeric = /^x([\da-fA-F]{2})/.exec(rest);
  } else if (ch && /[0-7]/.test(ch)) {
    radix = 8;
    if (["python", "c", "cpp", "ruby"].includes(language)) numeric = /^([0-7]{1,3})/.exec(rest);
    else if (language === "java") numeric = /^([0-3][0-7]{0,2}|[4-7][0-7]?)/.exec(rest);
    else if (language === "go") numeric = /^([0-7]{3})/.exec(rest);
    else if (
      ch === "0" &&
      (["rust", "csharp", "swift"].includes(language) || (JS.has(language) && !/\d/.test(rest[1] ?? "")))
    )
      return { end: at + 2, value: "\0" };
  }
  if (numeric) {
    const value = Number.parseInt(numeric[1]!.replaceAll("_", ""), radix);
    const scalar = !(value >= 0xd800 && value <= 0xdfff);
    const valid =
      value <= 0x10ffff &&
      (!["rust", "go", "swift", "ruby"].includes(language) || scalar) &&
      !(language === "rust" && ch === "x" && value > 0x7f) &&
      !(language === "go" && radix === 8 && value > 0xff);
    if (valid) return { end: at + 1 + numeric[0].length, value: String.fromCodePoint(value) };
  }
  if (ch === "\n" && !["java", "kotlin", "go", "csharp", "swift"].includes(language)) {
    const whitespace = language === "rust" ? /^\n[ \t\n\r]*/.exec(rest)![0] : "\n";
    return { end: at + 1 + whitespace.length, value: "" };
  }
  const end = Math.min(at + 2, text.length);
  // Ruby drops the backslash before any other character; `\cx`, `\C-x` and `\M-x` are control characters.
  const dropped = language === "ruby" && !!ch && !/[cCMux0-7]/.test(ch);
  return { end, value: text.slice(dropped ? at + 1 : at, end) };
}

/** The character whose UTF-8 bytes are written as escapes from `at`; bytes that form none stay as written. */
function readBytes(text: string, at: number, language: string): { end: number; value: string } {
  const bytes: number[] = [];
  let end = at;
  let length = 1;
  while (bytes.length < length && BYTE_ESCAPE.test(text.slice(end, end + 2))) {
    const escape = readEscape(text, end, language);
    // An invalid escape comes back as its source text, longer than one character.
    if (escape.value.length > 1 || escape.value > "\xff") break;
    const byte = escape.value.charCodeAt(0);
    if (!bytes.length) length = byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
    bytes.push(byte);
    end = escape.end;
  }
  try {
    if (bytes.length)
      return { end, value: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes)) };
  } catch {
    // Not UTF-8.
  }
  end = readEscape(text, at, language).end;
  return { end, value: text.slice(at, end) };
}

/** Whether an `L`, `u` or `U` prefix on another part of a C concatenation makes this part wide too. */
function wideConcatenation(state: EditorState, { parent }: SyntaxNode): boolean {
  if (parent?.name !== "ConcatenatedString") return false;
  for (let part = parent.firstChild; part; part = part.nextSibling)
    if (/^[LuU]R?"/.test(state.sliceDoc(part.from, part.from + 3))) return true;
  return false;
}

/** Whether a C#, Swift or Ruby token that looks like a plain string is a part of another literal or of a directive. */
function partOfOtherLiteral(state: EditorState, node: SyntaxNode, language: string): boolean {
  // The mode reads a regular expression of several lines and the data after `__END__` as code, for example.
  if (language === "ruby") return !rubyPlaces(state.sliceDoc(), [node.from], "code");
  const line = state.doc.lineAt(node.from);
  const before = line.text.slice(0, node.from - line.from);
  // A line of a multi-line string is a token of its own, with its indentation.
  if (!before) return true;
  if (language === "swift") {
    // The mode doesn't know #"raw"# strings and /regular expressions/: it reads their quotes as strings.
    // A string after one of them on the same line is left alone too.
    let code = "";
    let end = node.from;
    for (let n = node.prevSibling; n && n.from >= line.from; n = n.prevSibling) {
      if (n.name !== "string") continue;
      code = `""${state.sliceDoc(n.to, end)}${code}`;
      end = n.from;
    }
    return /#["/]|(^|[\s=(,:;[{])\/[^\s/*]/.test(`${state.sliceDoc(line.from, end)}${code}"`);
  }
  const previous = node.prevSibling;
  // `#line 1 "path"` has no escapes; `{x}"…"` goes on after an interpolation.
  return /^\s*#/.test(before) || (previous?.name === "templateDelimiter" && previous.to === node.from);
}

/** SQL's `'…'`, where `''` is a quote. The parser reads `'it''s'` as two strings next to each other. */
function sqlStringAt(state: EditorState, node: SyntaxNode, from: number, to: number): PlainString | null {
  const isString = (n: SyntaxNode | null): n is SyntaxNode =>
    n?.name === "String" && state.sliceDoc(n.from, n.from + 1) === "'";
  if (!isString(node)) return null;
  let first = node;
  let last = node;
  for (let n = node.prevSibling; isString(n) && n.to === first.from; n = n.prevSibling) first = n;
  for (let n = node.nextSibling; isString(n) && n.from === last.to; n = n.nextSibling) last = n;
  const text = state.sliceDoc(first.from, last.to);
  // `E'…'` and BigQuery's `r'…'` have escapes of their own.
  if (/(^|[^\w$])[a-mo-z]$/i.test(state.sliceDoc(Math.max(0, first.from - 2), first.from))) return null;
  if (text.length < 2 || text.at(-1) !== "'" || from <= first.from || to >= last.to) return null;
  const backslashes = sqlReadsBackslashes(state);
  for (let i = 1; i < text.length - 1; i++) {
    if (text[i] !== "'" && !(backslashes && text[i] === "\\")) continue;
    if (i + 1 >= text.length - 1 || (text[i] === "'" && text[i + 1] !== "'")) return null;
    if (from === first.from + i + 1 || to === first.from + i + 1) return null;
    i++;
  }
  return { quote: "'", language: "sql", slash: backslashes, bytes: false, splitIndent: null, before: "" };
}

function plainStringAt(state: EditorState, from: number, to: number, language: string): PlainString | null {
  const tree = ensureSyntaxTree(state, to, 50);
  if (!tree) return null;
  for (let node = tree.resolveInner(from, 1); ;) {
    if (["String", "StringLiteral", "string"].includes(node.name)) {
      if (language === "sql") return sqlStringAt(state, node, from, to);
      const text = state.sliceDoc(node.from, node.to);
      const quote = text[0];
      if (
        (quote !== '"' && !(quote === "'" && (JS.has(language) || language === "python" || language === "ruby"))) ||
        text.length < 2 ||
        text.at(-1) !== quote ||
        text.startsWith(quote.repeat(3)) ||
        from < node.from + 1 ||
        to > node.to - 1
      )
        return null;
      // Markup without a closing tag yet, or with type arguments (`<Foo<T> name="…">`), parses as plain code.
      if (JSX.has(language) && /[\w$:-]=$/.test(state.sliceDoc(Math.max(0, node.from - 2), node.from))) return null;
      if (["csharp", "swift", "ruby"].includes(language) && partOfOtherLiteral(state, node, language)) return null;
      if (language === "ruby" && quote === "'") language = RUBY_SINGLE;
      let before = "";
      // Stream modes may merge adjacent tokens. Only accept one complete literal,
      // and never split an existing escape sequence at either selection boundary.
      for (let i = 1; i < text.length - 1; i++) {
        if (text[i] === quote) return null;
        if (text[i] !== "\\") continue;
        const { end } = readEscape(text, i, language);
        if (end > text.length - 1) return null;
        if ([from, to].some((pos) => pos > node.from + i && pos < node.from + end)) return null;
        // The path of an `#include` has no escapes.
        if (node.from + end === from && node.parent?.name !== "PreprocDirective") before = text.slice(i, end);
        i = end - 1;
      }
      let embedded = false;
      for (let n = node.parent; n; n = n.parent) if (n.type.isTop && n.parent) embedded = true;
      const js = JS.has(language) && !embedded;
      const splitIndent =
        js && concatenable(state, node)
          ? /^\s*/.exec(state.doc.lineAt(from).text)![0] + indentString(state, getIndentUnit(state))
          : null;
      const bytes = BYTE_LANGUAGES.has(language) && !wideConcatenation(state, node);
      return { quote, language, slash: js, bytes, splitIndent, before };
    }
    if (!node.parent) return null;
    node = node.parent;
  }
}

function escapeText(text: string, literal: PlainString): string {
  if (literal.language === RUBY_SINGLE) return text.replace(/[\\']/g, "\\$&");
  if (literal.language === "sql") return text.replace(literal.slash ? /[\\']/g : /'/g, (ch) => ch + ch);
  // oxlint-disable-next-line no-control-regex -- pasted control characters need literal escapes
  return text.replace(/[\\"'\n\r\t\x00-\x1f\x85\u2028\u2029$]|#(?=[{$@])/g, (ch) => {
    // `#{x}`, `#$x` and `#@x` interpolate in Ruby.
    if (ch === "#") return literal.language === "ruby" ? "\\#" : ch;
    if (ch === "\\" || ch === literal.quote || (ch === "$" && literal.language === "kotlin")) return `\\${ch}`;
    if (ch === "\n") return "\\n";
    if (ch === "\r") return "\\r";
    if (ch === "\t") return "\\t";
    const code = ch.charCodeAt(0);
    const lineBreak = literal.language === "csharp" ? code >= 0x85 : JS.has(literal.language) && code >= 0x2028;
    if (code < 32 || lineBreak) {
      if (literal.language === "rust" || literal.language === "swift") return `\\u{${code.toString(16)}}`;
      if (literal.language === "c" || literal.language === "cpp") return `\\${code.toString(8).padStart(3, "0")}`;
      return `\\u${code.toString(16).padStart(4, "0")}`;
    }
    return ch;
  });
}

/** The escaped text; several lines are joined with `+` where the literal allows it, as in IDEA. */
function pastedText(text: string, literal: PlainString): string {
  const { quote, splitIndent } = literal;
  if (splitIndent === null || !text) return escapeText(text, literal);
  // A trailing line break stays in the last string instead of adding an empty one.
  return text
    .match(/[^\n]*\n|[^\n]+$/g)!
    .map((line) => escapeText(line, literal))
    .join(`${quote} +\n${splitIndent}${quote}`);
}

/** `escaped` without the interpolation that its ends would start in Ruby with the `#`, or the name or brace, next to it. */
function keepLiteral(state: EditorState, from: number, to: number, escaped: string, literal: PlainString): string {
  if (literal.language !== "ruby") return escaped;
  if (state.sliceDoc(from - 1, from) === "#" && /^[{$@]/.test(escaped)) escaped = `\\${escaped}`;
  return /[{$@]/.test(state.sliceDoc(to, to + 1)) ? escaped.replace(/#$/, "\\#") : escaped;
}

/**
 * Keeps the escape before the paste from reading its first character as one more digit: `escaped` as it
 * should be written, and the zeros to insert into that escape `back` characters before the paste.
 */
function endEscape(escaped: string, { language, slash, before }: PlainString) {
  const next = escaped.slice(0, 1);
  // `\01` is an error in strict mode, and so is `\001`.
  if (JS.has(language) && slash && before === "\\0" && /\d/.test(next)) return { escaped, zeros: "x0", back: 1 };
  // A lone `\x` waits for its digits.
  if (!before || before === "\\x" || readEscape(before + next, 0, language).end <= before.length)
    return { escaped, zeros: "", back: 0 };
  // A line that ends with `\` goes on after the spaces of the next one.
  if (language === "rust") return { escaped: `\\x20${escaped.slice(1)}`, zeros: "", back: 0 };
  const hex = before[1] === "x";
  // C reads any number of hex digits: only the end of the literal ends the escape.
  if (hex && (language === "c" || language === "cpp")) return { escaped: `" "${escaped}`, zeros: "", back: 0 };
  const back = before.length - (hex ? 2 : 1);
  const width = hex ? (language === "csharp" ? 4 : 2) : 3;
  return { escaped, zeros: "0".repeat(width - back), back };
}

function unescapeText(text: string, literal: PlainString): string {
  if (literal.language === "sql") {
    if (!literal.slash) return text.replaceAll("''", "'");
    return text.replace(/''|\\([^])/g, (_, ch?: string) => (ch ? (SQL_ESCAPES[ch] ?? ch) : "'"));
  }
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "\\") out += text[i];
    else {
      const { language, slash } = literal;
      const isByte = literal.bytes && BYTE_ESCAPE.test(text.slice(i, i + 2));
      const escape = isByte ? readBytes(text, i, language) : readEscape(text, i, language, slash);
      out += escape.value;
      i = escape.end - 1;
    }
  }
  return out;
}

export function stringClipboard(language: string | undefined): Extension {
  if (!language || !LANGUAGES.has(language)) return [];
  return [
    // Transaction filters run in reverse precedence: escape before paste reindentation.
    Prec.lowest(
      EditorState.transactionFilter.of((tr) => {
        if (!tr.docChanged || !tr.isUserEvent("input.paste") || tr.startState.readOnly) return tr;
        const state = tr.startState;
        const literals = state.selection.ranges.map((r) => plainStringAt(state, r.from, r.to, language));
        if (literals.some((literal) => !literal)) return tr;
        const corrections: { from: number; to: number; insert: Text }[] = [];
        let valid = true;
        let split = false;
        tr.changes.iterChanges((from, to, fromB, toB, inserted) => {
          const index = state.selection.ranges.findIndex((r) => r.from === from && r.to === to);
          if (index < 0) {
            valid = false;
            return;
          }
          const text = inserted.toString();
          const literal = literals[index]!;
          const kept = keepLiteral(state, from, to, pastedText(text, literal), literal);
          const { escaped, zeros, back } = endEscape(kept, literal);
          if (zeros) corrections.push({ from: fromB - back, to: fromB - back, insert: Text.of([zeros]) });
          const insert = Text.of(escaped.split("\n"));
          split ||= insert.lines > 1;
          // Lines that stay as they are, in Ruby's `'…'`, are corrected too, so that no indentation is added to them.
          if (escaped !== text || insert.lines > 1) corrections.push({ from: fromB, to: toB, insert });
        });
        if (!valid || !corrections.length) return tr;
        const changes = ChangeSet.of(corrections, tr.newDoc.length);
        const annotations = split ? indentedPaste.of(true) : undefined;
        return [tr, { changes, selection: tr.newSelection.map(changes, 1), annotations, sequential: true }];
      }),
    ),
    EditorView.clipboardOutputFilter.of((text, state) => {
      const ranges = state.selection.ranges;
      const literals: PlainString[] = [];
      for (const r of ranges) {
        const literal = r.empty ? null : plainStringAt(state, r.from, r.to, language);
        if (!literal) return text;
        literals.push(literal);
      }
      const selected = ranges.map((r) => state.sliceDoc(r.from, r.to));
      if (text !== selected.join(state.lineBreak)) return text;
      return selected.map((part, i) => unescapeText(part, literals[i]!)).join(state.lineBreak);
    }),
  ];
}
