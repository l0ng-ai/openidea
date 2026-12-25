import { loopBody, runsOnce, split, stringConstant, tableCases, type TableCase, type Token } from "./goTableCases";
import type { RunTarget } from "./targets";

const goSubtestName = (name: string) => name.replace(/\s/g, "_");

function stringValue(text: string): string {
  if (text.startsWith("`")) return text.slice(1, -1).replace(/\r/g, "");
  return text
    .slice(1, -1)
    .replace(/\\(U[\da-fA-F]{8}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|[0-7]{3}|.)/gs, (_, escape: string) => {
      if (/^[Uux]/.test(escape)) {
        const point = parseInt(escape.slice(1), 16);
        return point <= 0x10ffff ? String.fromCodePoint(point) : escape;
      }
      if (/^[0-7]{3}$/.test(escape)) return String.fromCharCode(parseInt(escape, 8));
      return (
        ({ a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" } as Record<string, string>)[escape] ??
        escape
      );
    });
}

/** Ignore comments and literal contents when matching Go's declaration and callback boundaries. */
export function goTargets(text: string): RunTarget[] {
  const tokens: Token[] = [];
  const out: RunTarget[] = [];
  let line = 0;
  for (const match of text.matchAll(
    /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\.)*"|`[^`]*`|'(?:[^'\\]|\\.)*'|[\p{L}_][\p{L}\p{N}_]*|:=|\S/gu,
  )) {
    const word = match[0];
    if (/^\/\/go:generate[ \t]+\S/.test(word) && (match.index === 0 || text[match.index - 1] === "\n"))
      out.push({
        line,
        kind: "generate",
        name: word.replace(/^\/\/go:generate[ \t]+/, "").trim(),
        path: [String(line)],
      });
    if (!/^\s|^\/\//.test(word) && !word.startsWith("/*"))
      tokens.push({ text: word, line, ...(/^["`]/.test(word) ? { literal: stringValue(word) } : {}) });
    line += (word.match(/\n/g) ?? []).length;
  }
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  tokens.forEach((token, i) => {
    if (["(", "{", "["].includes(token.text)) stack.push(i);
    else if ([")", "}", "]"].includes(token.text)) {
      const start = stack.pop();
      if (start !== undefined) pairs.set(start, i);
    }
  });
  const source = { tokens, pairs };
  const aliases = new Set(["testing"]);
  /** The names testify's suite package is imported under. */
  const suitePackages = new Set<string>();
  tokens.forEach((token, i) => {
    const previous = tokens[i - 1]?.text;
    const alias = previous && /^[\p{L}_.]/u.test(previous) && previous !== "import" ? previous : undefined;
    if (token.literal === "testing" && alias) aliases.add(alias);
    if (token.literal === "github.com/stretchr/testify/suite") suitePackages.add(alias ?? "suite");
  });
  /**
   * Suite types and the test paths that run each, in run order: `suite.Run(t, new(S))` in `TestS`.
   * `once`: that is the only run, so a method is one test.
   */
  const suites = new Map<string, { paths: string[][]; once: boolean }>();
  /** The type in `new(S)`, `&S{…}` or `S{…}` at `i`, or the name of a variable there. */
  const operand = (i: number) => {
    const at = tokens[i]?.text === "&" ? i + 1 : tokens[i]?.text === "new" && tokens[i + 1]?.text === "(" ? i + 2 : i;
    return tokens[at]?.text ?? "";
  };
  /** The type of the suite passed at `i`, looking a variable up in the function that starts at `start`. */
  const suiteType = (i: number, start: number) => {
    const name = operand(i);
    for (let n = i - 1; n > start; n--) {
      if (tokens[n]!.text !== name) continue;
      if (tokens[n + 1]?.text === ":=") return tokens[n - 1]?.text === "," ? "" : operand(n + 2);
      if (tokens[n - 1]?.text === "var") return operand(tokens[n + 1]?.text === "=" ? n + 2 : n + 1);
    }
    return name;
  };
  /** Whether a `for` between `start` and `i` has `i` in its body. */
  const inLoop = (start: number, i: number) => {
    for (let n = start; n < i; n++) {
      if (tokens[n]!.text !== "for") continue;
      const brace = loopBody(source, n);
      if (brace < i && (pairs.get(brace) ?? 0) > i) return true;
    }
    return false;
  };
  /** The top-level function being scanned. */
  let scope = 0;
  /** Records a `suite.Run(` at `i` inside a test; without a `path`, the subtest it runs in has no known name. */
  const suiteRun = (i: number, start: number, path?: string[]) => {
    if (
      !suitePackages.has(tokens[i]!.text) ||
      tokens[i + 1]?.text !== "." ||
      tokens[i + 2]?.text !== "Run" ||
      tokens[i + 5]?.text !== ","
    )
      return;
    const suite = suiteType(i + 6, scope);
    const earlier = suites.get(suite);
    suites.set(suite, {
      paths: [...(earlier?.paths ?? []), ...(path ? [path] : [])],
      once: !earlier && !!path && !inLoop(start, i),
    });
  };
  const parameter = (start: number, end: number, type: string) => {
    const params = tokens.slice(start + 1, end).filter((token) => token.text !== ",");
    const star = params.findIndex((token) => token.text === "*");
    if (star < 0 || star > 1) return null;
    const tail = params.slice(star + 1).map((token) => token.text);
    const valid = tail.length === 3 && aliases.has(tail[0]!) && tail[1] === "." && tail[2] === type;
    const dot = aliases.has(".") && tail.length === 1 && tail[0] === type;
    return valid || dot ? (star === 1 ? params[0]!.text : "") : null;
  };
  const add = (at: number, path: string[]) => {
    if (!out.some((target) => target.line === at && target.path.join("/") === path.join("/")))
      out.push({ line: at, kind: "test", name: path.join("/"), path });
  };
  const rows = new Map<number, RunTarget>();
  /** Adds the target of a table's row. One that names several subtests has their group, or else the first. */
  const addRow = ({ line: at, endLine, row, name }: TableCase, parent: string[]) => {
    const path = [...parent, ...goSubtestName(name).split("/")];
    const earlier = rows.get(row);
    if (!earlier) {
      add(at, path);
      const target = out.find((found) => found.line === at && found.path.join("/") === path.join("/"))!;
      if (endLine !== undefined) target.endLine = endLine;
      rows.set(row, target);
    } else {
      const differs = path.findIndex((part, i) => part !== earlier.path[i]);
      const shared = differs < 0 ? path.length : differs;
      if (shared > parent.length) {
        earlier.path = path.slice(0, shared);
        earlier.name = earlier.path.join("/");
      }
    }
    return path;
  };
  /** The subtests a table names with the expression from `start` to `end`, in a function whose body is `body`. */
  const tableNames = (start: number, end: number, body: readonly [number, number]): TableCase[] => {
    const table = tableCases(source, [start, end], body[0], scope);
    const cases = table?.cases ?? [];
    if (end !== start + 1 && (end !== start + 3 || tokens[start + 1]!.text !== ".")) return cases;
    const arg = tokens[start]!.text;
    const field = end === start + 3 ? tokens[start + 2]!.text : undefined;
    const keyed =
      !field &&
      tokens.slice(body[0], start).some((token, n, before) => token.text === "for" && before[n + 1]?.text === arg);
    // Any value of a field, or key, of that name: in the whole body, or in what is appended to a known table.
    let appended = -1;
    for (let n = body[0]; n < body[1]; n++) {
      if (table) {
        const call = tokens[n]!.text === "append" && tokens[n + 2]?.text === table.variable;
        if (call) appended = pairs.get(n + 1) ?? n;
        if (n > appended) continue;
      }
      const value = tokens[n]!;
      if (tokens[n + 1]?.text !== ":") continue;
      if (field && value.text === field && tokens[n + 2]?.literal !== undefined)
        cases.push({ line: value.line, row: n, name: tokens[n + 2]!.literal! });
      if (keyed && value.literal !== undefined && tokens[n + 2]?.text === "{")
        cases.push({ line: value.line, row: n, name: value.literal });
    }
    return cases;
  };
  /** How often a subtest's path has been used so far, or NaN when that isn't known. */
  const used = new Map<string, number>();
  /** The name Go gives a subtest: a repeated one gets a number, `a#01`. */
  const numbered = (parent: string[], name: string, ordered = false) => {
    const key = [...parent, goSubtestName(name)].join("/");
    const earlier = used.get(key) ?? 0;
    used.set(key, ordered ? earlier + 1 : NaN);
    return ordered && earlier ? `${name}#${String(earlier).padStart(2, "0")}` : name;
  };
  const subtests = (
    start: number,
    end: number,
    path: string[],
    receiver: string,
    type: string,
    /** `receiver` is a testify suite: the callback of its `Run` has no parameter. */
    inSuite = false,
  ) => {
    if (!receiver) return;
    for (let i = start; i < end; i++) {
      suiteRun(i, start, tokens[i + 4]?.text === receiver ? path : undefined);
      if (
        tokens[i]?.text !== receiver ||
        tokens[i + 1]?.text !== "." ||
        tokens[i + 2]?.text !== "Run" ||
        tokens[i + 3]?.text !== "("
      )
        continue;
      const close = pairs.get(i + 3);
      if (close === undefined) continue;
      const name = i + 4;
      const nameEnd = split(source, [name, close], ",")[0]?.[1] ?? close;
      const { line: at } = tokens[i]!;
      const fixed = stringConstant(source, [name, nameEnd]);
      const paths: string[][] = [];
      if (fixed !== undefined) {
        paths.push([...path, ...goSubtestName(fixed).split("/")]);
        add(at, paths[0]!);
        numbered(path, fixed, runsOnce(source, start, i));
      } else {
        const cases = tableNames(name, nameEnd, [start, end]);
        for (const found of cases)
          paths.push(addRow({ ...found, name: numbered(path, found.name, found.ordered) }, path));
        // `tt.name + "/" + other`: the group of subtests, whatever the rest of their names is.
        const parts = split(source, [name, nameEnd], "+");
        for (let n = parts.length - 1; n > 0; n--) {
          const groupEnd = parts[n]![0] - 1;
          if (!tokens[groupEnd + 1]!.literal?.startsWith("/")) continue;
          const group = stringConstant(source, [name, groupEnd]);
          const groups = tableNames(name, groupEnd, [start, end]);
          if (group !== undefined) add(at, [...path, ...goSubtestName(group).split("/")]);
          for (const found of groups) if (!cases.some((known) => known.line === found.line)) addRow(found, path);
          if (group !== undefined || groups.length) break;
        }
      }
      const relative = tokens.slice(i + 5, close).findIndex((token) => token.text === "func");
      const callback = relative < 0 ? -1 : i + 5 + relative;
      const paramsEnd = pairs.get(callback + 1);
      const body = paramsEnd === undefined ? undefined : paramsEnd + 1;
      const bodyEnd = body === undefined ? undefined : pairs.get(body);
      if (callback >= 0 && paramsEnd !== undefined && body !== undefined && bodyEnd !== undefined) {
        const childReceiver =
          inSuite && paramsEnd === callback + 2 ? receiver : parameter(callback + 1, paramsEnd, type);
        if (childReceiver !== null)
          paths.forEach((child) => subtests(body + 1, bodyEnd, child, childReceiver, type, inSuite));
        if (!paths.length) for (let n = body + 1; n < bodyEnd; n++) suiteRun(n, body + 1);
      }
      i = close;
    }
  };
  const main = tokens.some((token, i) => token.text === "package" && tokens[i + 1]?.text === "main");
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.text !== "func" || tokens[i + 2]?.text !== "(") continue;
    const name = tokens[i + 1]!.text;
    const paramsEnd = pairs.get(i + 2);
    if (paramsEnd === undefined || tokens[paramsEnd + 1]?.text !== "{") continue;
    const end = pairs.get(paramsEnd + 1);
    if (end === undefined) continue;
    const prefix = /^(Test|Benchmark|Example|Fuzz)(.*)$/u.exec(name);
    if (prefix && name !== "TestMain" && !/^\p{Ll}/u.test(prefix[2]!)) {
      const type = prefix[1] === "Benchmark" ? "B" : prefix[1] === "Fuzz" ? "F" : "T";
      const receiver = parameter(i + 2, paramsEnd, type);
      if ((prefix[1] === "Example" && paramsEnd === i + 3) || (prefix[1] !== "Example" && receiver !== null)) {
        add(tokens[i]!.line, [name]);
        scope = i;
        if (prefix[1] === "Test" || prefix[1] === "Benchmark")
          subtests(paramsEnd + 2, end, [name], receiver ?? "", type);
      }
    } else if (main && name === "main" && paramsEnd === i + 3)
      out.push({ line: tokens[i]!.line, kind: "main", name: "main", path: [] });
    i = end;
  }
  // The `Test` methods of a testify suite are subtests of the function that runs the suite. Go adds
  // `#01` to a name an earlier suite of the same function took.
  const taken = new Set(out.map((target) => target.path.join("/")));
  for (const [suite, { paths, once }] of suites) {
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i]!.text !== "func" || tokens[i + 1]?.text !== "(") continue;
      const close = pairs.get(i + 1);
      if (close === undefined) continue;
      const [name = "", ...signature] = tokens.slice(close + 1, close + 5).map((token) => token.text);
      if (!name.startsWith("Test") || signature.join("") !== "(){") continue;
      const words = tokens.slice(i + 2, close).map((token) => token.text);
      const generic = words.indexOf("[");
      const type = words.slice(0, generic < 0 ? undefined : generic).at(-1);
      const end = pairs.get(close + 4);
      if (type !== suite || end === undefined) continue;
      const path = [...(paths[0] ?? []), name];
      const free = !taken.has(path.join("/"));
      paths.forEach((runner) => taken.add([...runner, name].join("/")));
      // A suite run several times has several tests per method, which one target can't stand for.
      if (!once || !free) continue;
      add(tokens[i]!.line, path);
      scope = i;
      subtests(close + 5, end, path, words[0] === "*" || words[0] === type ? "" : words[0]!, "T", true);
      i = end;
    }
  }
  return out.sort((a, b) => a.line - b.line);
}
