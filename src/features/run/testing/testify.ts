/** testify's Error field, its aligned continuation lines and optional Test and Messages fields. */
import type { Comparison } from "./comparison";
import { goString, goValue } from "./goValue";
import { unifiedDiff } from "./unifiedDiff";

const TRUNCATED = /<\.\.\. truncated>\)?$/;

export function testifyValues(expected: string, actual: string, diff: string[] = []): Comparison {
  const left = goValue(expected);
  const right = goValue(actual);
  if (diff.length && (left.pointer || right.pointer || TRUNCATED.test(expected) || TRUNCATED.test(actual))) {
    const sides = unifiedDiff(diff, "--- Expected", "+++ Actual");
    if (sides) return sides;
  }
  if (/^["`]/.test(expected) && /^["`]/.test(actual)) {
    const a = goString(expected);
    const b = goString(actual);
    if (
      a !== null &&
      b !== null &&
      (a.includes("\n") || b.includes("\n")) &&
      a.replaceAll("\r\n", "\n") !== b.replaceAll("\r\n", "\n")
    )
      return { expected: a, actual: b };
  }
  return { expected: left.text, actual: right.text };
}

const EQUALITY = /^(?:Not equal(?: \(comparing only exported fields\))?|Not same|Error message not equal):\s*(.*)$/;

export class TestifyBlock {
  private indent?: string;
  private field: "error" | "test" | "messages" = "error";
  private readonly lines: string[] = [];
  test?: string;

  private constructor(
    private readonly types: boolean,
    private readonly labelAt: number,
  ) {}

  static start(line: string): TestifyBlock | null {
    if (!line.includes("Error:")) return null;
    const message = /^\s*Error:\s+(.+)$/.exec(line)?.[1];
    if (!message) return null;
    const types = message.trimEnd() === "Types expected to match exactly";
    const pair = EQUALITY.exec(message);
    if (!types && !pair) return null;
    const block = new TestifyBlock(types, line.indexOf("Error:"));
    if (pair?.[1]) block.lines.push(pair[1]);
    return block;
  }

  /** False leaves the line to the next block. Error Trace (possibly several lines) precedes Error. */
  add(line: string): boolean {
    const continuation = this.indent && line.startsWith(this.indent);
    if (!continuation || this.indent!.length <= this.labelAt) {
      const label = line.trimStart();
      const test = /^Test:\s+(\S+)/.exec(label);
      if (test && this.field === "error") {
        this.test = test[1];
        this.field = "test";
        return true;
      }
      if (/^Messages:\s/.test(label)) {
        this.field = "messages";
        return true;
      }
      if (label.startsWith("Error:") || label.startsWith("Error Trace:")) return false;
    }
    if (this.indent !== undefined) {
      if (!continuation && !/^actual\s*: /.test(line)) return false;
      if (this.field === "error") this.lines.push(line.slice(this.indent.length));
      return true;
    }
    if (this.field !== "error") return false;
    const indent = /^\s*/.exec(line)![0];
    const text = line.slice(indent.length);
    if (!this.types && !/^(?:expected|actual\s*): /.test(text)) return false;
    this.indent = indent;
    this.lines.push(text);
    return true;
  }

  comparison(): Comparison | null {
    const lines = this.lines;
    if (this.types) {
      const match = /^(.+) != (.+)$/.exec(lines[0] ?? "");
      return match ? { expected: match[1]!, actual: match[2]! } : null;
    }
    if (!lines[0]?.startsWith("expected: ")) return null;
    const at = lines.findIndex((line) => /^actual\s*: /.test(line));
    if (at < 1) return null;
    const diff = lines.findIndex(
      (line, i) => i > at && line === "Diff:" && (lines[i - 1] === "" || lines[i + 1] === "--- Expected"),
    );
    const expected = lines.slice(0, at).join("\n").slice("expected: ".length);
    const end = diff < 0 ? lines.length : lines[diff - 1] === "" ? diff - 1 : diff;
    const actual = lines
      .slice(at, end)
      .join("\n")
      .replace(/^actual\s*: /, "");
    return testifyValues(expected, actual, diff < 0 ? [] : lines.slice(diff + 1));
  }
}

export function testifyComparisons(lines: readonly string[]) {
  const out: { after: number; comparison: Comparison }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const block = TestifyBlock.start(lines[i]!);
    if (!block) continue;
    while (i + 1 < lines.length && block.add(lines[i + 1]!)) i++;
    const comparison = block.comparison();
    if (comparison) out.push({ after: i + 1, comparison });
  }
  return out;
}
