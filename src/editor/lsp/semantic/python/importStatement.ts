/**
 * The import statement of the symbol Quick Documentation shows: the module this file already
 * imports it from, else the project module that declares it.
 */
import type { Text } from "@codemirror/state";
import { call, commands, type Location } from "@/platform/ipc";
import { readFileLines } from "../../files";
import { pythonDottedChainAt, pythonImports, pythonImportsOf } from "./externalDocs";

const statementsByDocument = new WeakMap<Text, Map<string, Promise<string | null>>>();

function importsOf(source: string | Text): readonly [name: string, target: string][] {
  return typeof source === "string" ? pythonImports(source) : pythonImportsOf(source);
}

const DECLARATION =
  /^(\s*)(?:((?:async\s+)?def\s+|class\s+|type\s+)([\p{L}_][\p{L}\p{N}_]*)|([\p{L}_][\p{L}\p{N}_]*)\s*(?::|=(?!=)))/u;
/** Blocks whose names are still the module's; the `__name__` one doesn't run on import. */
const MODULE_BLOCK = /^\s*(?:if(?!.*\b__name__\b)|elif|else|try|except|finally|with)\b/;

/** The name declared at `line`:`col`, if other modules can import it: not a member, a local or a parameter. */
export function importableNameAt(lines: readonly string[], line: number, col: number): string | null {
  const m = DECLARATION.exec(lines[line] ?? "");
  if (!m) return null;
  let indent = m[1]!.length;
  if (col < indent || col > indent + (m[2]?.length ?? 0)) return null;
  for (let i = line - 1; indent > 0 && i >= 0; i--) {
    const text = lines[i]!;
    const at = text.search(/[^\s]/);
    if (at < 0 || at >= indent || text[at] === "#") continue;
    if (!MODULE_BLOCK.test(text)) return null;
    indent = at;
  }
  return indent === 0 ? (m[3] ?? m[4]!) : null;
}

async function resolveImportStatement(
  file: string,
  source: string | Text,
  chain: string,
  loc: Location,
): Promise<string | null> {
  const lines = await readFileLines(loc.path);
  const name = lines && importableNameAt(lines, loc.range.start.line, loc.range.start.col);
  if (!name) return null;
  const head = chain.split(".")[0]!;
  // A declaration of this file is not what an import of the same name binds.
  const imports = loc.path === file ? [] : importsOf(source).filter(([local]) => local === head);
  const targets = [...new Set(imports.map(([, target]) => target + chain.slice(head.length)))];
  // Another name at the declaration: the symbol is a module, or its module renames an import.
  const names = targets.length ? targets.filter((t) => t.includes(".")) : [chain];
  if (!names.some((t) => t.slice(t.lastIndexOf(".") + 1) === name)) return null;
  const [target] = targets;
  // Imported from one of several modules, or by a relative import: where it is declared tells.
  const module =
    target && targets.length === 1 && !target.startsWith(".")
      ? target.slice(0, target.lastIndexOf("."))
      : await call(commands.navPythonModule(loc.path));
  return module ? `from ${module} import ${name}` : null;
}

/**
 * `from pkg.mod import name` for the symbol at `pos` of `file`, declared at `declaration`; null when it
 * can't be imported by name.
 */
export async function pythonImportStatement(
  file: string,
  source: string | Text,
  pos: number,
  declaration: () => Promise<Location | null>,
): Promise<string | null> {
  const chain = pythonDottedChainAt(source, pos);
  const loc = chain && (await declaration());
  if (!chain || !loc) return null;
  if (typeof source === "string") return resolveImportStatement(file, source, chain, loc);
  const key = `${file}\0${pos}\0${loc.path}\0${loc.range.start.line}:${loc.range.start.col}`;
  let statements = statementsByDocument.get(source);
  if (!statements) {
    statements = new Map();
    statementsByDocument.set(source, statements);
  }
  const cached = statements.get(key);
  if (cached) return cached;
  const pending = resolveImportStatement(file, source, chain, loc);
  statements.set(key, pending);
  try {
    return await pending;
  } catch (error) {
    statements.delete(key);
    throw error;
  }
}
