import type { Text } from "@codemirror/state";

/**
 * The imports an override copied from a base class needs: names its signature uses that the
 * current file does not bind, imported the way the base class's file binds them.
 */

/** How a module binds a top-level name: an import statement (`from m import x`, `import m`) or its own definition. */
export type Binding = { import: string } | { defined: true };

interface Statement {
  /** First and last line, 0-based. */
  from: number;
  to: number;
  /** The code on one line, comments dropped and strings emptied. */
  code: string;
}

/** Strings, comments, `\` at the end of a line, brackets and line breaks. */
export const PYTHON_TOKEN =
  /("""|''')(?:[^\\"']+|\\[\s\S]|(?!\1)["'])*\1?|(["'])(?:[^\\"'\n]+|\\[\s\S]|(?!\2)["'])*\2?|#.*|\\\n|[([{]|[)\]}]|\n/g;
/** Starts a statement even below a bracket that isn't closed yet. */
const NEW_STATEMENT = /^(?:import|from|class|def|async\s+def)\s|^@/;
/** A line that can stand in the parentheses of an import. */
const IMPORTED_NAMES = /^(?:\s|$|[#),]|\w+(?:\s+as\s+\w+)?\s*(?:[,)#]|$))/;

/** The statements of `lines` outside any block (`a; b` is one). */
function topLevelStatements(lines: readonly string[]): Statement[] {
  const out: Statement[] = [];
  const text = lines.join("\n");
  let from = 0;
  let line = 0;
  let code = "";
  let depth = 0;
  let pos = 0;
  /** Whether `next` can't belong to the statement read so far, though a bracket is open. */
  const interrupts = (next: string) =>
    NEW_STATEMENT.test(next) || (lines[from]!.startsWith("from ") && !IMPORTED_NAMES.test(next));
  const end = () => {
    if (/^\S/.test(code)) out.push({ from, to: line, code });
  };
  for (const m of text.matchAll(PYTHON_TOKEN)) {
    const token = m[0];
    code += text.slice(pos, m.index);
    pos = m.index + token.length;
    if (token === "\n" && (!depth || interrupts(lines[line + 1]!))) {
      end();
      from = line + 1;
      code = "";
      depth = 0;
    } else if (m[1] || m[2]) code += '""';
    else if (/\s/.test(token[token.length - 1]!)) code += " ";
    else if (!token.startsWith("#")) {
      code += token;
      depth = Math.max(0, depth + ("([{".includes(token) ? 1 : -1));
    }
    line += token.split("\n").length - 1;
  }
  code += text.slice(pos);
  end();
  return out;
}

/** Top-level names `lines` bind (imports, classes, functions, assignments). */
export function topLevelBindings(lines: readonly string[]): Map<string, Binding> {
  const out = new Map<string, Binding>();
  for (const { code } of topLevelStatements(lines)) {
    const def = /^(?:async\s+)?(?:class|def|type)\s+(\w+)/.exec(code);
    if (def) {
      if (!out.has(def[1]!)) out.set(def[1]!, { defined: true });
      continue;
    }
    for (const text of code.split(";").map((part) => part.trim())) {
      const from = /^from\s+(\S+)\s+import\b(.*)$/.exec(text);
      const imp = /^import\s+(.*)$/.exec(text);
      if (from) {
        for (const part of from[2]!.replace(/[()]/g, "").split(",")) {
          const m = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
          if (m) out.set(m[2] ?? m[1]!, { import: `from ${from[1]} import ${m[1]}${m[2] ? ` as ${m[2]}` : ""}` });
        }
      } else if (imp) {
        for (const part of imp[1]!.split(",")) {
          const m = /^\s*([\w.]+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
          if (m) out.set(m[2] ?? m[1]!.split(".")[0]!, { import: `import ${m[1]}${m[2] ? ` as ${m[2]}` : ""}` });
        }
      } else {
        const name = /^(\w+)\s*(?:(?::[^=]*)?=(?!=)|:)/.exec(text)?.[1];
        if (name && !out.has(name)) out.set(name, { defined: true });
      }
    }
  }
  return out;
}

/** The module `name` (a base class as written, `Base` or `mod.Base`) is imported from in `lines`; null if it is not imported. */
export function importedFrom(lines: readonly string[], name: string): string | null {
  const head = name.split(".")[0]!;
  const binding = topLevelBindings(lines).get(head);
  if (!binding || !("import" in binding)) return null;
  const from = /^from\s+(\S+)\s+import\s+(\w+)/.exec(binding.import);
  if (from)
    return name.includes(".") ? `${from[1]}.${from[2]}${name.slice(head.length, name.lastIndexOf("."))}` : from[1]!;
  const imp = /^import\s+([\w.]+)/.exec(binding.import)!;
  return name.includes(".") ? imp[1]! + name.slice(head.length, name.lastIndexOf(".")) : null;
}

/**
 * Import statements for `names` that `current` does not bind and the base file binds
 * (`base`); `module` is where the base file's own definitions are imported from ("" for the
 * current file, null when unknown).
 */
export function neededImports(
  names: readonly string[],
  current: ReadonlyMap<string, Binding>,
  base: ReadonlyMap<string, Binding>,
  module: string | null,
): string[] {
  const out = new Set<string>();
  for (const name of names) {
    if (current.has(name)) continue;
    const binding = base.get(name);
    if (!binding) continue;
    if ("import" in binding) {
      // The base file's relative imports mean something else here.
      if (module === "" || !/^from\s+\./.test(binding.import)) out.add(binding.import);
    } else if (module) out.add(`from ${module} import ${name}`);
  }
  return [...out];
}

function importLineOf(lines: readonly string[], statements: readonly Statement[]): number {
  const body = statements.findIndex(({ code }) => /^(class|def|async\s+def|@)/.test(code));
  const last = statements.slice(0, body < 0 ? undefined : body).findLast(({ code }) => /^(import|from)\s/.test(code));
  if (last) return last.to + 1;
  // A module docstring and leading comments stay first.
  const first = statements[0]?.code.split(";")[0]!.replace(/[()\s]/g, "") ?? "";
  const docstring = /^(?:[rRuU]?"")+$/.test(first);
  return statements[docstring ? 1 : 0]?.from ?? lines.length;
}

/** 0-based line before which new imports go: after the file's last top-level import, else before its first statement. */
export function importLine(lines: readonly string[]): number {
  return importLineOf(lines, topLevelStatements(lines));
}

function placeStatements(
  lines: readonly string[],
  present: readonly Statement[],
  statements: readonly string[],
): { appended: Map<number, string>; added: string[] } {
  const appended = new Map<number, string>();
  const grouped = new Map<string, string[]>();
  const added: string[] = [];
  for (const statement of statements) {
    const from = /^from\s+(\S+)\s+import\s+(.+)$/.exec(statement);
    if (!from) {
      added.push(statement);
      continue;
    }
    const existing = present.find(
      (s) => s.code.startsWith(`from ${from[1]} import `) && !/[(#\\*;]/.test(lines[s.from]!),
    )?.from;
    if (existing !== undefined) appended.set(existing, `${appended.get(existing) ?? ""}, ${from[2]}`);
    else grouped.set(from[1]!, [...(grouped.get(from[1]!) ?? []), from[2]!]);
  }
  for (const [module, names] of grouped) added.push(`from ${module} import ${names.join(", ")}`);
  return { appended, added };
}

/**
 * Where `statements` go in `lines`: names imported `from` a module the file already imports from
 * on one line are added to that line (0-based number, text appended); the rest are new lines,
 * one per module, inserted at `importLine`.
 */
export function placeImports(
  lines: readonly string[],
  statements: readonly string[],
): { appended: Map<number, string>; added: string[] } {
  return placeStatements(lines, topLevelStatements(lines), statements);
}

/** A document's lines with a planner that places any number of import sets against them. */
export interface ImportContext {
  /** The document's lines. */
  lines: string[];
  /** The changes that add `statements` to the document, placed by `placeImports`. */
  changes(statements: readonly string[]): { from: number; insert: string }[];
}

/** Reads `doc` once so many `changes` calls skip re-tokenizing it. */
export function importContext(doc: Text): ImportContext {
  const lines = doc.toJSON();
  const present = topLevelStatements(lines);
  const before = importLineOf(lines, present);
  return {
    lines,
    changes(statements) {
      const { appended, added } = placeStatements(lines, present, statements);
      const changes = [...appended].map(([n, text]) => ({ from: doc.line(n + 1).to, insert: text }));
      if (added.length) {
        changes.push(
          before < doc.lines
            ? { from: doc.line(before + 1).from, insert: `${added.join("\n")}\n` }
            : { from: doc.length, insert: `\n${added.join("\n")}` },
        );
      }
      return changes;
    },
  };
}

/** The changes that add `statements` to `doc`, placed by `placeImports`. */
export function importChanges(doc: Text, statements: readonly string[]): { from: number; insert: string }[] {
  return importContext(doc).changes(statements);
}
