/**
 * Code › Unwrap/Remove (⇧⌘⌦): replaces the `if` / loop / `try` / `with` …
 * around the caret by the body the caret is in (an `else` / `catch` branch
 * keeps that branch). Works on the tree-sitter ancestor chain of the caret, so
 * every language with a grammar is covered.
 */
import type { EditorState, Text } from "@codemirror/state";
import { tx } from "@/platform/i18n";
import { literalAt } from "./literals";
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
  // Lua.
  elseif_statement: "elseif",
  else_statement: "else",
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

/** Shell grammars whose branches are not nodes: their commands sit right in the `if`, next to the condition. */
const NO_BRANCH_NODES = new Set(["shellscript", "fish"]);

function isBody(n: ChainNode, language: string): boolean {
  if (n.kind in CLAUSES || (n.field && HEADER_FIELDS.has(n.field))) return false;
  if (NO_BRANCH_NODES.has(language)) return n.field === "body";
  return (
    /block|body|statement|compound|suite/.test(n.kind) ||
    n.field === "consequence" ||
    n.field === "alternative" ||
    n.field === "body"
  );
}

const leading = (s: string) => /^[ \t]*/.exec(s)![0];

/** The markup between two pieces of PHP, with the tags around it. */
const MARKUP = /^\?>[^]*?<\?(?:php\b|(?!=|xml\b))/i;

/** The code of `body`: without its braces, or with the comments next to it when it has none. */
function bodyRange(state: EditorState, body: ChainNode): { from: number; to: number; delimited: boolean } {
  const { from, to } = body;
  const raw = state.doc.sliceString(from, to);
  if (raw.startsWith("{") && raw.endsWith("}")) return { from: from + 1, to: to - 1, delimited: true };
  // PHP's `if (…): … endif;`. The comments and the markup after the last statement are outside the node.
  if (body.kind === "colon_block") {
    let end = skipComments(state, to, 1);
    for (let markup: RegExpExecArray | null; (markup = MARKUP.exec(state.doc.sliceString(end)));)
      end = skipComments(state, end + markup[0].length, 1);
    return { from: from + 1, to: end, delimited: true };
  }
  if (body.kind === "do_group") return { from: from + "do".length, to: to - "done".length, delimited: true };
  // The body starts at its first statement, and in Lua it also ends at the last one.
  const lua = state.facet(documentLanguage) === "lua";
  return {
    from: skipComments(state, from - 1, -1) + 1,
    to: lua ? skipComments(state, to, 1) : to,
    delimited: false,
  };
}

/**
 * Body text without its braces, re-indented to `base`, and its original range. Lines that start
 * inside a multi-line string are part of its value and stay as they are.
 */
function unwrapBody(state: EditorState, body: ChainNode, base: string) {
  const { doc } = state;
  const range = bodyRange(state, body);
  const { to, delimited } = range;
  let { from } = range;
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
  // Without braces the first statement sets the indentation; a comment may have less.
  const start = doc.lineAt(body.from);
  const own = delimited || doc.sliceString(start.from, body.from).trim() ? null : body.from - start.from;
  const strip = own ?? (indents.length ? Math.min(...indents) : 0);
  const retained = lines.length
    ? { from: from + text.length - text.trimStart().length, to: from + text.trimEnd().length }
    : null;
  const insert = lines
    .map((l) => {
      if (l.inString) return l.text;
      if (!l.text.trim()) return "";
      return base + (l.inline ? l.text.trimStart() : l.text.slice(Math.min(strip, leading(l.text).length)));
    })
    .join("\n");
  return { insert, retained };
}

/** The first character from `pos` on, going by `step`, that is not blank, `;` or in a comment. */
function skipComments(state: EditorState, pos: number, step: 1 | -1): number {
  const { doc } = state;
  for (; pos >= 0 && pos < doc.length; pos += step) {
    if (/[\s;]/.test(doc.sliceString(pos, pos + 1))) continue;
    const literal = literalAt(state, pos);
    if (literal?.kind !== "comment") break;
    pos = step > 0 ? literal.to - 1 : literal.from;
  }
  return pos;
}

/**
 * The block around `body`, which the Swift grammar gives without its braces and the comments next to
 * them. Null when the text around `body` is not a block.
 */
function swiftBlock(state: EditorState, body: ChainNode): ChainNode | null {
  const from = skipComments(state, body.from - 1, -1);
  const to = skipComments(state, body.to, 1) + 1;
  const raw = from < 0 ? "" : state.doc.sliceString(from, to);
  return raw.startsWith("{") && raw.endsWith("}") ? { ...body, from, to } : null;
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

/** Swift nodes that hold a list of statements; anywhere else but after `else` an `if` is a value. */
const SWIFT_LISTS = new Set(["statements", "source_file", "ERROR"]);
/** Swift statements that have no value; an `if` or `switch` may have one. */
const SWIFT_NO_VALUE = /^(?:throw|return|break|continue|fallthrough|for|while|repeat|do|guard|defer)\b/;
/** A Swift label before a statement, and the statements that can have one. */
const SWIFT_LABEL = /[\p{L}_][\p{L}\p{N}_]*\s*:\s*$/u;
const SWIFT_LABELLED = /^(?:for|while|repeat|if|switch|do)\b/;

/** Shell nodes that make one command of the ones in them. */
const SHELL_COMMANDS = new Set(["pipeline", "list", "redirected_statement", "negated_command"]);

/** What `parent` takes in the place of `target`: any statements, a single one or a block, or a value. */
function placeOf(target: ChainNode, parent: ChainNode | undefined, language: string): "list" | "body" | "value" {
  if (!parent) return "list";
  const control = STATEMENTS.has(parent.kind) || parent.kind in CLAUSES || CONTROL.has(parent.kind);
  if (control && target.field !== "condition") return "body";
  if (language === "swift") return SWIFT_LISTS.has(parent.kind) ? "list" : "value";
  return (language === "kotlin" ? !KOTLIN_LISTS.has(parent.kind) : target.field === "value") ? "value" : "list";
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
  // In Kotlin and Swift braces that follow no keyword make a lambda, which nothing calls.
  const language = state.facet(documentLanguage);
  const kotlin = language === "kotlin";
  const swift = language === "swift";
  /** Puts `insert` in the place of `target`; the rest of the line must not end up in a comment that ends the body. */
  const inLine = (insert: string, retained: UnwrapOption["retained"], from = target.from) => {
    const breaks = /\/\/.*$/.test(insert) && tail.trim() && !TRAILING_COMMENT.test(tail);
    // Swift takes no `;` at the start of a line.
    const to = target.to + (breaks && swift ? /^\s*;?\s*/.exec(tail)![0].length : 0);
    return { from, to, insert: insert.trimStart() + (breaks ? `\n${base}` : ""), retained };
  };
  if (raw.startsWith("{") && raw.endsWith("}")) {
    const inner = swift && statement ? doc.sliceString(statement.from, statement.to) : raw.slice(1, -1).trim();
    const single = statement
      ? !/comment/.test(statement.kind) &&
        (swift
          ? skipComments(state, statement.from - 1, -1) === body.from &&
            skipComments(state, statement.to, 1) === body.to - 1
          : doc.sliceString(statement.from, statement.to) === inner)
      : /^[^\n;{}/=]+$/.test(inner);
    let place = placeOf(target, parent, language);
    const loop =
      kotlin && place === "list" && startsLine && startLine.number > 1
        ? loopHeader(doc.line(startLine.number - 1).text)
        : null;
    if (loop) place = "body";
    // `else if`: the branch follows the `else`.
    if (place === "body" && swift) return asBlock;
    if (place === "value" && (kotlin || swift)) {
      if (!single || (statement && /assignment|declaration/.test(statement.kind))) return null;
      if (swift ? SWIFT_NO_VALUE.test(inner) : statement && /_statement$/.test(statement.kind)) return null;
      const { insert, retained } = unwrapBody(state, body, base);
      const value = insert.trimStart();
      // Swift takes an `if` only as a whole value.
      if (swift) return inLine(insert, retained);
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
    if (place === "list" && (kotlin || swift) && !wholeLines) {
      const { insert, retained } = unwrapBody(state, body, base);
      const label = swift ? SWIFT_LABEL.exec(doc.sliceString(parent?.from ?? 0, target.from))?.[0] : null;
      const start = target.from - (label?.length ?? 0);
      const dropLabel = label && !literalAt(state, start) && !(single && SWIFT_LABELLED.test(inner));
      return inLine(insert, retained, dropLabel ? start : target.from);
    }
  }
  // The shell has nothing to put in the place of a loop that is part of a longer command.
  if (body.kind === "do_group" && (!wholeLines || SHELL_COMMANDS.has(parent?.kind ?? ""))) return null;
  if (body.kind === "colon_block") {
    if (placeOf(target, parent, language) === "body") return null;
    if (!wholeLines) {
      const { insert, retained } = unwrapBody(state, body, base);
      return inLine(insert, retained);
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
  const language = state.facet(documentLanguage);
  const swift = language === "swift";
  for (let i = 1; i < chain.length; i++) {
    const w = chain[i]!;
    let child = chain[i - 1]!;
    const clause = swift && w.kind === "catch_block" ? "catch" : CLAUSES[w.kind];
    if (!clause && !STATEMENTS.has(w.kind)) continue;
    if (!isBody(child, language)) continue;
    // The Swift grammar puts the `catch` blocks right in the `do`, which goes with the block itself.
    if (swift && child.kind === "catch_block") continue;
    if (swift && child.kind === "statements") {
      const block = swiftBlock(state, child);
      if (!block) continue;
      child = block;
    }
    let target = i;
    let label = clause ?? keyword(state.doc, w);
    if (clause) {
      target = chain.findIndex((n, k) => k > i && STATEMENTS.has(n.kind));
      if (target < 0) continue;
      // Python / Rust `elif` / `else if` chains: the whole `if` goes.
    } else if (
      child.field === "alternative" ||
      // The Swift grammar has no fields for the branches.
      (swift && /\belse\s*$/.test(state.doc.sliceString(w.from, child.from)))
    )
      label = "else";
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
