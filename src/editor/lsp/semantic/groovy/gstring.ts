/**
 * IDEA's "Convert to GString" and "Convert to String" for Groovy: turns `'…'` into `"…"` and back
 * (`'''…'''` and `"""…"""` too) with the same text. A string that interpolates becomes a
 * concatenation: `"a ${b}"` is `'a ' + b`.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

const MAX_CHARS = 200_000;

/** Text of a literal as it is spelled, or the code of a `$name` / `${…}` in it. */
interface Part {
  code: boolean;
  text: string;
}

interface Literal {
  from: number;
  to: number;
  quote: "'" | '"';
  triple: boolean;
  parts: Part[];
}

const PATH = /[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*/uy;

/**
 * The literal that opens at `from`, with the ones inside its `${…}` added to `nested`; null when it
 * isn't closed or holds something whose end can't be told, such as a `/regex/` in a `${…}`.
 */
function literalAt(text: string, from: number, nested: Literal[]): Literal | null {
  const quote = text[from] as Literal["quote"];
  const triple = text.startsWith(quote.repeat(3), from);
  const close = triple ? quote.repeat(3) : quote;
  const parts: Part[] = [];
  let at = from + close.length;
  let start = at;
  const flush = (end: number) => {
    if (end > start) parts.push({ code: false, text: text.slice(start, end) });
  };
  while (at < text.length) {
    const c = text[at]!;
    if (c === "\\") at += 2;
    else if (text.startsWith(close, at)) {
      flush(at);
      const to = at + close.length;
      // Where a longer run of quotes ends the string differs between Groovy versions.
      return triple && text[to] === quote ? null : { from, to, quote, triple, parts };
    } else if (c === "\n" && !triple) return null;
    else if (c === "$" && quote === '"') {
      flush(at);
      if (text[at + 1] === "{") {
        const end = codeEnd(text, at + 2, nested);
        if (end === null) return null;
        parts.push({ code: true, text: text.slice(at + 2, end) });
        at = end + 1;
      } else {
        PATH.lastIndex = at + 1;
        const name = PATH.exec(text)?.[0];
        if (!name) return null;
        parts.push({ code: true, text: name });
        at += 1 + name.length;
      }
      start = at;
    } else at++;
  }
  return null;
}

/** The position of the `}` that closes the `${` before `at`. */
function codeEnd(text: string, at: number, nested: Literal[]): number | null {
  for (let depth = 0; at < text.length; at++) {
    const c = text[at]!;
    if (c === "'" || c === '"') {
      const literal = literalAt(text, at, nested);
      if (!literal) return null;
      nested.push(literal);
      at = literal.to - 1;
    } else if (c === "/" && !/[\p{L}\p{N}_)\]]\s*$/u.test(text.slice(Math.max(0, at - 20), at))) return null;
    else if (c === "/" && /[/*]/.test(text[at + 1] ?? "")) return null;
    else if (c === "{") depth++;
    else if (c === "}" && depth-- === 0) return at;
  }
  return null;
}

/** Whether the mode reads the character at `pos` as part of a string or a comment. */
const isText = (state: EditorState, pos: number) => /string|comment/i.test(syntaxTree(state).resolveInner(pos, 1).name);

/**
 * Whether `text` opens a string before `pos` that the mode doesn't read as one, so that the quotes in
 * it look like literals: `$/…/$`, or a `/…/` that a name on the same line takes as its argument.
 */
function inUnreadString(state: EditorState, text: string, pos: number): boolean {
  const opens = (from: number, pattern: RegExp) =>
    [...text.slice(from, pos).matchAll(pattern)].some((m) => !isText(state, from + m.index + m[0].length - 1));
  return (
    opens(0, /(?:^|[^\p{L}\p{N}_$])\$\//gu) ||
    opens(state.doc.lineAt(pos).from, /[\p{L}\p{N}_)\]][ \t]+\/(?![\s/*=])/gu)
  );
}

/** The innermost string literal around `pos`. */
function literalAround(state: EditorState, pos: number): Literal | null {
  if (state.doc.length > MAX_CHARS) return null;
  const text = state.doc.toString();
  let end = 0;
  let found: Literal | null = null;
  syntaxTree(state).iterate({
    to: pos,
    enter: ({ name, from, to }) => {
      if (found || from < end || !name.startsWith("string")) return;
      // The mode ends a `/…/` string with its first line, so what follows may still be inside it.
      if (text[from] === "/" && (to === from + 1 || text[to - 1] !== "/")) end = pos + 1;
      if (from < end || !/['"]/.test(text[from]!)) return;
      const nested: Literal[] = [];
      const literal = literalAt(text, from, nested);
      if (!literal) {
        // So may the rest of the line, or everything after `"""`.
        end = /^(?:'''|""")/.test(text.slice(from, from + 3)) ? pos + 1 : state.doc.lineAt(from).to;
        return;
      }
      end = literal.to;
      // A nested literal comes before the one around it.
      found = [...nested, literal].find((l) => l.from <= pos && pos <= l.to) ?? null;
    },
  });
  return found && !inUnreadString(state, text, pos) ? found : null;
}

/** `text` of a literal in `from` quotes, spelled for one in `quote` quotes. */
function respell(text: string, from: Literal["quote"], quote: Literal["quote"], triple: boolean): string {
  return text.replace(/\\[^]|[^\\]/g, (c, at: number) => {
    if (c === `\\${from}`) return from;
    if (c === "\\$" && quote === "'") return "$";
    if (c === "$" && quote === '"') return "\\$";
    if (c !== quote) return c;
    const next = text[at + 1];
    return triple && at > 0 && next !== undefined && next !== quote ? c : `\\${c}`;
  });
}

/** Whether `code` calls something without parentheses, which Groovy 2 takes only as a statement: `sh 'pwd'`. */
function isCommand(code: string): boolean {
  let flat = code.replace(/(['"])(?:\\.|(?!\1).)*\1/g, '"').replace(/\b(?:new|in|as|instanceof)\b/g, "+");
  for (let before = ""; before !== flat;) {
    before = flat;
    flat = flat.replace(/\([^()]*\)|\[[^[\]]*\]|\{[^{}]*\}/g, ")");
  }
  return /[\p{L}\p{N}_)"][ \t]+[\p{L}\p{N}_"]/u.test(flat);
}

/** What a `$name` or `${…}` adds to a concatenation; null for a closure, a statement or a comment. */
function operand(code: string): string | null {
  const text = code.trim();
  if (!text || /[;\n]|^(?:\([^()]*\)|[^'"()[\]{}]*)\s*->/.test(text) || isCommand(text)) return null;
  if (/^(?:if|for|while|do|switch|try|return|throw|def|assert|break|continue|var|final)\b/.test(text)) return null;
  return /^[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*|\([\p{L}\p{N}_., ]*\))*$/u.test(text) ? text : `(${text})`;
}

/** The end of the code before `pos`: whitespace, comments and the `\` of a continued line skipped. */
function codeEndBefore(state: EditorState, pos: number): number {
  for (;;) {
    pos -= /(?:\s|\\\n)*$/.exec(state.sliceDoc(Math.max(0, pos - 200), pos))![0].length;
    const node = syntaxTree(state).resolveInner(pos, -1);
    if (node.from >= pos || !/comment/i.test(node.name)) return pos;
    pos = node.from;
  }
}

/** `sum` as it can stand in place of the literal at `from..to`: in parentheses if need be, null if it can't. */
function inPlace(state: EditorState, from: number, to: number, sum: string): string | null {
  const at = codeEndBefore(state, from);
  const left = state.sliceDoc(Math.max(0, at - 200), at);
  const newLine = !left || /(?:^|[^\\])\n/.test(state.sliceDoc(at, from));
  const after = state.sliceDoc(to, to + 2000);
  const gap = /^(?:\s|\/\/[^\n]*|\/\*[^]*?\*\/)*/.exec(after)![0];
  const right = after.slice(gap.length);
  // `foo."$name"`; or a method name: `def "adds $a"() {`, `"${flavor}Compile" 'a:b'`, `"$task" { }`.
  if (/(?:[.@&]|::)$/.test(left) || right.startsWith("(") || (newLine && right.startsWith("["))) return null;
  const operator = /^(?:in|as|instanceof)\b/.test(right);
  if (!gap.includes("\n") && !operator && /^[\p{L}\p{N}_$'"{]/u.test(right)) return null;
  // Gradle rewrites these scripts and takes no concatenation: `id 'a' version "$v"`, `task "copy$v"`.
  if (/\b(?:id|alias)\b[^;{}]*\bversion[\s(]*$|\btask[\s(]*$/.test(state.sliceDoc(Math.max(0, from - 200), from)))
    return null;
  const ends = /^(?:$|[),\]};+])/.test(right) || (gap.includes("\n") && !operator && !/^[?.*/%&|<>=!-]/.test(right));
  const word = /[\p{L}\p{N}_$]+$/u.exec(left)?.[0];
  if (word && !newLine && !/^(?:return|in|case|assert|else)$/.test(word)) {
    // `println ("a" + b).trim()` would trim what println returns.
    return ends ? sum : null;
  }
  const starts = word || newLine ? !/[-+*/%<>=!~&|^?]$/.test(left) : /(?:[([{,;:]|(?:^|[^=!<>~])=)$/.test(left);
  return starts && ends ? sum : `(${sum})`;
}

/** The edit that converts the string literal at `pos`, or null when none is there or it can't be converted. */
export function convertStringChange(
  state: EditorState,
  pos: number,
): { toGString: boolean; change: ChangeSpec } | null {
  const literal = literalAround(state, pos);
  if (!literal) return null;
  const { from, to, quote, triple, parts } = literal;
  // Groovy 2 reads `\u0024` as a dollar before it looks for strings, and so quotes and backslashes.
  if (parts.some((part) => /\\u+00(?:2[247]|5c)/i.test(part.text))) return null;
  const target = quote === "'" ? '"' : "'";
  const literalOf = (text: string, long: boolean) => {
    const marks = target.repeat(long ? 3 : 1);
    return marks + respell(text, quote, target, long) + marks;
  };
  const change = (insert: string) => ({ toGString: target === '"', change: { from, to, insert } });
  if (!parts.some((part) => part.code)) return change(literalOf(parts[0]?.text ?? "", triple));
  const operands: string[] = parts[0]!.code ? ["''"] : [];
  for (const { code, text } of parts) {
    const next = code ? operand(text) : literalOf(text, text.includes("\n"));
    if (next === null) return null;
    operands.push(next);
  }
  const insert = inPlace(state, from, to, operands.join(" + "));
  return insert === null ? null : change(insert);
}

export function groovyStringIntentions(view: EditorView): ContributedIntention[] {
  if (docOf(view)?.readOnly || view.state.readOnly) return [];
  const { main } = view.state.selection;
  const found = main.empty ? convertStringChange(view.state, main.head) : null;
  if (!found) return [];
  return [
    {
      id: found.toGString ? "groovy.convertToGString" : "groovy.convertToString",
      label: found.toGString ? tx("Convert to GString") : tx("Convert to String"),
      icon: "bulb",
      // The document may have changed while the popup waited for the language server.
      run: () => {
        const now = convertStringChange(view.state, view.state.selection.main.head);
        if (view.state.readOnly || now?.toGString !== found.toGString) return;
        view.dispatch({ changes: now.change, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
