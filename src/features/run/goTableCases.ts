export interface Token {
  text: string;
  line: number;
  literal?: string;
}

/** Tokens of a Go file and the bracket pairs in them, from the opening one to the closing one. */
interface GoSource {
  tokens: Token[];
  pairs: Map<number, number>;
}

/** Tokens from the first index up to the second. */
type Range = readonly [start: number, end: number];

interface Field {
  name: string;
  type: string;
}

/** A piece of a subtest name: fixed text, or a loop variable (or its field) and the verb that prints it. */
type Part = string | { variable: string; field?: string; verb?: string };

const INTEGER = /^(?:u?int(?:8|16|32|64)?|byte|rune|uintptr)$/;

/** The `{` of the body of the `for` at `loop`. */
export function loopBody({ tokens, pairs }: GoSource, loop: number): number {
  let brace = loop + 1;
  while (brace < tokens.length && tokens[brace]!.text !== "{") brace++;
  // `range []T{…} {`: the literal's braces come before the body's. A `{` on a later line is a new block.
  for (let end = pairs.get(brace); end !== undefined; end = pairs.get(brace)) {
    const next = tokens[end + 1];
    if (next?.text !== "{" || next.line !== tokens[end]!.line) break;
    brace = end + 1;
  }
  return brace;
}

/** The parts of `range` between `separator`s that aren't inside brackets; a trailing separator adds none. */
export function split({ tokens, pairs }: GoSource, [start, end]: Range, separator: string): Range[] {
  const out: Range[] = [];
  let from = start;
  for (let i = start; i < end; i++) {
    if (tokens[i]!.text === separator) {
      out.push([from, i]);
      from = i + 1;
    } else i = pairs.get(i) ?? i;
  }
  if (from < end) out.push([from, end]);
  return out;
}

const textOf = ({ tokens }: GoSource, [start, end]: Range) =>
  tokens
    .slice(start, end)
    .map((token) => token.text)
    .join("");

/** The value of a string constant: one literal, or several joined with `+`. */
export function stringConstant(source: GoSource, range: Range): string | undefined {
  const parts = split(source, range, "+").map(([start, end]) =>
    end === start + 1 ? source.tokens[start]!.literal : undefined,
  );
  return parts.length && parts.every((part) => part !== undefined) ? parts.join("") : undefined;
}

/** The parts of a subtest name, or null when it isn't made of literals and loop variables only. */
function nameParts(source: GoSource, range: Range): Part[] | null {
  const { tokens, pairs } = source;
  const out: Part[] = [];
  for (const [start, end] of split(source, range, "+")) {
    const token = tokens[start];
    if (!token || start === end) return null;
    if (textOf(source, [start, start + 4]) === "fmt.Sprintf(" && pairs.get(start + 3) === end - 1) {
      const [format, ...args] = split(source, [start + 4, end - 1], ",");
      const text = format && stringConstant(source, format);
      if (text === undefined) return null;
      for (const piece of text.match(/%[^]?|[^%]+/g) ?? []) {
        if (!piece.startsWith("%") || piece === "%%") {
          out.push(piece === "%%" ? "%" : piece);
          continue;
        }
        const arg = args.shift();
        const value = arg && variable(source, arg);
        if (!value || !/^%[sdv]$/.test(piece)) return null;
        out.push({ ...value, verb: piece[1] });
      }
      if (args.length) return null;
    } else {
      const part = end === start + 1 && token.literal !== undefined ? token.literal : variable(source, [start, end]);
      if (part === null) return null;
      out.push(part);
    }
  }
  return out;
}

/** Whether the variable (or the field of it) that starts at `i` gets another value there: `v = `, `v++`, `v, err := `. */
function assigned(source: GoSource, i: number, field?: string): boolean {
  const { tokens } = source;
  if (tokens[i - 1]?.text === ".") return false;
  const [name, line] = [tokens[i]!.text, tokens[i]!.line];
  let at = i + 1;
  if (tokens[at]?.text === ".") {
    if (tokens[at + 1]?.text !== field) return false;
    at += 2;
  }
  // `v := v` keeps the value.
  const after = tokens[at + 2];
  if (tokens[at]?.text === ":=" && tokens[at + 1]?.text === name && (after?.line !== line || after.text === ";"))
    return false;
  while (tokens[at]?.text === ",") for (at += 2; tokens[at]?.text === ".";) at += 2;
  const operator = textOf(source, [at, at + 3]);
  return /^(?::=|=(?!=)|\+\+|--|(?:<<|>>|&\^|[-+*/%|&^])=)/.test(operator);
}

/** `tt` or `tt.name`. */
function variable({ tokens }: GoSource, [start, end]: Range): { variable: string; field?: string } | null {
  const name = tokens[start]!.text;
  if (!/^[\p{L}_]/u.test(name)) return null;
  if (end === start + 1) return { variable: name };
  const field = end === start + 3 && tokens[start + 1]!.text === "." ? tokens[start + 2]!.text : "";
  return /^[\p{L}_]/u.test(field) ? { variable: name, field } : null;
}

/** The fields of the struct whose `{` is at `open`, in order. An embedded one counts, with no usable type. */
function structFields({ tokens, pairs }: GoSource, open: number): Field[] {
  const close = pairs.get(open) ?? open;
  const out: Field[] = [];
  let i = open + 1;
  while (i < close) {
    if (tokens[i]!.text === ";") {
      i++;
      continue;
    }
    const names = [tokens[i]!.text];
    let at = i + 1;
    while (tokens[at]?.text === ",") {
      names.push(tokens[at + 1]!.text);
      at += 2;
    }
    const type: string[] = [];
    // The declaration ends with the line, unless a bracket is open.
    let { line } = tokens[at - 1]!;
    while (at < close && tokens[at]!.line === line && tokens[at]!.text !== ";") {
      const last = pairs.get(at) ?? at;
      if (tokens[at]!.literal === undefined) type.push(...tokens.slice(at, last + 1).map((token) => token.text));
      line = tokens[last]!.line;
      at = last + 1;
    }
    out.push(...names.map((name) => ({ name, type: type.join("") })));
    i = at;
  }
  return out;
}

/** Visits the tokens before `from` down to `to` that are in scope at `from`: not the ones in closed brackets. */
function findBack<T>(
  { tokens, pairs }: GoSource,
  from: number,
  to: number,
  visit: (i: number) => T | undefined,
): T | undefined {
  const opens = new Map([...pairs].map(([open, close]) => [close, open]));
  for (let i = from - 1; i >= to; i--) {
    i = opens.get(i) ?? i;
    if (tokens[i] === undefined) return undefined;
    const found = visit(i);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The fields of the struct type `name` as seen from `at`, inside the function that starts at `scope`. */
function namedFields(source: GoSource, name: string, at: number, scope: number): Field[] | undefined {
  const { tokens, pairs } = source;
  /** The type declared as `name` by the `type` at `i`, alone or in a group. */
  const declared = (i: number) => {
    if (tokens[i]?.text !== "type") return undefined;
    if (tokens[i + 1]?.text !== "(") return tokens[i + 1]?.text === name ? i + 2 : undefined;
    for (let n = i + 2; n < (pairs.get(i + 1) ?? 0); n = (pairs.get(n) ?? n) + 1)
      // A name comes first on its line; anything else there is part of a type.
      if (tokens[n]!.text === name && (tokens[n]!.line > tokens[n - 1]!.line || n === i + 2)) return n + 1;
    return undefined;
  };
  let type = findBack(source, at, scope, declared);
  for (let i = 0; type === undefined && i < tokens.length; i = (pairs.get(i) ?? i) + 1) type = declared(i);
  return type !== undefined && tokens[type]?.text === "struct" && tokens[type + 1]?.text === "{"
    ? structFields(source, type + 1)
    : undefined;
}

/** A subtest named by a table: its lines, and the token its row starts at. */
export interface TableCase {
  line: number;
  endLine?: number;
  row: number;
  name: string;
  /** The rows run in order and none is skipped, so a repeated name has a known number. */
  ordered?: boolean;
}

/** Whether the code at `to` always runs, once, when the block with `from` in it does. */
export function runsOnce({ tokens, pairs }: GoSource, from: number, to: number): boolean {
  for (let i = from; i < to; i++) {
    if (/^(?:continue|break)$/.test(tokens[i]!.text)) return false;
    if (tokens[i]!.text === "{" && (pairs.get(i) ?? to) >= to) return false;
  }
  return true;
}

/** Whether nothing but `append`, `len` and loops use the table `variable` between `from` and `to`. */
function unchanged({ tokens }: GoSource, variable: string, from: number, to: number): boolean {
  for (let i = from; i < to; i++) {
    if (tokens[i]!.text !== variable || tokens[i - 1]?.text === ".") continue;
    const [before, after] = [tokens[i - 1]?.text, tokens[i + 1]?.text];
    const callee = before === "(" ? tokens[i - 2]?.text : before;
    const kept =
      (callee === "append" && after === ",") ||
      (callee === "len" && after === ")") ||
      (callee === "range" && after === "{") ||
      (after === "=" && tokens[i + 2]?.text === "append" && tokens[i + 4]?.text === variable);
    if (!kept) return false;
  }
  return true;
}

/**
 * The names a table test gives its subtests, each with the line its first part is on in the table.
 * `name` is the first argument of `t.Run`, or the start of it, `start` the function or callback that
 * call is in and `scope` the top-level function. Cases whose name isn't known without running the
 * test are left out. `variable` holds the table, when it isn't in the loop itself; there is no
 * result when the table isn't known.
 */
export function tableCases(
  source: GoSource,
  name: Range,
  start: number,
  scope: number,
): { cases: TableCase[]; variable?: string } | undefined {
  const { tokens, pairs } = source;
  const parts = nameParts(source, name);
  const used = new Set(parts?.flatMap((part) => (typeof part === "string" ? [] : [part.variable])));
  if (!parts || !used.size) return undefined;

  // `for key, item := range table {`, the innermost loop that declares one of the variables.
  let loop = name[0] - 1;
  let key: string | undefined;
  let item: string | undefined;
  for (; loop >= start; loop--) {
    if (tokens[loop]!.text !== "for" || (pairs.get(loopBody(source, loop)) ?? 0) < name[0]) continue;
    key = tokens[loop + 1]?.text;
    item = tokens[loop + 2]?.text === "," ? tokens[loop + 3]?.text : undefined;
    if (used.has(key!) || (item && used.has(item))) break;
  }
  if (loop < start || [...used].some((variable) => variable !== key && variable !== item)) return undefined;
  const range = loop + (item ? 4 : 2);
  if (tokens[range]?.text !== ":=" || tokens[range + 1]?.text !== "range") return undefined;
  const body = loopBody(source, loop);
  for (const part of parts)
    for (let i = body; typeof part !== "string" && i < name[0]; i++)
      if (tokens[i]!.text === part.variable && assigned(source, i, part.field)) return undefined;

  // The table: a literal in the loop itself, or the variable that holds one.
  let table = range + 2;
  const variable = body === table + 1 ? tokens[table]!.text : undefined;
  if (variable)
    table =
      findBack(source, loop, scope, (i) => {
        // A parameter of the function around the loop.
        const end = pairs.get(i) ?? i;
        if (tokens[i]!.text === "(" && (tokens[i - 1]?.text === "func" || tokens[i - 2]?.text === "func")) {
          let block = end;
          while (block < loop && tokens[block]!.text !== "{") block++;
          const names = split(source, [i + 1, end], ",").map(([at]) => tokens[at]?.text);
          return (pairs.get(block) ?? 0) > loop && names.includes(variable) ? -1 : undefined;
        }
        if (tokens[i]!.text !== variable || (tokens[i - 1]?.text !== "var" && !assigned(source, i))) return undefined;
        // `tests = append(tests, …)` keeps the rows there are.
        if (textOf(source, [i + 1, i + 5]) === `=append(${variable}`) return undefined;
        return /^:?=$/.test(tokens[i + 1]!.text) && tokens[i - 1]?.text !== "," ? i + 2 : -1;
      }) ?? -1;
  const isMap = tokens[table]?.text === "map";
  const bracket = isMap ? table + 1 : table;
  if (tokens[bracket]?.text !== "[" || !pairs.has(bracket)) return undefined;
  let element = pairs.get(bracket)! + 1;
  if (tokens[element]?.text === "*") element++;
  const anonymous = tokens[element]?.text === "struct";
  let open = anonymous ? (pairs.get(element + 1) ?? tokens.length) + 1 : element;
  while (!anonymous && /^[\p{L}_.]/u.test(tokens[open]?.text ?? "")) open++;
  if (tokens[open]?.text !== "{" || !pairs.has(open)) return undefined;
  if (variable && !unchanged(source, variable, pairs.get(open)!, loop)) return undefined;
  const type = textOf(source, [element, open]);
  const fields = anonymous ? structFields(source, element + 1) : namedFields(source, type, open, scope);
  const keyType = textOf(source, [bracket + 1, pairs.get(bracket)!]);

  /** What `verb` prints for a value; without one, the value is a string. */
  const print = (value: Range, valueType: string | undefined, verb: string | undefined) => {
    if (!verb || (valueType === "string" && verb !== "d")) return stringConstant(source, value);
    const text = textOf(source, value);
    return valueType && INTEGER.test(valueType) && verb !== "s" && /^(?:0|-?[1-9][\d_]*)$/.test(text)
      ? text.replace(/_/g, "")
      : undefined;
  };

  const ordered = runsOnce(source, start, loop) && runsOnce(source, body + 1, name[0]);
  const rows = split(source, [open + 1, pairs.get(open)!], ",");
  const numbered = rows.every((row) => split(source, row, ":").length === 1);
  const cases = rows.flatMap((row, index): TableCase[] => {
    const [first, second] = split(source, row, ":");
    if (!first) return [];
    const rowKey = second && first;
    const [from] = second ?? first;
    const brace = tokens[from]!.text === "&" ? from + 1 : from;
    const values = tokens[brace]?.text === "{" ? brace : brace + (open - element);
    if (tokens[values]?.text !== "{" || pairs.get(values) !== row[1] - 1) return [];
    if (values > brace && textOf(source, [brace, values]) !== type) return [];

    const given = new Map<string, { value: Range; line: number }>();
    const cells = split(source, [values + 1, row[1] - 1], ",");
    const keyed = !cells.length || tokens[cells[0]![0] + 1]?.text === ":";
    if (!keyed && cells.length !== fields?.length) return [];
    cells.forEach(([cell, end], i) => {
      const { text, line } = tokens[cell]!;
      if (keyed) given.set(text, { value: [cell + 2, end], line });
      else given.set(fields![i]!.name, { value: [cell, end], line });
    });

    let line: number | undefined;
    let text = "";
    for (const part of parts) {
      let piece: string | undefined;
      if (typeof part === "string") piece = part;
      else if (part.variable === key && !part.field) {
        if (isMap) piece = rowKey && print(rowKey, keyType, part.verb);
        else if (numbered && part.verb && part.verb !== "s") piece = String(index);
        line ??= tokens[row[0]]!.line;
      } else if (part.variable === item && part.field) {
        const cell = given.get(part.field);
        const fieldType = fields?.find((field) => field.name === part.field)?.type;
        line ??= cell?.line;
        if (cell) piece = print(cell.value, fieldType, part.verb);
        // A field left out has its zero value.
        else if (fieldType) {
          if (!part.verb || (fieldType === "string" && part.verb !== "d")) piece = "";
          else if (INTEGER.test(fieldType) && part.verb !== "s") piece = "0";
        }
      }
      if (piece === undefined) return [];
      text += piece;
    }
    const { line: endLine } = tokens[row[1] - 1]!;
    return text ? [{ line: line ?? tokens[row[0]]!.line, endLine, row: row[0], name: text, ordered }] : [];
  });
  // Go numbers a repeated name, and the order of a map isn't known.
  const names = cases.map((found) => found.name);
  const once = (found: string) => names.indexOf(found) === names.lastIndexOf(found);
  return { cases: isMap ? cases.filter((found) => once(found.name)) : cases, variable };
}
