/**
 * Code › Unwrap/Remove (⇧⌘⌦): replaces the `if` / loop / `try` / `with` …
 * around the caret by the body the caret is in (an `else` / `catch` branch
 * keeps that branch). Works on the tree-sitter ancestor chain of the caret, so
 * every language with a grammar is covered.
 */
import type { EditorState, Text } from "@codemirror/state";
import { tx } from "@/platform/i18n";
import { stringContinuationLines } from "./reformatOnBrace";
import { documentLanguage } from "./renderedDocs";

export interface ChainNode {
  kind: string;
  from: number;
  to: number;
  /** Field name in the parent (`consequence`, `body`, `alternative`…). */
  field: string | null;
}

export interface UnwrapOption {
  label: string;
  /** The statement affected by the unwrap. */
  target: { from: number; to: number };
  /** Original range of the body that will be kept. */
  retained: { from: number; to: number } | null;
  from: number;
  to: number;
  insert: string;
}

const STATEMENTS = new Set([
  "if_statement",
  "if_expression",
  "if_let_expression",
  "for_statement",
  "for_in_statement",
  "for_of_statement",
  "enhanced_for_statement",
  "foreach_statement",
  "for_range_loop",
  "range_based_for_statement",
  "for_expression",
  "while_statement",
  "while_expression",
  "while_let_expression",
  "do_statement",
  "loop_expression",
  "try_statement",
  "try_with_resources_statement",
  "with_statement",
  "synchronized_statement",
  "unsafe_block",
  "lock_statement",
  "using_statement",
]);

const CLAUSES: Record<string, string> = {
  else_clause: "else",
  elif_clause: "elif",
  else_if_clause: "else if",
  catch_clause: "catch",
  except_clause: "except",
  finally_clause: "finally",
};

/** The child on the caret's path must be a body, not the condition / header. */
const HEADER_FIELDS = new Set([
  "condition",
  "left",
  "right",
  "value",
  "pattern",
  "initializer",
  "update",
  "resources",
  "parameters",
  "type",
  "name",
]);

function isBody(n: ChainNode): boolean {
  if (n.field && HEADER_FIELDS.has(n.field)) return false;
  return (
    /block|body|statement|compound|suite/.test(n.kind) ||
    n.field === "consequence" ||
    n.field === "alternative" ||
    n.field === "body"
  );
}

const leading = (s: string) => /^[ \t]*/.exec(s)![0];

/**
 * Body text without its braces, re-indented to `base`, and its original range. Lines that start
 * inside a multi-line string are part of its value and stay as they are.
 */
function unwrapBody(state: EditorState, body: ChainNode, base: string) {
  const { doc } = state;
  let from = body.from;
  let to = body.to;
  const raw = doc.sliceString(from, to);
  if (raw.startsWith("{") && raw.endsWith("}")) {
    from += 1;
    to -= 1;
  }
  const first = doc.lineAt(from);
  // Text after the opening brace (`{ // why`) has no indentation of its own.
  const inline = !!doc.sliceString(first.from, from).trim();
  if (!inline) from = first.from;
  const text = doc.sliceString(from, to);
  const inString = stringContinuationLines(state, from, to);
  const lines = text.split("\n").map((line, i) => ({
    text: inString.has(first.number + i + 1) ? line : line.trimEnd(),
    inString: inString.has(first.number + i),
    inline: inline && i === 0,
  }));
  while (lines.length && !lines[0]!.text.trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1]!.text.trim()) lines.pop();
  const indents = lines.filter((l) => l.text.trim() && !l.inString && !l.inline).map((l) => leading(l.text).length);
  const strip = indents.length ? Math.min(...indents) : 0;
  const retained = lines.length
    ? { from: from + text.length - text.trimStart().length, to: from + text.trimEnd().length }
    : null;
  const insert = lines
    .map((l) => {
      if (l.inString) return l.text;
      if (!l.text.trim()) return "";
      return base + (l.inline ? l.text.trimStart() : l.text.slice(strip));
    })
    .join("\n");
  return { insert, retained };
}

function keyword(doc: Text, n: ChainNode): string {
  return (
    /^[A-Za-z_]+/.exec(doc.sliceString(n.from, Math.min(n.to, n.from + 20)))?.[0] ??
    n.kind.replace(/_(statement|expression|block)$/, "")
  );
}

/** Nodes besides `STATEMENTS` and `CLAUSES` whose body may be one statement without braces. */
const CONTROL = new Set(["do_while_statement", "when_entry"]);
/** Kotlin nodes that hold a list of statements; anywhere else an `if` or `try` is a value. */
const KOTLIN_LISTS = new Set([
  "block",
  "lambda_literal",
  "source_file",
  "labeled_expression",
  "annotated_expression",
  "ERROR",
]);
/** Kotlin nodes where a value needs no parentheses, whatever its operators are. */
const KOTLIN_WHOLE_VALUES = new Set([
  "property_declaration",
  "assignment",
  "function_body",
  "return_expression",
  "throw_expression",
  "value_argument",
  "parenthesized_expression",
]);

/** What `parent` takes in the place of `target`: any statements, a single one or a block, or a value. */
function placeOf(target: ChainNode, parent: ChainNode | undefined, kotlin: boolean): "list" | "body" | "value" {
  if (!parent) return "list";
  const control = STATEMENTS.has(parent.kind) || parent.kind in CLAUSES || CONTROL.has(parent.kind);
  if (control && target.field !== "condition") return "body";
  return (kotlin ? !KOTLIN_LISTS.has(parent.kind) : target.field === "value") ? "value" : "list";
}

/** The loop whose header is all of `line`: the Kotlin grammar does not see its body on the next line. */
function loopHeader(line: string): "for" | "while" | null {
  const loop = /^\s*(?:\w+@\s*)?(for|while)\s*\(/.exec(line)?.[1] as "for" | "while" | undefined;
  if (!loop) return null;
  let depth = 0;
  for (let i = line.indexOf("("); i < line.length; i++) {
    if (line[i] === "(") depth++;
    else if (line[i] === ")" && !--depth) return line.slice(i + 1).trim() ? null : loop;
  }
  return null;
}

/** A comment that takes the rest of the line. */
const TRAILING_COMMENT = /^\s*(?:\/\/.*|\/\*(?:[^*]|\*(?!\/))*\*\/\s*)$/;

/** `statement` is the child of `body` the caret is in, `parent` the parent of `target`. Null when the body can't replace `target`. */
function replacement(
  state: EditorState,
  target: ChainNode,
  body: ChainNode,
  statement: ChainNode | undefined,
  parent: ChainNode | undefined,
): Pick<UnwrapOption, "from" | "to" | "insert" | "retained"> | null {
  const { doc } = state;
  const startLine = doc.lineAt(target.from);
  const endLine = doc.lineAt(target.to);
  const base = leading(startLine.text);
  const tail = doc.sliceString(target.to, endLine.to);
  const raw = doc.sliceString(body.from, body.to);
  const startsLine = !doc.sliceString(startLine.from, target.from).trim();
  const wholeLines = startsLine && !tail.trim();
  // Mid-line (`} else if (…) {…}`): the branch stays a braced block.
  const asBlock = { from: target.from, to: target.to, insert: raw, retained: { from: body.from, to: body.to } };
  // In Kotlin braces that follow no keyword make a lambda, which nothing calls.
  const kotlin = state.facet(documentLanguage) === "kotlin";
  if (raw.startsWith("{") && raw.endsWith("}")) {
    const inner = raw.slice(1, -1).trim();
    const single = statement
      ? doc.sliceString(statement.from, statement.to) === inner && !/comment/.test(statement.kind)
      : /^[^\n;{}/=]+$/.test(inner);
    let place = placeOf(target, parent, kotlin);
    const loop =
      kotlin && place === "list" && startsLine && startLine.number > 1
        ? loopHeader(doc.line(startLine.number - 1).text)
        : null;
    if (loop) place = "body";
    if (place === "value" && kotlin) {
      if (!single || (statement && /assignment|declaration|_statement$/.test(statement.kind))) return null;
      const { insert, retained } = unwrapBody(state, body, base);
      const value = insert.trimStart();
      const whole = KOTLIN_WHOLE_VALUES.has(parent!.kind) || /^\w+$/.test(value);
      return { from: target.from, to: target.to, insert: whole ? value : `(${value})`, retained };
    }
    // Without braces only the first statement would belong to the loop or branch around, and an `else` after it
    // could go to another `if`.
    const alone =
      single && statement && !STATEMENTS.has(statement.kind) && !/declaration|function/.test(statement.kind);
    // The `while (…)` line may also end a `do`, and what follows that is no block.
    if (place === "body" && !(alone && wholeLines)) return loop === "while" ? null : asBlock;
    if (place === "value" && (!single || inner.endsWith(";"))) return asBlock;
    if (place === "list" && kotlin && !wholeLines) {
      const { insert, retained } = unwrapBody(state, body, base);
      // The rest of the line must not end up in a comment that ends the body.
      const ending = /\/\/.*$/.test(insert) && tail.trim() && !TRAILING_COMMENT.test(tail) ? `\n${base}` : "";
      return { from: target.from, to: target.to, insert: insert.trimStart() + ending, retained };
    }
  }
  if (wholeLines) {
    const { insert, retained } = unwrapBody(state, body, base);
    // An empty body removes the statement's lines altogether.
    if (!retained) {
      const to = endLine.number < doc.lines ? endLine.to + 1 : endLine.to;
      const from = to === endLine.to && startLine.number > 1 ? startLine.from - 1 : startLine.from;
      return { from, to, insert, retained };
    }
    return { from: startLine.from, to: endLine.to, insert, retained };
  }
  return asBlock;
}

/**
 * Unwrap options for a caret whose tree-sitter chain is `chain`
 * (innermost first), innermost statement first.
 */
export function unwrapOptions(state: EditorState, chain: readonly ChainNode[]): UnwrapOption[] {
  const out: UnwrapOption[] = [];
  const seen = new Set<string>();
  for (let i = 1; i < chain.length; i++) {
    const w = chain[i]!;
    const child = chain[i - 1]!;
    const clause = CLAUSES[w.kind];
    if (!clause && !STATEMENTS.has(w.kind)) continue;
    if (!isBody(child)) continue;
    let target = i;
    let label = clause ?? keyword(state.doc, w);
    if (clause) {
      target = chain.findIndex((n, k) => k > i && STATEMENTS.has(n.kind));
      if (target < 0) continue;
      // Python / Rust `elif` / `else if` chains: the whole `if` goes.
    } else if (child.field === "alternative") label = "else";
    const { from, to } = chain[target]!;
    const key = `${from}:${to}:${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const change = replacement(state, chain[target]!, child, chain[i - 2], chain[target + 1]);
    if (!change) continue;
    out.push({
      label: tx`Unwrap '${label}'`,
      target: { from, to },
      ...change,
    });
  }
  return out;
}
