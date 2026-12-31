/** Indentation of shell blocks. The stock mode has none, so Enter only repeated the indent of the line. */
import { IndentContext, indentService, indentString, syntaxTree } from "@codemirror/language";
import { type ChangeSpec, EditorState, type Extension, type Line, Transaction } from "@codemirror/state";
import { editorPrefs } from "@/platform/editorSettings";
import { isReservedWordPosition } from "./shellInterpolation";

type Block = "if" | "loop" | "case" | "brace";

const OPENS: Record<string, Block> = {
  if: "if",
  for: "loop",
  while: "loop",
  until: "loop",
  select: "loop",
  case: "case",
  "{": "brace",
};
const CLOSES: Record<string, Block> = { fi: "if", done: "loop", esac: "case", "}": "brace" };
/** What the body of a block follows. */
const BODY: Record<string, Block> = { then: "if", else: "if", do: "loop", "{": "brace" };

const WORD = /(^|[\s;&|()])(if|then|elif|else|fi|for|while|until|select|do|done|case|esac|[{}])(?![^\s;&|()<>])/g;
/** The patterns of a `case` branch, up to their `)`. */
const PATTERN = /^\s*\(?(?:[^()]|\([^()]*\))+\)/;
const BRANCH_END = /;(?:;&?|&)$/;
/** An end of a block, or its `else`, with nothing before it. */
const LONE_END = /^\s*(?:fi|done|esac|else)\s*$/;
/** The same as it is typed. `find` starts with `fi` and `done=1` with `done`, so a word waits for what follows it. */
const TYPED_END = /^\s*(?:\}|(?:fi|done|esac|elif|else)[\s;&|])$/;

/** What stands for a token in `codeOf`. */
function blot(name: string, text: string): string | null {
  if (name.startsWith("comment")) return " ";
  // The operator of a here-document ends the word before it: `done<<EOF`.
  if (name.startsWith("string")) return text.startsWith("<<") ? " " : "x";
  if (name !== "templateDelimiter") return null;
  // The end of `${ … }` closes no block. A backtick starts and ends commands, like `&`.
  return text === "}" ? "x" : text === "`" ? "&" : null;
}

/** The code of a line up to `to`, without its comment and with the text of strings and here-documents blotted out. */
function codeOf(state: EditorState, line: Line, to = line.to): string {
  let code = line.text.slice(0, to - line.from);
  syntaxTree(state).iterate({
    from: line.from,
    to,
    enter({ name, from, to: end }) {
      const start = Math.max(from, line.from) - line.from;
      const stop = Math.min(end, to) - line.from;
      if (start >= stop) return;
      const fill = blot(name, code.slice(start, stop));
      if (fill) code = code.slice(0, start) + fill.repeat(stop - start) + code.slice(stop);
    },
  });
  return code.trimEnd();
}

/** Whether `then` or `do` may follow `before` without a `;`: `if (a) then`, `for x do`. */
const CONDITION = /(?:^|[\s;&|(])(?:(?:if|elif|while|until)[\s(].*(?:\)|\s\]\])|for\s*(?:\(\(.*\)\)|\s\w+))\s*$/;
/** What a `{` may follow besides the start of a command. The `@test` is from Bats. */
const BRACE_START = /\)\s*$|(?:^|[\s;&|(])(?:function\s+[^\s()]+|coproc(?:\s+\w+)?)\s+$|^\s*@test\s/;
/** The patterns of a branch that starts in the middle of a line. */
const INNER_PATTERN =
  /(?:;(?:;&?|&)|(?:^|[\s;&|(])case\s[^;]*?\sin(?=\s))(?!\s*esac(?!\w))\s*\(?(?:[^()]|\([^()]*\))+\)/g;

/** Whether line `number` goes on with the arguments of a command: the one above ends with a `\`, but not `a | \`. */
function continuesArguments(state: EditorState, number: number): boolean {
  if (number === 1) return false;
  const above = state.doc.line(number - 1);
  if (!above.text.endsWith("\\")) return false;
  const code = codeOf(state, above);
  return (
    /[^\s|&;(]\s+\\$/.test(code) && !/(?:^|[\s;&|(])(?:if|then|elif|else|while|until|do|time|[!{])\s+\\$/.test(code)
  );
}

type Word = { word: string; index: number };

/** The reserved words in `code`, the start of line `number`: `echo done` and the pattern `done)` have none. */
function reservedWords(state: EditorState, number: number, code: string): Word[] {
  const words: Word[] = [];
  if (code.search(WORD) < 0) return words;
  const patterns = [...code.matchAll(INNER_PATTERN)].map((m) => {
    // The `case … in` before the patterns is code.
    const start = m.index + (/^.*?\sin(?=\s)/.exec(m[0])?.[0].length ?? 0);
    return { start: m[0].startsWith(";") ? m.index : start, end: m.index + m[0].length };
  });
  if (startsBranch(state, number, code)) patterns.unshift({ start: 0, end: PATTERN.exec(code)![0].length });
  const continued = continuesArguments(state, number);
  for (const match of code.matchAll(WORD)) {
    const word = match[2]!;
    const index = match.index + match[1]!.length;
    if (patterns.some(({ start, end }) => index >= start && index < end)) continue;
    const before = code.slice(patterns.findLast(({ end }) => end <= index)?.end ?? 0, index);
    if (continued && !code.slice(0, index).trim()) continue;
    const last = words.at(-1);
    if (
      isReservedWordPosition(before) ||
      ((word === "then" || word === "do") && CONDITION.test(before)) ||
      (word === "{" && BRACE_START.test(before)) ||
      // `if a; then { b; } fi`, `foo(){ if a; then`
      (last && (last.word in CLOSES || last.word === "{") && !code.slice(last.index + last.word.length, index).trim())
    )
      words.push({ word, index });
  }
  return words;
}

/** The line that opens the innermost `block` around the end of `code`, the start of line `number`. */
function openingLine(state: EditorState, block: Block, number: number, code: string): Line | null {
  let depth = 0;
  for (let n = number; n >= 1; n--) {
    const line = state.doc.line(n);
    if (n < number) {
      if (line.text.search(WORD) < 0) continue;
      code = codeOf(state, line);
    }
    for (const { word } of reservedWords(state, n, code).reverse()) {
      if (CLOSES[word] === block) depth++;
      else if (OPENS[word] === block && depth-- === 0) return line;
    }
  }
  return null;
}

/** Whether only a pattern or `esac` may come at the start of line `number`: a `case … in` or a branch ends above it. */
function branchMayStart(state: EditorState, number: number): boolean {
  for (let n = number - 1; n >= 1; n--) {
    const code = codeOf(state, state.doc.line(n));
    // Blank lines, comments and the first patterns of `a |⏎ b)`.
    if (!code || (/\|\s*\\?$/.test(code) && !PATTERN.test(code))) continue;
    return (
      BRANCH_END.test(code) || (/\sin$/.test(code) && reservedWords(state, n, code).some(({ word }) => word === "case"))
    );
  }
  return false;
}

/** Whether line `number` starts a branch of a `case`. */
function startsBranch(state: EditorState, number: number, code: string): boolean {
  return PATTERN.test(code) && !/^\s*esac(?!\w)/.test(code) && branchMayStart(state, number);
}

/** The line with the pattern of the `case` branch that ends on line `number`. */
function branchLine(state: EditorState, number: number): Line | null {
  let depth = 0;
  for (let n = number; n >= 1; n--) {
    const line = state.doc.line(n);
    const code = codeOf(state, line);
    for (const { word } of reservedWords(state, n, code).reverse()) {
      if (word === "esac") depth++;
      else if (word === "case" && depth-- === 0) return null;
    }
    if (depth === 0 && startsBranch(state, n, code)) return line;
  }
  return null;
}

/** The indent of a line that starts with `text`, the end of a block or its `else`, after `code` of line `number`. */
function closingIndent(cx: IndentContext, text: string, number: number, code: string): number | undefined {
  const word = /^\s*(fi|done|esac|elif|else|\})(?![^\s;&|()<>])/.exec(text)?.[1];
  if (
    !word ||
    (word !== "esac" && !code && branchMayStart(cx.state, number)) ||
    (!code && continuesArguments(cx.state, number))
  )
    return undefined;
  const opening = openingLine(cx.state, CLOSES[word] ?? "if", number, code);
  return opening ? cx.lineIndent(opening.from) : undefined;
}

const blockIndent = indentService.of((cx, pos) => {
  const { state } = cx;
  // Only Enter: the lines of pasted or reformatted code keep their places relative to each other.
  if (cx.simulatedBreak == null || syntaxTree(state).length < pos) return undefined;
  const line = state.doc.lineAt(pos);
  const code = codeOf(state, line, pos);
  if (!code.trim()) return undefined;
  // Between the braces of `{}` Enter makes two breaks, and nothing follows the first one.
  const after = cx.textAfterPos(pos) && codeOf(state, line).slice(pos - line.from);
  const closing = closingIndent(cx, after, line.number, code);
  const last = reservedWords(state, line.number, code).at(-1);
  const body = last && last.index + last.word.length === code.length ? BODY[last.word] : undefined;
  if (body) {
    // A condition may take several lines: the body belongs to the `if`, not to the line with its `then`.
    const opening = openingLine(state, body, line.number, code) ?? line;
    return closing ?? cx.lineIndent(opening.from) + cx.unit;
  }
  if (closing !== undefined) return closing;
  if (code.endsWith("(")) return cx.lineIndent(line.from) + cx.unit;
  const branch = startsBranch(state, line.number, code);
  if (BRANCH_END.test(code)) {
    const start = branch ? line : branchLine(state, line.number);
    return start ? cx.lineIndent(start.from) : undefined;
  }
  if (branch) return cx.lineIndent(line.from) + cx.unit;
  // The end of a block moves to its start with this Enter.
  return LONE_END.test(code) ? closingIndent(cx, code, line.number, "") : undefined;
});

/** Moves the end of a block, or its `else`, to the start of the block when it is typed. */
const indentEnd = EditorState.transactionFilter.of((tr) => {
  const event = tr.annotation(Transaction.userEvent);
  if (!tr.docChanged || (event !== "input" && event !== "input.type") || !editorPrefs().smartKeys.smartIndent)
    return tr;
  const lines = new Set<number>();
  tr.changes.iterChanges((_from, _to, start, _end, inserted) => {
    const line = tr.newDoc.lineAt(start);
    const before = line.text.slice(0, start - line.from);
    if (inserted.lines > 1 ? !inserted.line(1).length && LONE_END.test(before) : TYPED_END.test(before + inserted))
      lines.add(line.from);
  });
  if (!lines.size) return tr;
  const { state } = tr;
  const cx = new IndentContext(state);
  const changes: ChangeSpec[] = [];
  for (const from of lines) {
    const line = state.doc.lineAt(from);
    if (syntaxTree(state).length < line.to) continue;
    const indent = closingIndent(cx, codeOf(state, line), line.number, "");
    const own = /^\s*/.exec(line.text)![0];
    if (indent !== undefined && indentString(state, indent) !== own)
      changes.push({ from, to: from + own.length, insert: indentString(state, indent) });
  }
  return changes.length ? [tr, { changes, sequential: true }] : tr;
});

export const shellIndent: Extension = [blockIndent, indentEnd];
