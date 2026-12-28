/** The values of a failed `std.testing` assertion, as the standard library prints them before the test fails. */
import type { Comparison } from "./comparison";

type Values = [expected: string, actual: string];

/** The errors of the assertions below; a test that fails with another one got past what they printed. */
const ERROR_RE = /\bTest(?:Expected(?:Equal|Error|ApproxEqAbs|ApproxEqRel)|UnexpectedError)\b/;

/** How much of the end of the output to search: a test may print any amount of its own. */
export const MAX_LINES = 10_000;

const SLICES_RE = /^={12} expected this output: ={13} {2}len: /;
const FOUND_SLICES_RE = /^={13} instead found this: ={14} {2}len: /;
const APPROX_RE = /actual (\S+), not within (?:absolute|relative) tolerance \S+ of expected (\S+)$/;
const FOUND = ", found ";

/** The index of the first line from `from` on that passes `test`, or -1. */
function next(lines: readonly string[], from: number, test: (line: string, at: number) => boolean): number {
  for (let at = from; at < lines.length; at++) if (test(lines[at]!, at)) return at;
  return -1;
}

/** `expectEqualStrings`, `expectFmt`: each text ends with `␃` and an empty line. */
function strings(lines: readonly string[], at: number): { values: Values; end: number } | null {
  const after = (from: number, header: string) =>
    next(lines, from, (l, i) => l === header && lines[i - 1] === "" && !!lines[i - 2]?.endsWith("␃"));
  const found = after(at + 3, "======== instead found this: =========");
  const end = found < 0 ? -1 : after(found + 3, "======================================");
  if (end < 0) return null;
  // A line's trailing space or tab is printed with `⏎` after it.
  const text = (from: number, to: number) =>
    lines
      .slice(from, to)
      .map((l) => l.replace(/([ \t])⏎$/, "$1"))
      .join("\n")
      .slice(0, -1);
  // The lines that differ are printed once more: a title, then a label, the line and a mark under it for each.
  const again = lines[end + 1]?.startsWith("First difference occurs on line ") ? 7 : 0;
  return { values: [text(at + 1, found - 1), text(found + 1, end - 1)], end: end + again };
}

/** `expectEqualSlices`: an item (or 16 bytes) per line between empty lines. */
function slices(lines: readonly string[], at: number): { values: Values; end: number } | null {
  const found = next(lines, at + 3, (l) => FOUND_SLICES_RE.test(l));
  const end = found < 0 ? -1 : next(lines, found + 3, (l) => l === "=".repeat(48));
  if (end < 0) return null;
  const items = (from: number, to: number) => lines.slice(from + 2, to - 1).join("\n");
  return { values: [items(at, found), items(found, end)], end };
}

/** `expectEqual`, `expectEqualDeep`, `expectError` and the approximate ones. The test's own print may be before it. */
function singleLine(line: string): Values | null {
  const found = line.lastIndexOf(FOUND);
  // Not a field as in `.{ .expected = 1 }`.
  const value =
    found < 0
      ? undefined
      : line
          .slice(0, found)
          .split(/expected (?!= )/)
          .slice(1)
          .at(-1);
  if (value !== undefined)
    return [
      value.replace(/^(?:type|slice ptr|slice len) /, ""),
      line.slice(found + FOUND.length).replace(/^type /, ""),
    ];
  const approx = APPROX_RE.exec(line);
  return approx && [approx[2]!, approx[1]!];
}

/**
 * The values of the last assertion in `printed`, what the test printed before it failed. `failure` is
 * the line that names the error.
 */
export function zigComparison(printed: readonly string[], failure: string): Comparison | null {
  if (!ERROR_RE.test(failure)) return null;
  const lines = printed.slice(-MAX_LINES);
  let last: Values | null = null;
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    const block =
      line === "====== expected this output: ========="
        ? strings(lines, at)
        : SLICES_RE.test(line)
          ? slices(lines, at)
          : null;
    const values = block?.values ?? singleLine(line);
    if (block) at = block.end;
    // `expectEqualDeep` ends with the outermost values, where Zig may leave out the difference: `.{ ... }`.
    if (values && (block || values[0] !== values[1])) last = values;
  }
  // The same for a difference that isn't printed, as in a long slice.
  return !last || last[0] === last[1] ? null : { expected: last[0], actual: last[1] };
}
