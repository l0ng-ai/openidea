/**
 * Test runner output parsing. Each framework parser turns plain output lines
 * (ANSI already stripped) into events; `TestResults` folds them into a tree.
 */
import type { ConsoleChunk } from "../console";
import type { Comparison } from "./comparison";

export type TestStatus = "running" | "passed" | "failed" | "skipped";

export interface TestLocation {
  path: string;
  /** 1-based, as printed. */
  line?: number;
  col?: number;
  /** `name`: a file name to look up in the project; `pythonModule` or `rubyTest`: a test without a reported file. */
  resolve: "path" | "name" | "rubyTest" | "pythonModule";
  /** JVM frames: the class's binary name; `path` is then the file under its package directory. */
  className?: string;
  /** No line: the describe chain and name of a JS test to find in the file (Cypress reports none). */
  test?: string[];
}

export type TestEvent =
  | { type: "start"; path: string[] }
  | {
      type: "result";
      path: string[];
      status: Exclude<TestStatus, "running">;
      durationMs?: number;
      /** Name used by the test runner's XML report when it differs from the path's method identity. */
      reportName?: string;
      /** Titles the test may have in the source when its printed name ends with tags (Playwright), longest first. */
      titles?: string[];
      /** Expected and actual values the runner reported with a failure, for Show Diff. */
      comparison?: Comparison;
    }
  | { type: "location"; path: string[]; location: TestLocation }
  /** `failure`: a line of the failure's message or stack trace, which no cap on the test's output leaves out. */
  | { type: "output"; path: string[]; line: string; failure?: boolean }
  /** The runner named the test at `from` in full: its results and its tests' are now at `into`. */
  | { type: "move"; from: string[]; into: string[] }
  | { type: "summary"; passed?: number; failed?: number; skipped?: number; durationMs?: number }
  /** A watch mode cycle begins: its results replace the previous ones. */
  | { type: "reset" }
  /** A watch mode cycle has reported all its results. */
  | { type: "end" };

export interface TestOutputParser {
  feed(line: string): TestEvent[];
  /** Clear All also discards fragments of output lines still being assembled. */
  clearOutput?(): void;
  /** Emits anything buffered (process exit). */
  end?(): TestEvent[];
}

/** Parses `3 ms`, `(1.2 s)`, `0.00s`, `12ms`, `1m 3s` into milliseconds. */
export function parseDuration(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const s = text.replace(/[()]/g, "").trim();
  let total = 0;
  let matched = false;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(ms|s|sec|m|min)\b/g)) {
    matched = true;
    const v = Number(m[1]);
    total += m[2] === "ms" ? v : m[2] === "m" || m[2] === "min" ? v * 60_000 : v * 1000;
  }
  return matched ? Math.round(total * 1000) / 1000 : undefined;
}

/** Formats a duration the way the test tree shows it: `850 ms`, `1.25 s`, `2 m 5 s`. */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1).replace(/\.?0+$/, "")} s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)} m ${s % 60} s`;
}

/**
 * Stdout of a runner that prints machine-readable records (`go test -json`, PHPUnit `--teamcity`):
 * feeds complete, unsplit lines to the test parser and returns their console text. A line shows as
 * stdout, or as a chunk of its own kind (a test's stderr reported on stdout, `testStdErr`). With `mark`,
 * the text that starts a record, an unfinished line shows at once up to where a record may start: progress
 * dots, a debugger's prompt.
 */
export class TestStdout {
  private pending = "";
  /** How much of `pending` already shows. */
  private shown = 0;
  constructor(
    private readonly feedLine: (line: string) => void,
    private readonly display: (line: string) => string | ConsoleChunk | ConsoleChunk[],
    private readonly mark?: string,
  ) {}
  clearOutput?(): void;
  feed(text: string): ConsoleChunk[] {
    this.pending += text;
    const lines = this.pending.split("\n");
    this.pending = lines.pop()!;
    const out = this.chunks(lines);
    const end = this.mark ? unmarkedLength(this.pending, this.mark) : 0;
    if (end > this.shown) {
      append(out, { kind: "stdout", text: this.pending.slice(this.shown, end) });
      this.shown = end;
    }
    return out;
  }
  end(): ConsoleChunk[] {
    const pending = this.pending;
    this.pending = "";
    return pending ? this.chunks([pending]) : [];
  }
  /** Consecutive lines of one kind in one chunk. */
  private chunks(lines: string[]): ConsoleChunk[] {
    const out: ConsoleChunk[] = [];
    for (const raw of lines) {
      const line = raw.replace(/\r$/, "");
      this.feedLine(line);
      const shown = this.display(line);
      if (Array.isArray(shown)) {
        for (const chunk of shown) append(out, chunk);
      } else append(out, typeof shown === "string" ? { kind: "stdout", text: shown.slice(this.shown) } : shown);
      this.shown = 0;
    }
    return out;
  }
}

/** Adds a chunk, to the last one when they are of one kind. */
function append(out: ConsoleChunk[], chunk: ConsoleChunk) {
  if (!chunk.text && !chunk.diff) return;
  const last = out[out.length - 1];
  if (last?.kind === chunk.kind && !last.mark && !chunk.mark) last.text += chunk.text;
  else out.push({ ...chunk });
}

/** The length of an unfinished line up to `mark`, a beginning of it at the end, or the `\r` of a line break. */
function unmarkedLength(line: string, mark: string): number {
  const at = line.indexOf(mark);
  if (at >= 0) return at;
  for (let n = Math.min(mark.length - 1, line.length); n > 0; n--)
    if (line.endsWith(mark.slice(0, n))) return line.length - n;
  return line.endsWith("\r") ? line.length - 1 : line.length;
}
