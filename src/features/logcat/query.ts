/**
 * Logcat filter expressions in the shape Android Studio accepts:
 *
 *   tag:glide            the tag contains "glide"
 *   package:com.example  the writing app's package, every process of it (`com.example:remote` too)
 *   package:mine         the applicationIds of the project's Android app modules
 *   process:MyApp        the process name on Android; on iOS Simulator lines the tag before " ("
 *   subsystem:com.apple  the tag's "(subsystem:category)" part on iOS Simulator lines
 *   message:boom         the message contains "boom"
 *   pid:4242             the process (or thread) id is 4242
 *   level:error          the level is error or above; a list is exact (`level:warn,error`, names or
 *                        letters), as is one level with a comma (`level:error,`)
 *   age:5m               logged in the last 5 minutes (s, m, h or d)
 *   is:crash             lines of an app crash, Java or native
 *   is:stacktrace        lines of a Java stack trace, whatever their level
 *   -tag:chatty          "not": drops matching lines
 *   a b                  both, implicitly and-ed (`&` works too)
 *   tag:a tag:b          either: repeating a field without an operator or-s its terms
 *   a|b                  either, or-ed
 *   (a|b) -c             grouping
 *   message~:^Tile.*     a case-insensitive regular expression
 *   message:"two words"  quoted values, single or double
 *   "pid: 12 died"       a quoted colon is text, not a field
 *
 * A bare word matches the tag, the message, the process name, or `#pid`.
 */
import type { LogcatLevel, LogcatLine } from "@/platform/ipc";
import { LEVELS } from "./model";

export type QueryField =
  | "tag"
  | "package"
  | "process"
  | "subsystem"
  | "message"
  | "line"
  | "pid"
  | "level"
  | "age"
  | "is"
  | "text";

export interface QueryTerm {
  field: QueryField;
  value: string;
  /** `key~:value`: `value` is a regular expression. */
  regex: boolean;
}

type QueryNode =
  | { kind: "term"; term: QueryTerm }
  | { kind: "not"; node: QueryNode }
  | { kind: "and"; nodes: QueryNode[] }
  | { kind: "or"; nodes: QueryNode[] };

type Matcher = (line: LogcatLine, at: number) => boolean;

export interface LogFilter {
  /** Whether a line passes, `age:` counting back from `at`. Every line passes when the query is empty or invalid. */
  test: Matcher;
  /** Why an invalid query was ignored, or `null`. */
  error: string | null;
}

/** `message` is also the name of a translated UI text, so name the field once. */
const MESSAGE_FIELD: QueryField = "message";

const FIELD_ALIASES: Record<string, QueryField> = {
  tag: "tag",
  package: "package",
  process: "process",
  subsystem: "subsystem",
  message: MESSAGE_FIELD,
  msg: MESSAGE_FIELD,
  line: "line",
  pid: "pid",
  level: "level",
  age: "age",
  is: "is",
};

const LEVEL_NAMES: Record<string, LogcatLevel> = {
  verbose: "verbose",
  v: "verbose",
  debug: "debug",
  d: "debug",
  info: "info",
  i: "info",
  warn: "warn",
  warning: "warn",
  w: "warn",
  error: "error",
  e: "error",
  fatal: "fatal",
  assert: "fatal",
  a: "fatal",
  f: "fatal",
  unknown: "unknown",
};

const AGE_UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Lines `is:` selects. Every line of a crash or a trace is a log line of its own, so each is judged alone. */
const LINE_KINDS: Record<string, (line: LogcatLine) => boolean> = {
  // The runtime logs an uncaught exception as AndroidRuntime; a native crash is logged by libc and debuggerd (DEBUG).
  crash: ({ level, tag }) =>
    tag === "AndroidRuntime"
      ? level === "error" || level === "fatal"
      : level === "fatal" && (tag === "libc" || tag === "DEBUG"),
  stacktrace: ({ message }) => STACK_TRACE_LINE.test(message),
};

/** A frame, `Caused by: …`, `… 12 more`, or the exception a trace starts with (`java.io.IOException: closed`). */
const STACK_TRACE_LINE =
  /^\s*(?:at [^\s()]+\.[^\s()]+\(|(?:Caused by|Suppressed): |\.{3} \d+ more$|(?:[\w$]+\.)+[\w$]*(?:Exception|Error)(?::|$))/;

class QueryError extends Error {}

/** Splits one word at its `colon` into a term. Unknown `key:value` pairs stay plain text. */
function toTerm(raw: string, colon: number): QueryTerm {
  if (colon > 0) {
    let key = raw.slice(0, colon).toLowerCase();
    const regex = key.endsWith("~");
    if (regex) key = key.slice(0, -1);
    const field = FIELD_ALIASES[key];
    if (field) return { field, value: raw.slice(colon + 1), regex };
  }
  return { field: "text", value: raw, regex: false };
}

class Parser {
  private index = 0;

  constructor(private readonly source: string) {}

  parse(): QueryNode | null {
    const node = this.or();
    if (this.peek() !== "") throw new QueryError(`Unexpected “${this.peek()}”`);
    return node;
  }

  /** Whitespace is insignificant; anything else is a token. */
  private peek(): string {
    while (this.index < this.source.length && /\s/.test(this.source[this.index]!)) this.index++;
    return this.source[this.index] ?? "";
  }

  private or(): QueryNode | null {
    const nodes: QueryNode[] = [];
    const first = this.and();
    if (first) nodes.push(first);
    while (this.peek() === "|") {
      this.index++;
      const next = this.and();
      if (!next) throw new QueryError("Nothing to match after |");
      nodes.push(next);
    }
    if (!nodes.length) return null;
    return nodes.length === 1 ? nodes[0]! : { kind: "or", nodes };
  }

  private and(): QueryNode | null {
    const nodes: QueryNode[] = [];
    // Terms by field since the last `&`: a repeated field matches any of its values.
    const fields = new Map<QueryField, number>();
    for (;;) {
      const next = this.peek();
      if (next === "" || next === "|" || next === ")") break;
      if (next === "&") {
        this.index++;
        fields.clear();
        continue;
      }
      const node = this.unary();
      const field = node.kind === "term" && next !== "(" && node.term.field !== "text" ? node.term.field : null;
      const at = field && fields.get(field);
      if (at != null) {
        const same = nodes[at]!;
        nodes[at] = { kind: "or", nodes: same.kind === "or" ? [...same.nodes, node] : [same, node] };
        continue;
      }
      if (field) fields.set(field, nodes.length);
      nodes.push(node);
    }
    if (!nodes.length) return null;
    return nodes.length === 1 ? nodes[0]! : { kind: "and", nodes };
  }

  private unary(): QueryNode {
    const next = this.peek();
    if (next === "-" || next === "!") {
      this.index++;
      return { kind: "not", node: this.unary() };
    }
    if (next === "(") {
      this.index++;
      const node = this.or();
      if (!node) throw new QueryError("Empty parentheses");
      if (this.peek() !== ")") throw new QueryError("Missing )");
      this.index++;
      return node;
    }
    const { word, colon } = this.word();
    if (!word) throw new QueryError(`Unexpected “${next}”`);
    return { kind: "term", term: toTerm(word, colon) };
  }

  /**
   * A run of characters up to whitespace or a separator, quotes removed. `colon` is where its
   * first colon is, or -1 when it has none or the first one was quoted.
   */
  private word(): { word: string; colon: number } {
    let word = "";
    let colon = -1;
    for (;;) {
      const c = this.source[this.index];
      if (c === undefined || /\s/.test(c) || c === "|" || c === "&" || c === ")" || c === "(") break;
      if (c === '"' || c === "'") {
        this.index++;
        while (this.index < this.source.length && this.source[this.index] !== c) {
          word += this.source[this.index]!;
          this.index++;
        }
        if (this.index < this.source.length) this.index++;
        continue;
      }
      if (c === ":" && !word.includes(":")) colon = word.length;
      word += c;
      this.index++;
    }
    return { word, colon };
  }
}

/** The levels a term accepts: the one it names and those above it, or exactly those of a list. */
function levels(value: string): Set<LogcatLevel> {
  const names = value
    .replace(/,\s*$/, "")
    .split(",")
    .map((part) => part.trim().toLowerCase());
  const chosen = new Set<LogcatLevel>();
  for (const name of names) {
    const level = LEVEL_NAMES[name];
    if (!level) throw new QueryError(`Unknown level “${name}”`);
    chosen.add(level);
  }
  if (value.includes(",")) return chosen;
  const [least] = chosen;
  return new Set(LEVELS.slice(LEVELS.indexOf(least!)).filter((level) => level !== "unknown"));
}

/** "5m" → milliseconds. */
function ageMs(value: string): number {
  const [, count, unit] = /^(\d+)([smhd])$/.exec(value) ?? [];
  if (!count || !unit) throw new QueryError("age: takes a number and s, m, h or d, such as age:5m");
  return Number(count) * AGE_UNITS[unit]!;
}

/**
 * When a line was logged; `NaN` without a time. Logcat prints no year, so it is the last one that
 * does not put the line in the future, give or take a day for a device whose clock is ahead.
 */
function loggedAt(line: LogcatLine): number {
  if (!line.time) return NaN;
  const inYear = (year: number) => new Date(`${year}-${line.time.replace(" ", "T")}`).getTime();
  const latest = Date.now() + AGE_UNITS.d!;
  const year = new Date(latest).getFullYear();
  const time = inYear(year);
  return time <= latest ? time : inYear(year - 1);
}

/** "MyApp (com.example:net)" → ["MyApp", "com.example:net"]; a plain tag has no subsystem. */
export function tagParts(tag: string): [string, string] {
  const open = tag.indexOf(" (");
  return open < 0 || !tag.endsWith(")") ? [tag, ""] : [tag.slice(0, open), tag.slice(open + 2, -1)];
}

/** "com.example.app:remote" → "com.example.app": an app's processes share its package. */
export function packageOf(line: LogcatLine): string | null {
  const name = line.processName;
  if (!name) return null;
  const colon = name.indexOf(":");
  return colon < 0 ? name : name.slice(0, colon);
}

function termMatcher(term: QueryTerm, mine: readonly string[]): Matcher {
  const value = term.value.toLowerCase();
  const named = term.field === "level" ? levels(term.value) : null;
  const pattern = term.regex && !["level", "age", "is"].includes(term.field) ? new RegExp(term.value, "i") : null;

  const hit = (text: string): boolean => {
    if (!term.regex) return value.length === 0 ? text.length === 0 : text.toLowerCase().includes(value);
    return pattern!.test(text);
  };

  switch (term.field) {
    case "tag":
      return (line) => hit(line.tag);
    case "package": {
      if (!term.regex && value === "mine") {
        const ids = new Set(mine);
        return (line) => ids.has(packageOf(line) ?? "");
      }
      return (line) => {
        const name = packageOf(line);
        return name !== null && hit(name);
      };
    }
    // iOS Simulator tags read "process (subsystem:category)".
    case "process":
      return (line) => hit(line.processName ?? tagParts(line.tag)[0]);
    case "subsystem":
      return (line) => hit(tagParts(line.tag)[1]);
    case "message":
      return (line) => hit(line.message);
    case "line":
      return (line) =>
        hit(line.message) ||
        hit(line.tag) ||
        (line.processName != null && hit(line.processName)) ||
        hit(line.time) ||
        hit(String(line.pid));
    case "pid":
      return (line) => line.pid === Number(term.value) || line.tid === Number(term.value);
    case "level":
      return (line) => named!.has(line.level);
    case "age": {
      const age = ageMs(value);
      return (line, at) => at - loggedAt(line) <= age;
    }
    case "is": {
      const kind = Object.hasOwn(LINE_KINDS, value) ? LINE_KINDS[value] : undefined;
      if (!kind) throw new QueryError(`Unknown value “${term.value}” for is:`);
      return kind;
    }
    case "text": {
      const hash = value.startsWith("#") ? value.slice(1) : null;
      return (line) =>
        hit(line.message) ||
        hit(line.tag) ||
        (line.processName != null && hit(line.processName)) ||
        (hash !== null && (String(line.pid) === hash || String(line.tid) === hash));
    }
  }
}

function compile(node: QueryNode, mine: readonly string[]): Matcher {
  switch (node.kind) {
    case "term":
      return termMatcher(node.term, mine);
    case "not": {
      const inner = compile(node.node, mine);
      return (line, at) => !inner(line, at);
    }
    case "and": {
      const parts = node.nodes.map((n) => compile(n, mine));
      return (line, at) => parts.every((part) => part(line, at));
    }
    case "or": {
      const parts = node.nodes.map((n) => compile(n, mine));
      return (line, at) => parts.some((part) => part(line, at));
    }
  }
}

const cache = new Map<string, LogFilter>();

/**
 * How the query uses `package:mine` (which needs the project's applicationIds): as a filter
 * every line must pass (`"filter"`), under a "not" (`"negated"`), elsewhere such as in an OR (`"other"`), or not.
 */
export function mineUse(query: string): "filter" | "negated" | "other" | "none" {
  let node: QueryNode | null;
  try {
    node = new Parser(query.trim()).parse();
  } catch {
    return "none";
  }
  const isMine = (n: QueryNode) =>
    n.kind === "term" && n.term.field === "package" && !n.term.regex && n.term.value.toLowerCase() === "mine";
  const anyMine = (n: QueryNode): boolean =>
    isMine(n) ||
    (n.kind === "not" ? anyMine(n.node) : n.kind === "and" || n.kind === "or" ? n.nodes.some(anyMine) : false);
  const negated = (n: QueryNode): boolean =>
    n.kind === "not" ? anyMine(n.node) : (n.kind === "and" || n.kind === "or") && n.nodes.some(negated);
  // Every line must pass a term reached through ANDs only.
  const required = (n: QueryNode): boolean => isMine(n) || (n.kind === "and" && n.nodes.some(required));
  if (!node) return "none";
  // A query that does not compile passes every line, whatever it names.
  if (required(node)) return compileQuery(query).error ? "other" : "filter";
  if (negated(node)) return "negated";
  return anyMine(node) ? "other" : "none";
}

/**
 * The query restricted to the project's app: the rest of it in parentheses, unless it leaves
 * the app out (`-package:mine`), which the app filter replaces.
 */
export function withMine(query: string): string {
  const use = mineUse(query);
  if (use === "filter") return query;
  const rest = query.trim();
  const grouped = `package:mine (${closeQuote(rest)})`;
  return rest && use !== "negated" && !compileQuery(grouped).error ? grouped : "package:mine";
}

/** Closes a quote left open at the end, which would otherwise swallow the closing parenthesis. */
function closeQuote(query: string): string {
  let open: string | null = null;
  for (const c of query) {
    if (open) {
      if (c === open) open = null;
    } else if (c === '"' || c === "'") open = c;
  }
  return open ? query + open : query;
}

/**
 * Parses and compiles a query; `mine` is what `package:mine` stands for. Compiling is
 * cached: the filter runs per line.
 */
export function compileQuery(query: string, mine: readonly string[] = []): LogFilter {
  const source = query.trim();
  if (!source) return { test: () => true, error: null };
  const key = `${mine.join(",")}\n${source}`;
  const hit = cache.get(key);
  if (hit) return hit;

  let filter: LogFilter;
  try {
    const node = new Parser(source).parse();
    filter = node ? { test: compile(node, mine), error: null } : { test: () => true, error: null };
  } catch (e) {
    filter = { test: () => true, error: e instanceof Error ? e.message : String(e) };
  }

  // A handful of entries is enough: there is one query per keystroke at most.
  if (cache.size >= 32) cache.delete(cache.keys().next().value!);
  cache.set(key, filter);
  return filter;
}
