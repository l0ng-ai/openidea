/**
 * `go test` (plain and `-v`). Results are printed per package and the package
 * name only appears in the trailing `ok`/`FAIL` line, so events are buffered
 * per package and emitted under it once that line arrives.
 */
import type { ConsoleChunk, ConsoleMark } from "../console";
import { TestifyBlock } from "./testify";
import { parseDuration, TestStdout, type TestEvent, type TestOutputParser } from "./types";

const RUN_RE = /^=== (?:RUN|CONT|PAUSE)\s+(\S+)/;
/** The test whose output follows, when it changes without a RUN or CONT line. */
const SWITCH_RE = /^=== (?:NAME {2}(\S+)$|ATTR {2}(\S+) \S|ARTIFACTS (\S+) \S)/;
const RESULT_RE = /^\s*--- (PASS|FAIL|SKIP): (\S+) \(([\d.]+s)\)/;
const PKG_RE = /^(ok|FAIL|---)\s+(\S+)\s+(?:\(cached\)|([\d.]+s)|\[[^\]]+\])/;
const LOCATION_RE = /^\s+([\w.-]+\.go):(\d+):/;
const BENCHMARK_RE = /^(Benchmark\S*) *\t[ \t]*\d+ *(?:\t|$)/m;

function plainGoParser(): TestOutputParser {
  let buffer: TestEvent[] = [];
  let current: string[] | null = null;
  let totals = { passed: 0, failed: 0, skipped: 0 };
  const located = new Set<string>();

  const flush = (pkg: string | null): TestEvent[] => {
    const out = buffer.map((e) => (pkg && "path" in e ? { ...e, path: [pkg, ...e.path] } : e));
    buffer = [];
    current = null;
    located.clear();
    return out;
  };

  return {
    feed(line) {
      let m: RegExpExecArray | null;
      if ((m = RUN_RE.exec(line))) {
        const path = m[1]!.split("/");
        buffer.push({ type: "start", path });
        current = path;
        return [];
      }
      if ((m = SWITCH_RE.exec(line))) {
        current = (m[1] ?? m[2] ?? m[3])!.split("/");
        return [];
      }
      if ((m = RESULT_RE.exec(line))) {
        const status = m[1] === "PASS" ? "passed" : m[1] === "FAIL" ? "failed" : "skipped";
        const path = m[2]!.split("/");
        buffer.push({ type: "result", path, status, durationMs: parseDuration(m[3]) });
        current = path;
        if (path.length === 1) totals = { ...totals, [status]: totals[status] + 1 };
        return [];
      }
      if ((m = PKG_RE.exec(line)) && m[1] !== "---") {
        const pkg = m[2]!;
        const events = flush(pkg);
        // Without -v a passing package prints nothing per test: show the package itself.
        if (!events.some((e) => e.type === "result")) {
          events.push({
            type: "result",
            path: [pkg],
            status: m[1] === "ok" ? "passed" : "failed",
            durationMs: parseDuration(m[3]),
          });
        }
        events.push({ type: "summary", ...totals });
        return events;
      }
      if (current && /^\s+/.test(line)) {
        buffer.push({ type: "output", path: current, line });
        const loc = LOCATION_RE.exec(line);
        const key = current.join("/");
        if (loc && !located.has(key)) {
          located.add(key);
          buffer.push({
            type: "location",
            path: current,
            location: { path: loc[1]!, line: Number(loc[2]), resolve: "name" },
          });
        }
      }
      return [];
    },
    clearOutput() {
      buffer = buffer.filter((e) => e.type !== "output");
    },
    end() {
      return flush(null);
    },
  };
}

interface GoEvent {
  Action: string;
  Package: string;
  Test?: string;
  Output?: string;
  Elapsed?: number;
}

interface GoPackage {
  tests: boolean;
  failed: boolean;
  /** Benchmark names, with whether Go reported a successful measurement or bench event. */
  benchmarks: Map<string, boolean>;
}

function benchmarkName(pkg: GoPackage, name: string): string {
  if (pkg.benchmarks.has(name)) return name;
  const withoutCpu = name.replace(/-\d+$/, "");
  return pkg.benchmarks.has(withoutCpu) ? withoutCpu : name;
}

export function goJsonEvent(line: string): GoEvent | null {
  if (!line.startsWith("{")) return null;
  try {
    const event = JSON.parse(line);
    if (!event || typeof event !== "object" || typeof event.Action !== "string") return null;
    const pkg = event.Package ?? event.ImportPath;
    if (
      typeof pkg !== "string" ||
      !pkg ||
      ![
        "start",
        "run",
        "pause",
        "cont",
        "output",
        "pass",
        "bench",
        "fail",
        "skip",
        "build-output",
        "build-fail",
      ].includes(event.Action)
    )
      return null;
    if (event.Test !== undefined && typeof event.Test !== "string") return null;
    if (event.Output !== undefined && typeof event.Output !== "string") return null;
    return { ...event, Package: pkg };
  } catch {
    return null;
  }
}

/** A test may print without ever ending the line: the rest of such a line is left out. */
const MAX_LINE = 1024 * 1024;

function joined(start: string, next: string): string {
  if (start.length > MAX_LINE) return start;
  const line = start + next;
  return line.length > MAX_LINE ? line.slice(0, MAX_LINE) + "…" : line;
}

/** test2json can split a line across output records, even with other tests' records between them. */
class GoLines {
  private readonly pending = new Map<string, string>();

  take(key: string, text?: string): string[] {
    const prefix = this.pending.get(key);
    if (text === undefined) {
      this.pending.delete(key);
      return prefix ? [prefix] : [];
    }
    const lines = text.split("\n");
    if (prefix) lines[0] = joined(prefix, lines[0]!);
    const rest = lines.pop()!;
    if (rest) this.pending.set(key, rest);
    else if (prefix) this.pending.delete(key);
    for (let i = 0; i < lines.length; i++) if (lines[i]!.endsWith("\r")) lines[i] = lines[i]!.slice(0, -1);
    return lines;
  }

  clear() {
    this.pending.clear();
  }

  end() {
    const rest = [...this.pending];
    this.pending.clear();
    return rest;
  }
}

export function goParser(): TestOutputParser {
  const plain = plainGoParser();
  const located = new Set<string>();
  const finished = new Set<string>();
  const output = new GoLines();
  const packages = new Map<string, GoPackage>();
  const totals = { passed: 0, failed: 0, skipped: 0 };

  function outputEvents(path: string[], lines: string[]): TestEvent[] {
    if (!lines.length) return [];
    const events: TestEvent[] = lines.map((line) => ({ type: "output", path, line }));
    const key = path.join("\0");
    if (located.has(key)) return events;
    const loc = lines.map((line) => /^\s*(\S.*\.go):(\d+)(?::(\d+))?:/.exec(line)).find(Boolean);
    if (loc) {
      located.add(key);
      events.push({
        type: "location",
        path,
        location: {
          path: loc[1]!,
          line: Number(loc[2]),
          ...(loc[3] ? { col: Number(loc[3]) } : {}),
          resolve: loc[1]!.startsWith("/") ? "path" : "name",
        },
      });
    }
    return events;
  }

  function finish(pkg: GoPackage, path: string[], status: keyof typeof totals, durationMs?: number): TestEvent[] {
    const key = path.join("\0");
    if (finished.has(key)) return [];
    finished.add(key);
    if (path.length === 2) {
      totals[status]++;
      if (status === "failed") pkg.failed = true;
    } else if (path.length === 1 && (!pkg.tests || (status === "failed" && !pkg.failed))) totals[status]++;
    return [{ type: "result", path, status, durationMs }];
  }

  return {
    feed(line) {
      const e = goJsonEvent(line);
      if (!e) return plain.feed(line);
      const pkg = packages.get(e.Package) ?? { tests: false, failed: false, benchmarks: new Map() };
      packages.set(e.Package, pkg);
      const benchmark = e.Test?.startsWith("Benchmark") ? e.Test : undefined;
      const name = benchmark && e.Action !== "run" ? benchmarkName(pkg, benchmark) : e.Test;
      const path = [e.Package, ...(name ? name.split("/") : [])];
      const key = path.join("\0");
      const printing = e.Action === "output" || e.Action === "build-output";
      const lines = output.take(key, printing ? (e.Output ?? "") : undefined);
      const events = outputEvents(path, lines);
      if (name) pkg.tests = true;
      if (e.Action === "run") {
        finished.delete(key);
        if (benchmark) pkg.benchmarks.set(benchmark, false);
        return [...events, { type: "start", path }];
      }
      if (e.Action === "bench") {
        if (name) pkg.benchmarks.set(name, true);
        return events;
      }
      if (printing) {
        if (e.Action === "output" && (!name || benchmark)) {
          const measurement = BENCHMARK_RE.exec(e.Output ?? "")?.[1];
          if (measurement) {
            const measured = benchmarkName(pkg, measurement);
            if (pkg.benchmarks.has(measured) && (!name || name === measured)) pkg.benchmarks.set(measured, true);
          }
        }
        return events;
      }
      if (!["pass", "fail", "skip", "build-fail"].includes(e.Action)) return events;
      const status = e.Action === "pass" ? "passed" : e.Action === "skip" ? "skipped" : "failed";
      const durationMs =
        typeof e.Elapsed === "number" && Number.isFinite(e.Elapsed) && e.Elapsed >= 0 ? e.Elapsed * 1000 : undefined;
      if (!name) {
        // Quiet benchmarks can emit measurements without a terminal event. Wait for the
        // package result so a failure from a later CPU setting can take precedence.
        for (const [test, measured] of pkg.benchmarks) {
          if (measured) events.push(...finish(pkg, [e.Package, ...test.split("/")], "passed"));
        }
        pkg.benchmarks.clear();
      }
      events.push(...finish(pkg, path, status, durationMs));
      if (events.length) events.push({ type: "summary", ...totals });
      return events;
    },
    clearOutput() {
      plain.clearOutput?.();
      output.clear();
    },
    end: () => [
      ...(plain.end?.() ?? []),
      ...output.end().flatMap(([key, line]) => outputEvents(key.split("\0"), [line])),
    ],
  };
}

/** The directories all of a run's packages are in: `example.com/shop/` for `…/shop/cart` and `…/shop/orders/api`. */
export function sharedPackagePath(packages: readonly string[]): string {
  if (packages.length < 2) return "";
  // A package built for a test is named `example.com/shop/cart [example.com/shop/cart.test]`.
  const paths = packages.map((name) => name.split(" [")[0]!.split("/"));
  const first = paths[0]!;
  let shared = 0;
  while (paths.every((path) => shared < path.length - 1 && path[shared] === first[shared])) shared++;
  return first
    .slice(0, shared)
    .map((directory) => `${directory}/`)
    .join("");
}

interface PendingFailure {
  block: TestifyBlock;
  mark: ConsoleMark;
  partial?: ConsoleMark;
  path: string[];
}

/** Decode text for the console, tracking each test's failure while the parser gets the original JSON. */
export class GoTestOutput extends TestStdout {
  private readonly lines = new GoLines();
  private readonly failures = new Map<string, PendingFailure>();

  constructor(feedLine: (line: string) => void) {
    super(feedLine, (line) => this.decode(line));
  }

  private finish(key: string, out: ConsoleChunk[]) {
    const failure = this.failures.get(key);
    if (!failure) return;
    this.failures.delete(key);
    const { block, mark, path } = failure;
    const comparison = block.comparison();
    if (!comparison) return;
    if (!path.length && block.test) path.push(...block.test.split("/"));
    if (!path.length) path.push("Go");
    const name = path.at(-1)!;
    out.push({ kind: "stdout", text: "", mark, diff: { path, name, comparison } });
  }

  private decode(raw: string): string | ConsoleChunk[] {
    const event = goJsonEvent(raw);
    const text = event ? (event.Output ?? "") : raw + "\n";
    const key = event ? event.Package + "\0" + (event.Test ?? "") : "";
    const printing = !event || event.Action === "output" || event.Action === "build-output";
    const lines = this.lines.take(key, printing ? text : undefined);
    if (!this.failures.has(key) && !lines.some((line) => line.includes("Error:"))) return text;

    const result = RESULT_RE.exec(text)?.[1];
    if (event?.Action === "pass" || event?.Action === "skip" || result === "PASS" || result === "SKIP") {
      this.failures.delete(key);
      return text;
    }
    const out: ConsoleChunk[] = [];
    let from = 0;
    for (const line of lines) {
      const newline = text.indexOf("\n", from);
      const end = newline < 0 ? text.length : newline + 1;
      let failure = this.failures.get(key);
      if (!failure?.block.add(line)) {
        this.finish(key, out);
        const block = TestifyBlock.start(line);
        failure = block
          ? { block, mark: {}, path: event ? [event.Package, ...(event.Test?.split("/") ?? [])] : [] }
          : undefined;
        if (failure) this.failures.set(key, failure);
      }
      if (end > from) out.push({ kind: "stdout", text: text.slice(from, end), mark: failure?.mark });
      else if (failure?.partial) failure.mark = failure.partial;
      from = end;
    }
    if (from < text.length) {
      const failure = this.failures.get(key);
      if (failure) failure.partial = {};
      out.push({ kind: "stdout", text: text.slice(from), mark: failure?.partial });
    }
    if (!printing) this.finish(key, out);
    return out;
  }

  override end(): ConsoleChunk[] {
    const out = super.end();
    for (const [key, line] of this.lines.end()) {
      const failure = this.failures.get(key);
      if (failure?.partial && failure.block.add(line)) failure.mark = failure.partial;
    }
    for (const key of this.failures.keys()) this.finish(key, out);
    return out;
  }

  override clearOutput() {
    this.lines.clear();
    this.failures.clear();
  }
}
