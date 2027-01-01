/**
 * The Vim script the rc file needs for its blocks: which lines an `if` runs, and which belong to a
 * function or to another language. Conditions are read, never executed: one that asks for anything
 * but the checks below has no known value.
 */

/** Lines that may hold a whole block. Other lines keep their bars, which can be keys of a mapping. */
const BLOCK_LINE_RE =
  /^(?:if|elseif?|el(?:se?)?|en(?:d(?:if?)?)?|for|wh\w*|endfor?|endw\w*|try|cat\w*|fina\w*|endt\w*)(?!\w)/;
/** Any other line that closes a block after its own command: `call F() | endif`. */
const CLOSING_LINE_RE = /\|[\s:]*(?:endif|endfor|endw\w*|endt\w*)\s*(?:$|[|"])/;
/** Commands with strings, where a bar or a comment's quote counts. In `nnoremap " x` a quote is a key. */
const STRINGS_RE = new RegExp(
  `^(?!cat)(?:${BLOCK_LINE_RE.source}|^(?:let|cons\\w*|unl\\w*|ec\\w*|exe\\w*|cal\\w*)(?!\\w))`,
);
/** Commands that take the rest of the line, bars included. */
const WHOLE_LINE_RE = /^(?:au(?:tocmd)?|com(?:mand)?|norm(?:al)?|lua|py\w*|(?:arg|buf|tab|win|c|cf|l|lf)do)(?!\w)/;

/** `command` without what may stand before it: spaces, colons and `silent!`. */
export const bareCommand = (command: string) => command.replace(/^(?:[\s:]|sil(?:ent)?!?\s)+/, "").trimEnd();

/** The commands of one line: `if has('ide') | set nu | endif` holds three, a line without a block is one. */
export function statementsOf(line: string): string[] {
  if (!BLOCK_LINE_RE.test(line) && !CLOSING_LINE_RE.test(line)) return [line];
  const statements: string[] = [];
  for (let rest = line; rest && !rest.startsWith('"');) {
    const end = WHOLE_LINE_RE.test(rest) ? rest.length : statementEnd(rest, STRINGS_RE.test(rest));
    const statement = rest.slice(0, end).trimEnd();
    if (statement) statements.push(statement);
    rest = bareCommand(rest.slice(end + 1));
  }
  return statements;
}

/** Where the bar after the first command of `text` is, or the end. */
function statementEnd(text: string, strings: boolean): number {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\" && quote !== "'") i++;
    else if (quote) quote = c === quote ? null : quote;
    else if (strings && (c === '"' || c === "'")) quote = c;
    else if (strings && text.startsWith("||", i)) i++;
    else if (c === "|") return i;
  }
  return text.length;
}

export type BlockWord =
  | "if"
  | "elseif"
  | "else"
  | "endif"
  | "function"
  | "loop"
  | "try"
  | "catch"
  | "finally"
  | "end"
  | "finish";

const BLOCK_WORDS: [BlockWord, RegExp][] = [
  ["if", /^if(?!\w)/],
  ["elseif", /^elseif?(?!\w)/],
  ["else", /^el(?:se?)?(?!\w)/],
  ["endif", /^en(?:d(?:if?)?)?(?!\w)/],
  // Without parentheses `:function` only lists functions.
  ["function", /^fu[nction]*!?\s+[^\s(]+\s*\(/],
  ["loop", /^(?:for|wh(?:i(?:le?)?)?)(?!\w)/],
  ["try", /^try(?!\w)/],
  ["catch", /^cat(?:ch?)?(?!\w)/],
  ["finally", /^fina(?:l(?:ly?)?)?(?!\w)/],
  // Of a function, a loop or a `try`.
  ["end", /^end(?:f[unction]*|for|w[hile]*|t(?:ry?)?)(?!\w)/],
  ["finish", /^fini(?:sh?)?(?!\w)/],
];

/** The block command a statement is, and what follows the word; null for any other command. */
export function blockWord(statement: string): { word: BlockWord; rest: string } | null {
  for (const [word, re] of BLOCK_WORDS) {
    const m = re.exec(statement);
    if (m) return { word, rest: statement.slice(m[0].length) };
  }
  return null;
}

/** The line that ends the text started by `lua << EOF` or `let x =<< trim END`; null when `line` starts none. */
export function heredocEnd(line: string): string | null {
  const m = /^(?:let\s[^='"]+=|(?:lua|py|rub|perl|tcl|mz)\w*\s*)<<\s*(?:(?:trim|eval)\s+)*(\S*)$/.exec(line);
  return m && (m[1] || ".");
}

type Value = string | number | undefined;

/** What Vim takes for a number: a string counts as the digits it starts with. */
const numberOf = (v: string | number) => (typeof v === "number" ? v : Number(/^-?\d+/.exec(v)?.[0] ?? 0));
const truth = (v: Value) => (v === undefined ? undefined : numberOf(v) !== 0);

/** The features IdeaVim's `has()` knows, and the options the engine has; undefined for a Vim patch level. */
function hasFeature(feature: string, os: string): boolean | undefined {
  if (/^patch/i.test(feature)) return undefined;
  const system: Record<string, string[]> = {
    macos: ["mac", "macunix", "osx", "osxdarwin", "unix"],
    windows: ["win32", "win64"],
    linux: ["linux", "unix"],
  };
  return ["ide", "clipboard", "unnamedplus", "langmap", ...(system[os] ?? [])].includes(feature.toLowerCase());
}

/** `text =~ pattern` for patterns of plain words, `.`, `.*`, `\|`, `\c`, `^` and `$`; undefined for others. */
function matches(text: string, pattern: string, ignoreCase: boolean): boolean | undefined {
  if (!/^\^?(?:[\w\s-]|\\[cC|]|\.\*?)*\$?$/.test(pattern)) return undefined;
  const flags = /\\c/.test(pattern) || (ignoreCase && !/\\C/.test(pattern)) ? "i" : "";
  return new RegExp(pattern.replace(/\\[cC]/g, "").replaceAll("\\|", "|"), flags).test(text);
}

function compare(left: Value, op: string, mode: string, right: Value): Value {
  if (left === undefined || right === undefined) return undefined;
  if (op === "=~" || op === "!~") {
    const found = matches(String(left), String(right), mode === "?");
    return found === undefined ? undefined : Number(found === (op === "=~"));
  }
  const text = typeof left === "string" && typeof right === "string";
  const side = (v: string | number) => (text ? (mode === "?" ? String(v).toLowerCase() : v) : numberOf(v));
  const [a, b] = [side(left), side(right)];
  switch (op) {
    case "==":
      return Number(a === b);
    case "!=":
      return Number(a !== b);
    case ">":
      return Number(a > b);
    case ">=":
      return Number(a >= b);
    case "<":
      return Number(a < b);
    default:
      return Number(a <= b);
  }
}

export interface RcEnvironment {
  os: string;
  /** Names in the `let` and `unlet` lines so far: whether such a variable exists is not known. */
  assigned: ReadonlySet<string>;
}

/**
 * The value of an `if` condition made of `has()`, `exists()` of a variable the file doesn't set, `&ide`, literals and
 * operators; undefined when it needs anything else. As in Vim, `&&` and `||` skip a right side that can't matter.
 */
export function evaluateCondition(text: string, { os, assigned }: RcEnvironment): boolean | undefined {
  let rest = text;
  const take = (re: RegExp) => {
    const m = re.exec(rest);
    if (m) rest = rest.slice(m[0].length);
    return m;
  };

  const call = (name: string, args: Value[]): Value => {
    const arg = args[0];
    if (typeof arg !== "string") return undefined;
    if (name === "has") {
      const has = hasFeature(arg, os);
      return has === undefined ? undefined : Number(has);
    }
    const variable = name === "exists" && /^(?:g:)?(\w+)$/.exec(arg);
    return variable && !assigned.has(variable[1]!) ? 0 : undefined;
  };

  const primary = (): Value => {
    let m = take(/^\s*(\d+)/);
    if (m) return Number(m[1]);
    m = take(/^\s*"((?:\\.|[^"\\])*)"/);
    if (m) return m[1]!.replace(/\\(.)/g, "$1");
    m = take(/^\s*'((?:[^']|'')*)'/);
    if (m) return m[1]!.replaceAll("''", "'");
    if (take(/^\s*\(/)) {
      const value = or();
      return take(/^\s*\)/) ? value : undefined;
    }
    m = take(/^\s*&(\w+)/);
    if (m) return m[1] === "ide" ? "OpenIDEA" : undefined;
    m = take(/^\s*([a-z_][\w:#]*)/i);
    if (!m || !take(/^\(/)) return undefined;
    const args: Value[] = [];
    if (!/^\s*\)/.test(rest))
      do args.push(or());
      while (take(/^\s*,/));
    return take(/^\s*\)/) ? call(m[1]!, args) : undefined;
  };

  const unary = (): Value => {
    if (!take(/^\s*!/)) return primary();
    const value = truth(unary());
    return value === undefined ? undefined : Number(!value);
  };

  const comparison = (): Value => {
    const left = unary();
    const op = take(/^\s*(==|!=|=~|!~|>=|<=|>|<)([#?]?)/);
    return op ? compare(left, op[1]!, op[2]!, unary()) : left;
  };

  /** Leaves out an operand that can't matter, whatever it is made of, up to what `stop` matches outside brackets. */
  const skip = (stop: RegExp) => {
    for (let depth = 0; rest && (depth > 0 || !stop.test(rest));) {
      const [token] = take(/^\s*(?:"(?:\\.|[^"\\])*"|'(?:[^']|'')*'|[=~<>][#?]|.|$)/)!;
      if (/[([{]$/.test(token)) depth++;
      else if (/[)\]}]$/.test(token)) depth--;
    }
  };

  const and = (): Value => {
    let value = comparison();
    while (take(/^\s*&&/)) {
      if (truth(value) === false) skip(/^\s*(?:&&|\|\||[),?]|"(?:\\.|[^"\\])*$|$)/);
      else {
        const right = comparison();
        if (value !== undefined) value = right;
      }
    }
    return value;
  };

  const or = (): Value => {
    let value = and();
    while (take(/^\s*\|\|/)) {
      if (truth(value)) skip(/^\s*(?:\|\||[),?]|"(?:\\.|[^"\\])*$|$)/);
      else {
        const right = and();
        if (value !== undefined) value = right;
      }
    }
    return value;
  };

  const value = truth(or());
  return /^\s*(?:"|$)/.test(rest) ? value : undefined;
}
