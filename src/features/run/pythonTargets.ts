import type { RunTarget } from "./targets";

/** Whether each line starts inside a triple-quoted string. */
export function inTripleQuotes(lines: readonly string[]): boolean[] {
  let open: string | null = null;
  return lines.map((line) => {
    const inside = open !== null;
    // Only triple quotes are tracked; one in a one-line string or a comment throws it off.
    for (const [quote] of line.matchAll(/"""|'''/g)) open = open === null ? quote : open === quote ? null : open;
    return inside;
  });
}

/** Test declarations and script entry points shared by file runs and the gutter. */
export function pythonTargets(lines: string[], strings = inTripleQuotes(lines)): RunTarget[] {
  const out: RunTarget[] = [];
  const classes: Array<{ indent: number; suite: RunTarget; start: number }> = [];
  // A TestCase may inherit tests. A plain Test* class needs a test method or nested suite.
  function closeClasses(indent: number) {
    while (classes.length && classes.at(-1)!.indent >= indent) {
      const { suite, start } = classes.pop()!;
      if (!suite.unittest && out.length === start + 1) out.pop();
    }
  }

  let skipBody: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (strings[i] || !line.trim() || /^\s*#/.test(line)) continue;
    const indent = /^\s*/.exec(line)![0].replace(/\t/g, "    ").length;
    if (skipBody !== undefined && indent > skipBody) continue;
    skipBody = undefined;
    closeClasses(indent);
    const parent = classes.at(-1);
    const cls = /^\s*class\s+(\w+)\s*(?:\(([^)]*))?/.exec(line);
    if (cls) {
      const name = cls[1]!;
      const unittest = /TestCase\b/.test(cls[2] ?? "");
      if (!unittest && !name.startsWith("Test")) {
        skipBody = indent;
        continue;
      }
      const path = [...(parent?.suite.path ?? []), name];
      const suite: RunTarget = { line: i, kind: "suite", name, path, ...(unittest ? { unittest } : {}) };
      classes.push({ indent, suite, start: out.length });
      out.push(suite);
      continue;
    }
    const def = /^\s*(?:async\s+)?def\s+(\w+)\s*\(/.exec(line);
    if (def) {
      skipBody = indent;
      const name = def[1]!;
      const unittest = parent?.suite.unittest;
      if (parent && !unittest && (name === "__init__" || name === "__new__")) {
        // pytest skips classes with a custom constructor, including methods above it.
        out.length = parent.start;
        classes.pop();
        skipBody = parent.indent;
      } else if (name.startsWith("test")) {
        const path = [...(parent?.suite.path ?? []), name];
        out.push({ line: i, kind: "test", name: path.join("."), path, ...(unittest ? { unittest } : {}) });
      }
      continue;
    }
    if (indent === 0 && /^if\s+__name__\s*==\s*['"]__main__['"]\s*:/.test(line)) {
      out.push({ line: i, kind: "main", name: "main", path: [] });
      skipBody = indent;
    }
  }
  closeClasses(0);
  return out;
}
