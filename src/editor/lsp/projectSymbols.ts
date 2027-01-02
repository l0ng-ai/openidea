/**
 * Project-index symbols for the second Basic completion: top-level Python
 * definitions from other files, with the import that brings them into scope.
 */
import type { Text } from "@codemirror/state";
import type { CompletionItem, CompletionKind, SymbolKind, SymbolMatch, TextEdit } from "@/bindings";
import { pythonImportPath } from "@/editor/navigation/pythonTests";
import { offsetsToRange } from "./positions";
import { importContext, topLevelBindings } from "./semantic/python/imports";

/** Symbol kinds that can be imported from a Python module's top level. */
const TOP_LEVEL_KINDS: ReadonlySet<SymbolKind> = new Set<SymbolKind>([
  "class",
  "interface",
  "trait",
  "typeAlias",
  "struct",
  "enum",
  "function",
  "variable",
  "constant",
]);

const COMPLETION_KIND: Record<SymbolKind, CompletionKind> = {
  file: "file",
  module: "module",
  namespace: "module",
  package: "module",
  class: "class",
  interface: "interface",
  struct: "class",
  enum: "class",
  enumMember: "constant",
  trait: "interface",
  function: "function",
  method: "method",
  constructor: "constructor",
  field: "variable",
  property: "property",
  variable: "variable",
  constant: "constant",
  typeParameter: "typeParameter",
  typeAlias: "class",
  macro: "function",
  event: "event",
  operator: "operator",
  key: "text",
  widget: "text",
  unknown: "text",
};

function topLevelKind(kind: unknown): kind is SymbolKind {
  return typeof kind === "string" && TOP_LEVEL_KINDS.has(kind as SymbolKind);
}

/**
 * Completion items for project symbols matching the typed word. Top-level names
 * already bound in the current file are skipped, and each item carries the
 * `from <module> import <name>` edit its acceptance adds.
 */
export function projectSymbolItems(
  matches: readonly SymbolMatch[],
  ctx: { docPath: string; docText: Text; root: string | null; sourceRoots: readonly string[] },
): CompletionItem[] {
  if (!matches.length) return [];
  const imports = importContext(ctx.docText);
  const bound = topLevelBindings(imports.lines);
  const seen = new Set<string>();
  const items: CompletionItem[] = [];
  for (const entry of matches as readonly unknown[]) {
    if (!entry || typeof entry !== "object") continue;
    const m = entry as Partial<SymbolMatch>;
    const name = m.name;
    if (typeof name !== "string" || !name) continue;
    const path = m.path;
    if (typeof path !== "string" || !path) continue;
    const kind = m.kind;
    if (!topLevelKind(kind)) continue;
    if (m.container != null || path === ctx.docPath || bound.has(name)) continue;
    const module = pythonImportPath(path, ctx.root, ctx.sourceRoots);
    if (!module) continue;
    const key = `${name}\0${module}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const additionalEdits: TextEdit[] = imports.changes([`from ${module} import ${name}`]).map((c) => ({
      range: offsetsToRange(ctx.docText, c.from, c.from),
      new_text: c.insert,
    }));
    items.push({
      label: name,
      labelDetail: null,
      labelDescription: module,
      detail: null,
      kind: COMPLETION_KIND[kind],
      documentation: null,
      sortText: null,
      filterText: null,
      preselect: false,
      deprecated: false,
      insertText: name,
      isSnippet: false,
      replaceRange: null,
      replaceRangeTab: null,
      additionalEdits,
      commitCharacters: [],
      command: null,
      data: null,
      server: 0,
      distance: null,
    });
  }
  return items;
}
