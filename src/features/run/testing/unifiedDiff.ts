import type { Comparison } from "./comparison";

/**
 * The two sides of the unified diff Minitest or testify prints in place of long or multi-line values. It has only
 * the changed lines and those around them: the `@@` line before each further part stays on both sides.
 */
export function unifiedDiff(lines: readonly string[], expectedLabel: string, actualLabel: string): Comparison | null {
  let at = lines.findIndex((l, i) => l === expectedLabel && lines[i + 1] === actualLabel) + 2;
  if (at < 2) return null;
  const expected: string[] = [];
  const actual: string[] = [];
  for (let hunk; (hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(lines[at] ?? ""));) {
    if (expected.length || actual.length) {
      expected.push(lines[at]!);
      actual.push(lines[at]!);
    }
    at++;
    let left = Number(hunk[1] ?? 1);
    let right = Number(hunk[2] ?? 1);
    while (left > 0 || right > 0) {
      const line = lines[at++] ?? "";
      // Anything else stands for lines left out of a long output.
      if (!/^[ +-]/.test(line)) return null;
      if (line[0] !== "+" && left--) expected.push(line.slice(1));
      if (line[0] !== "-" && right--) actual.push(line.slice(1));
    }
  }
  return expected.length || actual.length ? { expected: expected.join("\n"), actual: actual.join("\n") } : null;
}
