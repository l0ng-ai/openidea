/**
 * Where a Minitest test is defined. Minitest's output names `Class#test_name` and no file for tests that
 * pass, so the tree finds the source by searching the project for the class and reading the files that declare it.
 * Spec-style tests (`describe "Thing" do it "does x"`) are reported as `Thing#test_0001_does x`, ActiveSupport's
 * `test "does x" do` as `test_does_x`.
 */
import type { FileMatches } from "@/platform/ipc";

/** Runs a regular-expression search over the project's Ruby files. */
export type RubySearch = (pattern: string) => Promise<FileMatches[]>;

export interface RubyTestSite {
  path: string;
  /** 1-based. */
  line: number;
}

type Read = (path: string) => Promise<string>;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A string, symbol or constant argument, and whether another one follows. */
const ARG = /^(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|:*([\p{L}\p{N}_:]+[?!]?))\s*(,?)\s*/u;
const BLOCK = /^(\s*)(describe|context|class|module)\b[\s(]*(.*)/;
const TEST = /^(\s*)(?:def\s+(test_[\p{L}\p{N}_]*[?!]?)|(test|it|specify)\b[\s(]*(.*))/u;

/** The leading arguments of a call, as Ruby's `to_s` prints them. */
function args(rest: string): string[] {
  const m = ARG.exec(rest);
  if (!m) return [];
  // Single quotes keep a backslash before anything but a quote or another backslash.
  const value = m[3] ?? m[1]?.replace(/\\(.)/g, "$1") ?? m[2]!.replace(/\\(['\\])/g, "$1");
  return m[4] ? [value, ...args(rest.slice(m[0].length))] : [value];
}

/** Whether a line that declares a test gives it this name. */
function declares(line: RegExpExecArray, test: string): boolean {
  const [, , def, call, rest] = line;
  if (def) return def === test;
  if (call === "test") return `test_${args(rest!)[0]?.replace(/\s+/g, "_")}` === test;
  // Specs are numbered; one without a description is `anonymous`.
  const name = /^(do\b|\{|$)/.test(rest!) ? "anonymous" : args(rest!)[0];
  return test.replace(/^test_\d{4,}_/, "") === name && name !== test;
}

/**
 * The best line of a file for a test, lower ranks first: the test in its class, a test the class may
 * inherit from one above it, the `describe`, the class. Blocks are told apart by their indentation.
 */
function locate(text: string, className: string, test: string): { rank: number; line: number } | null {
  let blocks: { indent: number; name: string; group: boolean; specs: number }[] = [];
  let best: { rank: number; line: number } | null = null;
  let above: number | null = null;
  const offer = (rank: number, line: number) => {
    if (!best || rank < best.rank) best = { rank, line };
  };
  /** 0: the innermost block has the name, 1: it is a class in modules that the indentation does not show. */
  const match = () => {
    const names = blocks.map((b) => b.name);
    if (names.some((_, i) => names.slice(i).join("::") === className)) return 0;
    return blocks.at(-1)?.group === false && className.endsWith(`::${names.join("::")}`) ? 1 : null;
  };
  const lines = text.split("\n").map((l) => l.trimEnd());
  let heredocEnd = -1;
  lines.forEach((source, line) => {
    if (line <= heredocEnd) return;
    const heredoc = /<<[~-]?(["']?)([A-Z_]\w*)\1/.exec(source);
    if (heredoc) heredocEnd = lines.findIndex((l, i) => i > line && l.trim() === heredoc[2]);
    const block = BLOCK.exec(source);
    const found = block ?? TEST.exec(source);
    if (!found) return;
    const indent = found[1]!.length;
    blocks = blocks.filter((b) => b.indent < indent);
    if (block) {
      const group = block[2] === "describe" || block[2] === "context";
      const names = args(block[3]!);
      if (!names.length) return;
      blocks.push({ indent, name: group ? names.join("::") : names[0]!, group, specs: 0 });
      const exact = match();
      if (exact === null) return;
      if (above !== null) offer(2, above);
      offer((group ? 3 : 4) + exact, line);
      return;
    }
    const spec = found[3] === "it" || found[3] === "specify";
    const own = blocks.at(-1);
    if (spec && own) own.specs++;
    if (!declares(found, test)) return;
    const exact = match();
    // Specs of one name differ by their number; a loop around them makes it unpredictable.
    const other = spec && own?.specs !== Number(/^test_(\d+)/.exec(test)?.[1]);
    if (exact !== null) offer(exact + (other ? 1 : 0), line);
    else if (!spec) above ??= line;
  });
  return best;
}

export async function findRubyTest(
  search: RubySearch,
  read: Read,
  className: string,
  test: string,
): Promise<RubyTestSite | null> {
  // The search engine has no backreferences or lookaround: it only narrows the files down.
  const last = escape(className.split("::").pop()!).replace(/["']/g, "\\\\?$&");
  const word = /^\w+$/.test(last) ? `\\b${last}\\b` : last;
  const files = await search(`^\\s*(describe|context|class|module)\\b.*${word}`);
  const sites = await Promise.all(
    files.map(async ({ path }) => {
      const site = locate(await read(path).catch(() => ""), className, test);
      return site && { path, ...site };
    }),
  );
  const best = sites.reduce((a, b) => (b && (!a || b.rank < a.rank) ? b : a), null);
  if (best) return { path: best.path, line: best.line + 1 };
  // A class made at run time: any method of that name.
  const [hit] = await search(`^\\s*def\\s+${escape(test)}([^\\w?!]|$)`);
  return hit?.matches[0] ? { path: hit.path, line: hit.matches[0].line + 1 } : null;
}
