/** The variables a PostgreSQL routine's body sees at the caret: parameters, `DECLARE`s and loop variables. */
import { identName, type Token } from "./lexer";

export interface RoutineVariable {
  /** The name as it is written where it is declared, quotes included. */
  text: string;
  name: string;
  kind: "parameter" | "variable";
  /** The type as written; `null` for an `ALIAS`. */
  type: string | null;
  /** The table whose row it holds: `orders%ROWTYPE` or `orders`. A plain type's name lands here too. */
  row: { schema: string | null; name: string } | null;
}

const isP = (t: Token | undefined, p: string) => !!t && t.kind === "punct" && t.text === p;
const isW = (t: Token | undefined, ...w: string[]) => !!t && t.kind === "word" && w.includes(t.upper);
const isName = (t: Token | undefined): t is Token => t?.kind === "word" || t?.kind === "quoted";

/** Types of several words, by the words that may follow the first: such a parameter has no name. */
const LONG_TYPES: Record<string, string[]> = {
  DOUBLE: ["PRECISION"],
  CHARACTER: ["VARYING"],
  CHAR: ["VARYING"],
  BIT: ["VARYING"],
  NATIONAL: ["CHARACTER", "CHAR"],
  TIME: ["WITH", "WITHOUT"],
  TIMESTAMP: ["WITH", "WITHOUT"],
};

/** `name type …` at `t[0]`; the type ends at a default or a constraint. */
function declared(text: string, t: readonly Token[], kind: RoutineVariable["kind"]): RoutineVariable | null {
  const [name] = t;
  if (!isName(name)) return null;
  const from = isW(t[1], "CONSTANT") ? 2 : 1;
  let to = from;
  while (to < t.length && !isP(t[to], ":=") && !isP(t[to], "=") && !isW(t[to], "DEFAULT", "NOT", "COLLATE")) to++;
  const type = t.slice(from, to);
  if (!type.length) return null;
  const base = { text: name.text, name: identName(name), kind };
  if (type.some((x) => isW(x, "CURSOR"))) return { ...base, type: "cursor", row: null };
  if (isW(type[0], "ALIAS")) return { ...base, type: null, row: null };

  const rest = isP(type.at(-2), "%") && isW(type.at(-1), "ROWTYPE") ? type.slice(0, -2) : type;
  let row: RoutineVariable["row"] = null;
  if (rest.length === 1 && isName(rest[0])) row = { schema: null, name: identName(rest[0]) };
  else if (rest.length === 3 && isName(rest[0]) && isP(rest[1], ".") && isName(rest[2]))
    row = { schema: identName(rest[0]), name: identName(rest[2]) };
  return { ...base, type: text.slice(type[0]!.from, type.at(-1)!.to), row };
}

/** Index of the `)` that closes the `(` at `open`. */
function closing(t: readonly Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < t.length; i++) {
    if (isP(t[i], "(")) depth++;
    else if (isP(t[i], ")") && --depth === 0) return i;
  }
  return t.length;
}

/** The named parameters of `CREATE FUNCTION f(…) RETURNS TABLE (…)`; `head` ends before the body. */
export function routineParameters(text: string, head: readonly Token[]): RoutineVariable[] {
  const out: RoutineVariable[] = [];
  const list = (open: number) => {
    const end = closing(head, open);
    let start = open + 1;
    for (let i = start, depth = 0; i <= end; i++) {
      if (isP(head[i], "(")) depth++;
      else if (isP(head[i], ")") && i < end) depth--;
      if (i < end && (depth || !isP(head[i], ","))) continue;
      const item = head.slice(start, i);
      start = i + 1;
      const mode = (t: Token | undefined) => isW(t, "IN", "OUT", "INOUT", "VARIADIC");
      while (mode(item[0])) item.shift();
      // PostgreSQL also takes the mode after the name.
      if (mode(item[1])) item.splice(1, 1);
      const long = item[0]?.kind === "word" ? LONG_TYPES[item[0].upper] : undefined;
      if (!isName(item[1]) || isW(item[1], "DEFAULT", ...(long ?? []))) continue;
      const found = declared(text, item, "parameter");
      if (found) out.push(found);
    }
    return end;
  };
  const open = head.findIndex((t) => isP(t, "("));
  if (open < 0) return out;
  const end = list(open);
  if (isW(head[end + 1], "RETURNS") && isW(head[end + 2], "TABLE") && isP(head[end + 3], "(")) list(end + 3);
  return out;
}

/** What the blocks and loops around `caret` declare, innermost first. `t`: the tokens of the body. */
export function declaredVariables(text: string, t: readonly Token[], caret: number): RoutineVariable[] {
  type Scope = { kind: "block" | "loop" | "case"; vars: RoutineVariable[] };
  const scopes: Scope[] = [];
  /** Index where the declaration being read starts (−1: not in a `DECLARE`). */
  let declaration = -1;
  let loopVars: RoutineVariable[] = [];
  const closeTo = (kind: Scope["kind"]) => {
    const i = scopes.findLastIndex((s) => s.kind === kind);
    if (i >= 0) scopes.length = i;
  };
  for (let i = 0; i < t.length && t[i]!.to <= caret; i++) {
    const tok = t[i]!;
    if (isP(tok, ";")) {
      if (declaration >= 0) {
        const found = declared(text, t.slice(declaration, i), "variable");
        if (found) scopes.at(-1)!.vars.push(found);
        declaration = i + 1;
      }
    } else if (isW(tok, "DECLARE")) {
      if (declaration < 0) scopes.push({ kind: "block", vars: [] });
      declaration = i + 1;
    } else if (isW(tok, "BEGIN")) {
      if (declaration < 0) scopes.push({ kind: "block", vars: [] });
      declaration = -1;
    } else if (declaration >= 0) {
      continue;
    } else if (isW(tok, "FOR") && isName(t[i + 1])) {
      let j = i + 1;
      while (isName(t[j]) && isP(t[j + 1], ",")) j += 2;
      // Over the rows of a query the variable is a declared one.
      if (!isW(t[j + 1], "IN") || isW(t[j + 2], "SELECT", "WITH", "VALUES", "EXECUTE") || isP(t[j + 2], "(")) continue;
      let end = j + 2;
      while (end < t.length && !isW(t[end], "LOOP")) end++;
      // `1..10` is one number to the lexer, `a..b` has two dots.
      const counts = t
        .slice(j + 2, end)
        .some((x, k, all) => (x.kind === "number" && x.text.includes("..")) || (isP(x, ".") && isP(all[k + 1], ".")));
      loopVars = t
        .slice(i + 1, j + 1)
        .filter(isName)
        .map((x) => ({
          text: x.text,
          name: identName(x),
          kind: "variable",
          type: counts ? "integer" : "record",
          row: null,
        }));
    } else if (isW(tok, "CASE") && !isW(t[i - 1], "END")) {
      scopes.push({ kind: "case", vars: [] });
    } else if (isW(tok, "LOOP") && !isW(t[i - 1], "END")) {
      scopes.push({ kind: "loop", vars: loopVars });
      loopVars = [];
    } else if (isW(tok, "END") && !isW(t[i + 1], "IF")) {
      if (isW(t[i + 1], "LOOP")) closeTo("loop");
      else if (isW(t[i + 1], "CASE")) closeTo("case");
      else if (scopes.at(-1)?.kind === "case") scopes.pop();
      else closeTo("block");
    }
  }
  return scopes.reverse().flatMap((s) => s.vars);
}
