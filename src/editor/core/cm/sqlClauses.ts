/** The comma lists of an SQL query in parentheses, which the SQL parser reads as one flat run of words. */
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

/** `list` is where the clause's comma list starts, -1 when it has none (`where`, `limit 5, 10`). */
interface Clause {
  from: number;
  list: number;
}

const BY = /^(?:order|group|partition|cluster|distribute|sort)$/;
const STATEMENT = /^(?:insert|update|delete|merge)$/;
/** Options between `select` and its list. */
const SELECT_OPTION =
  /^(?:distinct|distinctrow|all|high_priority|straight_join|sql_(?:calc_found_rows|(?:no_)?cache|(?:small|big|buffer)_result))$/;
/** What a word needs after it to start a clause; many of these are column names too. */
const NEXT: Record<string, RegExp> = {
  union: /^(?:all|distinct|select|values|with|\()/,
  intersect: /^(?:all|distinct|select|values|with|\()/,
  except: /^(?:all|distinct|select|values|with|\()/,
  minus: /^(?:all|distinct|select|values|with|\()/,
  rows: /^(?:between|unbounded|current|\d)/,
  range: /^(?:between|unbounded|current|interval|\d)/,
  groups: /^(?:between|unbounded|current|\d)/,
  fetch: /^(?:first|next)$/,
  for: /^(?:update|share|no|key|xml|json|read|fetch|browse)$/,
  skip: /^locked$/,
  nowait: /^(?:for)?$/,
  on: /^(?:conflict|duplicate)$/,
  with: /^(?:rollup|cube|totals)$/,
  separator: /^['"]/,
  using: /^[\w"`[]/,
  limit: /^[^,.)]/,
  offset: /^[^,.)]/,
  set: /^[^,.)]/,
  returning: /^[^,.)]/,
  window: /^[\w"`[]/,
  qualify: /^[^,.)]/,
};
const WITH_LIST = /^(?:set|returning|window|using)$/;
/** After these, a word is an operand, not the start of a clause. */
const EXPECTS_OPERAND = /^(?:[-+/%=<>!|&^~,.]+|as|and|or|not|in|like|between|on|when|then|else|case)$/;
const RESERVED_NEXT = /^(?:from|where|having|as|asc|desc|and|or|is|in|union|order|group)$/;

/** The clauses directly inside `parens`, and whether what precedes the first of them is a list. */
function clausesOf(state: EditorState, parens: SyntaxNode): { clauses: Clause[]; leading: boolean } {
  const nodes: SyntaxNode[] = [];
  const words: string[] = [];
  /** The ends of the optimizer hints by the index of their `select`. */
  const hints = new Map<number, number>();
  for (let node = parens.firstChild?.nextSibling ?? null; node && node.name !== ")"; node = node.nextSibling) {
    if (/Comment/.test(node.name)) {
      // An Oracle or MySQL optimizer hint has to stay after its `select`.
      if (words.at(-1) === "select" && state.sliceDoc(node.from, node.from + 3) === "/*+")
        hints.set(words.length - 1, node.to);
      continue;
    }
    nodes.push(node);
    words.push(state.sliceDoc(node.from, Math.min(node.to, node.from + 40)).toLowerCase());
  }
  const isWord = (i: number) => /^(?:Keyword|Identifier|Type|Builtin)$/.test(nodes[i]?.name ?? "");
  const isParens = (i: number) => nodes[i]?.name === "Parens";
  const clauses: Clause[] = [];
  // Without one of the words that only a query has, `limit` and the like are names.
  let query = STATEMENT.test(words[0] ?? "") && isWord(1);
  const leading = !query;
  /** The last word that belongs to the start of a clause. */
  let opened = -1;
  const add = (first: number, last: number, list: boolean) => {
    clauses.push({ from: nodes[first]!.from, list: list ? nodes[last]!.to : -1 });
    opened = last;
    query = true;
  };

  /** The last of the options after the `select` at `i`. */
  const selectOptions = (i: number): number => {
    for (;;) {
      const next = words[i + 1] ?? "";
      if (!isWord(i + 1) || !words[i + 2] || words[i + 2] === ",") return i;
      if (next === "distinct" && words[i + 2] === "on" && isParens(i + 3)) i += 3;
      else if (SELECT_OPTION.test(next)) i++;
      else if (next === "as" && /^(?:struct|value)$/.test(words[i + 2]!)) i += 2;
      else if (next === "top" && (isParens(i + 2) || nodes[i + 2]!.name === "Number")) {
        i += 2;
        if (words[i + 1] === "percent") i++;
        if (words[i + 1] === "with" && words[i + 2] === "ties") i += 2;
      } else return i;
    }
  };

  /** Whether `name as (…)` or `name (…) as (…)` is at `i`, not `with ordinality as t`. */
  const isCte = (i: number) => {
    const as = isParens(i + 1) ? i + 2 : i + 1;
    return isWord(i) && words[as] === "as" && (isParens(as + 1) || /^(?:not|materialized)$/.test(words[as + 1] ?? ""));
  };

  for (let i = 0; i < nodes.length; i++) {
    const word = words[i]!;
    const prev = words[i - 1] ?? "";
    const next = words[i + 1] ?? "";
    // `t.from`, `:from`
    if (!isWord(i) || prev === "." || /[:@$]/.test(state.sliceDoc(nodes[i]!.from - 1, nodes[i]!.from))) continue;
    if (word === "select") {
      const last = selectOptions(i);
      add(i, last, true);
      const clause = clauses.at(-1)!;
      clause.list = Math.max(clause.list, hints.get(i) ?? -1);
      i = last;
    } else if (word === "from") {
      // `a is distinct from b`
      if (prev !== "distinct") add(i, i, true);
    } else if (word === "by") {
      if (BY.test(prev)) add(i - 1, i, true);
    } else if (i === 0 && /^(?:distinct|all)$/.test(word)) {
      // `count(distinct a, b)`
      if (next && next !== ",") clauses.push({ from: nodes[0]!.from, list: nodes[0]!.to });
    } else if (word === "with" && (i === 0 || query) && isCte(next === "recursive" ? i + 2 : i + 1)) {
      add(i, next === "recursive" ? i + 1 : i, true);
    } else if (word === "values") {
      // Rows, not MySQL's `values(column)`.
      const row = (k: number) => isParens(k) || (words[k] === "row" && isParens(k + 1));
      const end = isParens(i + 1) ? i + 2 : i + 3;
      if ((i === 0 || query) && !EXPECTS_OPERAND.test(prev) && row(i + 1) && (words[end] !== "," || row(end + 1)))
        add(i, i, true);
    } else if (!query || i - 1 === opened) continue;
    else if (/^(?:where|prewhere|having)$/.test(word)) add(i, i, false);
    else if (word === "update" && prev === "key") add(i, i, true);
    else if (word === "for" && NEXT.for!.test(next)) {
      // `for update of t, u`; the first option of `for xml path(''), type` has to stay first.
      const last = words.indexOf(/^(?:xml|json)$/.test(next) ? "," : "of", i);
      add(i, Math.max(last, i), last > 0);
      i = Math.max(last, i);
    } else if (STATEMENT.test(word)) {
      // The statement after `with x as (…)`.
      if (isParens(i - 1) && isWord(i + 1)) add(i, i, false);
    } else if (Object.hasOwn(NEXT, word)) {
      const setOperator = /^(?:union|intersect|except|minus)$/.test(word);
      // `select * except (a, b)`
      if (setOperator ? prev === "*" && next.startsWith("(") : EXPECTS_OPERAND.test(prev)) continue;
      if (NEXT[word]!.test(next) && !RESERVED_NEXT.test(next)) add(i, i, WITH_LIST.test(word));
    }
  }
  return { clauses, leading };
}

/**
 * The part of the SQL parentheses from `open` to `close` that is one comma list around `pos`: `a, b` in
 * `(select a, b from t)`. Null on a clause's keyword and in a clause without a list.
 */
export function sqlListRange(
  state: EditorState,
  parens: SyntaxNode,
  open: number,
  close: number,
  pos: number,
): [number, number] | null {
  const { clauses, leading } = clausesOf(state, parens);
  const next = clauses.findIndex((clause) => clause.from > pos);
  const end = next < 0 ? close : clauses[next]!.from;
  const clause = next < 0 ? clauses.at(-1) : clauses[next - 1];
  if (!clause) return leading || !clauses.length ? [open + 1, end] : null;
  return clause.list < 0 || pos < clause.list ? null : [clause.list, end];
}
