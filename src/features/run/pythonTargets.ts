import type { RunTarget } from "./targets";

/** Whether each line starts inside a triple-quoted string. */
export function inTripleQuotes(lines: readonly string[]): boolean[] {
  let open: string | null = null;
  return lines.map((line) => {
    const inside = open !== null;
    if (!line.includes('"""') && !line.includes("'''")) return inside;
    let quote: string | null = open;
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (c === "\\") i++;
      else if (quote) {
        if (line.startsWith(quote, i)) {
          i += quote.length - 1;
          quote = null;
        }
      } else if (c === "#") break;
      else if (c === '"' || c === "'") {
        quote = line.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        i += quote.length - 1;
      }
    }
    open = quote?.length === 3 ? quote : null;
    return inside;
  });
}

/** The line after a `def` / `class` header at `from` (which may span lines), or -1 when its body is on the header's line. */
export function pythonBodyLine(lines: readonly string[], from: number): number {
  let depth = 0;
  for (let i = from; i < lines.length; i++) {
    // Stop at the next declaration if this header is incomplete.
    if (i > from && /^\s*(?:class|(?:async\s+)?def)\s+/.test(lines[i]!)) return -1;
    // A `#` in a string of the header is taken as a comment.
    const code = lines[i]!.replace(/#.*$/, "");
    for (let k = 0; k < code.length; k++) {
      const c = code[k]!;
      if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) depth--;
      else if (c === ":" && depth === 0) return code.slice(k + 1).trim() ? -1 : i + 1;
    }
  }
  return -1;
}

/** The arguments of a class header, split at the commas outside brackets. */
function classBases(args: string): string[] {
  const bases = [""];
  let depth = 0;
  for (const c of args) {
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    if (c === "," && depth === 0) bases.push("");
    else bases[bases.length - 1] += c;
  }
  return bases.map((base) => base.trim());
}

/** Test declarations and script entry points shared by file runs and the gutter. */
export function pythonTargets(lines: string[], strings = inTripleQuotes(lines)): RunTarget[] {
  const out: RunTarget[] = [];
  const classes: Array<{ indent: number; suite: RunTarget; start: number }> = [];
  // Whether the class last declared at a dotted path is a TestCase, for later classes that extend it.
  const testCases = new Map<string, boolean>();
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
    // A closing parenthesis at column zero still belongs to the declaration.
    const declaration = i;
    if (/^\s*(?:class|(?:async\s+)?def)\s+[\p{XID_Start}_]\p{XID_Continue}*\s*\(/u.test(line)) {
      const body = pythonBodyLine(lines, i);
      if (body > i) i = body - 1;
    }
    const header =
      i === declaration
        ? line
        : lines
            .slice(declaration, i + 1)
            .map((l) => l.replace(/#.*$/, ""))
            .join(" ");
    const cls = /^\s*class\s+([\p{XID_Start}_]\p{XID_Continue}*)\s*(?:\(([^)]*))?/u.exec(header);
    if (cls) {
      const name = cls[1]!;
      const bases = cls[2] ?? "";
      const scope = parent?.suite.path ?? [];
      const unittest =
        /TestCase\b/.test(bases) ||
        classBases(bases).some((base) => testCases.get([...scope, base].join(".")) ?? testCases.get(base));
      const path = [...scope, name];
      testCases.set(path.join("."), unittest);
      if (!unittest && !name.startsWith("Test")) {
        skipBody = indent;
        continue;
      }
      const suite: RunTarget = { line: declaration, kind: "suite", name, path, ...(unittest ? { unittest } : {}) };
      classes.push({ indent, suite, start: out.length });
      out.push(suite);
      continue;
    }
    const def = /^\s*(?:async\s+)?def\s+([\p{XID_Start}_]\p{XID_Continue}*)\s*\(/u.exec(header);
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
        out.push({ line: declaration, kind: "test", name: path.join("."), path, ...(unittest ? { unittest } : {}) });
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
