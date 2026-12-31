/**
 * Function, procedure and `DO` bodies of PostgreSQL. A dollar-quoted body is one string to the
 * lexer; here it is SQL or PL/pgSQL again, cut to the statement around the caret. Purely lexical,
 * like the caret analysis that reads the result.
 */
import { identName, lex, stringAt, type Lexed, type Token } from "./lexer";
import { declaredVariables, routineParameters, type RoutineVariable } from "./plpgsqlVariables";

/** What a PL/pgSQL statement may start with at the caret, or what stands there instead of one. */
export type RoutinePlace =
  /** Before `DECLARE` or `BEGIN`. */
  | "body"
  | "statement"
  /** After `RETURN QUERY`, `FOR r IN` or a cursor's `FOR`. */
  | "query"
  /** In `DECLARE`, before a variable's name. */
  | "declare"
  /** In `DECLARE`, after a variable's name. */
  | "type"
  /** After `EXCEPTION WHEN`. */
  | "exception"
  /** After a bare `END`. */
  | "end"
  /** After `SELECT … INTO`: a variable, not a table. */
  | "target";

export interface RoutineStatement {
  /** The statement's tokens at their offsets in the whole text, without PL/pgSQL's `INTO` targets. */
  lexed: Lexed;
  /** `null`: inside a statement. */
  place: RoutinePlace | null;
  /** The keyword that ends the condition or loop head at the caret. */
  closer: "THEN" | "LOOP" | null;
  /** Parameters and variables the caret sees, innermost first; one name appears once. */
  variables: RoutineVariable[];
  /** `false`: a body written in SQL. */
  plpgsql: boolean;
  /** Keyword case the body is written in, or its `CREATE` while the body is empty. */
  lowerKeywords: boolean;
}

const isP = (t: Token | undefined, p: string) => !!t && t.kind === "punct" && t.text === p;
const isW = (t: Token | undefined, ...w: string[]) => !!t && t.kind === "word" && w.includes(t.upper);

/** The language named by `LANGUAGE x`; a routine still being typed counts as PL/pgSQL. */
function languageOf(statement: readonly Token[]): string {
  const i = statement.findIndex((t) => isW(t, "LANGUAGE"));
  const name = i < 0 ? undefined : statement[i + 1];
  if (!name) return "plpgsql";
  return (name.kind === "string" ? name.text.slice(1, -1) : identName(name)).toLowerCase();
}

/** The body containing `pos`, when it belongs to a routine in SQL or PL/pgSQL. */
function bodyAt(text: string, pos: number, lexed: Lexed) {
  const body = stringAt(lexed, pos);
  const tag = body && /^\$[^$]*\$/.exec(body.text)?.[0];
  if (!tag) return null;
  const { tokens } = lexed;
  const at = tokens.indexOf(body);
  let a = at;
  while (a > 0 && !isP(tokens[a - 1], ";")) a--;
  let b = at;
  while (b < tokens.length && !isP(tokens[b], ";")) b++;

  const routine =
    isW(tokens[a], "CREATE") && isW(tokens[a + (isW(tokens[a + 1], "OR") ? 3 : 1)], "FUNCTION", "PROCEDURE");
  if (!(routine && isW(tokens[at - 1], "AS")) && !isW(tokens[a], "DO")) return null;
  const language = languageOf(tokens.slice(a, b));
  if (language !== "plpgsql" && language !== "sql") return null;

  const from = body.from + tag.length;
  const to = body.text.length >= tag.length * 2 && body.text.endsWith(tag) ? body.to - tag.length : body.to;
  if (pos < from || pos > to) return null;
  const inner = lex(text.slice(from, to), "postgres");
  const shift = <T extends { from: number; to: number }>(x: T): T => ({ ...x, from: x.from + from, to: x.to + from });
  return {
    plpgsql: language === "plpgsql",
    opening: tokens[a]!,
    parameters: routine ? routineParameters(text, tokens.slice(a, at)) : [],
    lexed: { tokens: inner.tokens.map(shift), comments: inner.comments.map(shift) },
  };
}

/** A stretch of tokens between two places where PL/pgSQL starts something new. */
interface Segment {
  start: number;
  end: number;
  place: RoutinePlace;
  closer: RoutineStatement["closer"];
}

function segmentAt(t: readonly Token[], caret: number): Segment {
  let seg: Omit<Segment, "end"> = { start: 0, place: "body", closer: null };
  let declaring = false;
  // Open `CASE`s: a statement's branches hold statements, an expression's do not.
  const cases: Array<"statement" | "expression"> = [];
  const next = (start: number, place: RoutinePlace, closer: Segment["closer"] = null) => {
    seg = { start, place, closer };
  };
  for (let i = 0; i < t.length; i++) {
    const tok = t[i]!;
    const typed = tok.from >= caret;
    const first = i === seg.start;
    const inExpression = cases.at(-1) === "expression";
    const head = t[seg.start];
    if (isP(tok, ";")) {
      if (typed) return { ...seg, end: i };
      while (cases.at(-1) === "expression") cases.pop();
      next(i + 1, declaring ? "declare" : "statement");
    } else if (tok.kind !== "word") {
      // `<<label>>` stands before a statement.
      if (!typed && isP(tok, ">") && isP(t[i - 1], ">") && isP(head, "<") && isP(t[seg.start + 1], "<"))
        next(i + 1, "statement");
    } else if (tok.upper === "CASE") {
      if (!isW(t[i - 1], "END")) cases.push(first ? "statement" : "expression");
      if (first) seg.closer = "THEN";
      else if (cases.at(-1) === "statement" && isW(t[i - 1], "END")) cases.pop();
    } else if (tok.upper === "END" && inExpression) {
      cases.pop();
    } else if (tok.upper === "END" && (typed || !first)) {
      if (typed) return { ...seg, end: i };
      next(i, "statement");
    } else if ((tok.upper === "THEN" || tok.upper === "ELSE") && !inExpression && !isW(head, "MERGE")) {
      if (typed) return { ...seg, end: i };
      next(i + 1, "statement");
    } else if (tok.upper === "LOOP" && !isW(t[i - 1], "END")) {
      if (typed) return { ...seg, end: i };
      next(i + 1, "statement");
    } else if (typed) {
      continue;
    } else if (first && isW(tok, "DECLARE", "BEGIN")) {
      declaring = tok.upper === "DECLARE";
      next(i + 1, declaring ? "declare" : "statement");
    } else if (first && tok.upper === "EXCEPTION") {
      next(i + 1, "statement");
    } else if (first && isW(tok, "IF", "ELSIF", "ELSEIF", "WHEN")) {
      seg.closer = "THEN";
      if (tok.upper === "WHEN" && !cases.length) seg.place = "exception";
    } else if (first && isW(tok, "WHILE", "FOR", "FOREACH")) {
      seg.closer = "LOOP";
    } else if (
      (tok.upper === "IN" && isW(head, "FOR") && seg.place !== "query") ||
      (tok.upper === "QUERY" && isW(head, "RETURN") && i === seg.start + 1) ||
      (tok.upper === "FOR" && (isW(head, "OPEN") || (declaring && t.slice(seg.start, i).some((x) => isW(x, "CURSOR")))))
    ) {
      next(i + 1, "query", seg.closer);
    }
  }
  return { ...seg, end: t.length };
}

/** `SELECT … INTO [STRICT] a, b`: the targets are variables. `INSERT INTO` and `MERGE INTO` name a table. */
function withoutTargets(t: Token[], caret: number): { tokens: Token[]; target: boolean } {
  const out: Token[] = [];
  let target = false;
  for (let i = 0; i < t.length; i++) {
    if (!isW(t[i], "INTO") || isW(t[i - 1], "INSERT", "MERGE")) {
      out.push(t[i]!);
      continue;
    }
    let j = i + 1;
    if (isW(t[j], "STRICT")) j++;
    const isName = (x: Token | undefined) => x?.kind === "quoted" || (x?.kind === "word" && !isW(x, "FROM"));
    for (;;) {
      if (!isName(t[j]) || t[j]!.from >= caret) break;
      j++;
      if (!isP(t[j], ",") && !isP(t[j], ".")) break;
      j++;
    }
    const last = t[j - 1]!;
    if (t[i]!.from < caret && last.to <= caret && !(t[j] && t[j]!.from < caret))
      target ||= isW(last, "INTO", "STRICT") || isP(last, ",") || isP(last, ".");
    i = j - 1;
  }
  return { tokens: out, target };
}

/** The statement at `pos` when it lies in a routine's body; `caret` is where the word being typed starts. */
export function routineStatementAt(text: string, pos: number, caret: number, lexed: Lexed): RoutineStatement | null {
  const body = bodyAt(text, pos, lexed);
  if (!body) return null;
  const word = body.lexed.tokens.find((t) => t.kind === "word" && t.from !== caret) ?? body.opening;
  const { plpgsql } = body;
  const lowerKeywords = word.text === word.text.toLowerCase();
  if (!plpgsql)
    return { lexed: body.lexed, place: null, closer: null, variables: body.parameters, plpgsql, lowerKeywords };

  const { start, end, place, closer } = segmentAt(body.lexed.tokens, caret);
  const all = body.lexed.tokens.slice(start, end);
  const { tokens, target } = withoutTargets(all, caret);
  const before = all.filter((t) => t.to <= caret);
  let at: RoutinePlace | null = before.length ? null : place;
  if (place === "declare" && before.length && before.slice(1).every((t) => isW(t, "CONSTANT"))) at = "type";
  else if (place === "exception" && before.length === 1) at = place;
  else if (before.length === 1 && isW(before[0], "END")) at = "end";
  else if (target) at = "target";

  const variables: RoutineVariable[] = [];
  for (const v of [...declaredVariables(text, body.lexed.tokens, caret), ...body.parameters])
    if (!variables.some((x) => x.name.toLowerCase() === v.name.toLowerCase())) variables.push(v);
  return { lexed: { tokens, comments: body.lexed.comments }, place: at, closer, variables, plpgsql, lowerKeywords };
}
