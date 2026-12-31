/**
 * Syntax fallbacks for navigation, highlighting and rename (IDEA's dumb mode):
 * used only when the language server is not ready / failing (or, for rename,
 * answers nothing over code with syntax errors). Everything here claims only
 * what the structure service is certain about; ambiguity becomes candidates.
 */
import type { ChangeSpec, Text } from "@codemirror/state";
import type { Location, Pos, Range, SymbolKind, SymbolMatch } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { structure, type Locals, type LocalSymbol, type NodeAt } from "@/editor/structure";
import { comparePos, posToOffset, rangeContains, rangeToOffsets } from "./positions";
import {
  declaredNames,
  importedNames,
  isJvmLanguage,
  matchImports,
  narrowByImports,
  packageOf,
  receiverTypes,
} from "./jvmImports";
import { tx } from "@/platform/i18n";
import { charAround } from "@/platform/codePoints";

/** Subtle marker for answers that did not come from the language server. */
export const SYNTAX_NOTE = "Based on syntax (language server not ready)";

/** A declaration candidate; index symbols carry their name, kind and container. */
export interface DeclarationTarget extends Location {
  name?: string;
  kind?: SymbolKind;
  container?: string | null;
  /** Index symbols only: whether the declaration carries its implementation. */
  definition?: boolean;
}

export type DeclarationFallback =
  /** No grammar for the language: the fallback has nothing to say. */
  | { kind: "unsupported" }
  /** Certain local definition, or every index symbol of that name and role. */
  | { kind: "targets"; targets: DeclarationTarget[]; ambiguous: boolean };

const TYPE_KINDS: ReadonlySet<SymbolKind> = new Set([
  "class",
  "interface",
  "struct",
  "enum",
  "trait",
  "typeAlias",
  "typeParameter",
]);
const CALLABLE_KINDS: ReadonlySet<SymbolKind> = new Set(["function", "method", "constructor", "macro", ...TYPE_KINDS]);
const NON_DECLARATIONS: ReadonlySet<SymbolKind> = new Set(["file", "package", "module", "namespace", "unknown"]);

export type UsageRole = "type" | "call" | "new" | "other";

const TYPE_NODE = /(^|_)type_identifier$|^user_type$|^scoped_type_identifier$/;
const TYPE_PARENT =
  /^(generic_type|user_type|nullable_type|type_annotation|type_arguments|scoped_type_identifier|qualified_type|array_type)$/;
const CALL_PARENT = /(^|_)(call|invocation)(_expression)?$|^call$/;
const NEW_PARENT = /^(new_expression|object_creation_expression|instance_creation_expression|constructor_invocation)$/;

/** What the syntax tree tells about the identifier: a type reference, a call, a `new`… */
export function usageRole(at: NodeAt | null): UsageRole {
  if (!at) return "other";
  const { node } = at;
  const parent = at.ancestors[0];
  if (parent && NEW_PARENT.test(parent.kind)) return "new";
  if (TYPE_NODE.test(node.kind) || node.field === "type" || (parent && TYPE_PARENT.test(parent.kind))) return "type";
  if (
    parent &&
    CALL_PARENT.test(parent.kind) &&
    (node.field === "function" || node.field === "name" || node.field == null)
  )
    return "call";
  return "other";
}

const DECLARATION = /(declaration|definition|declarator)$/;

/** Whether the syntax tree puts the identifier at `at` as the name of a declaration (`int f()`'s `f`). */
export function isDeclarationName(at: NodeAt | null): boolean {
  const parent = at?.ancestors[0];
  return !!parent && at.node.field === "name" && DECLARATION.test(parent.kind);
}

/** Index symbols that may be the declaration of `name` used in `role`. */
export function filterSymbols(matches: readonly SymbolMatch[], name: string, role: UsageRole): SymbolMatch[] {
  return matches.filter((m) => {
    if (m.name !== name || NON_DECLARATIONS.has(m.kind)) return false;
    switch (role) {
      case "type":
      case "new":
        return TYPE_KINDS.has(m.kind) || m.kind === "constructor";
      case "call":
        return CALLABLE_KINDS.has(m.kind);
      default:
        return true;
    }
  });
}

function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1) : "";
}

/** Extensions whose code can reference each other's declarations. */
const FAMILIES: readonly string[][] = [
  ["java", "kt", "kts", "scala", "groovy"],
  ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "vue", "svelte"],
  ["c", "h", "cc", "cpp", "cxx", "hpp", "hh", "hxx", "cu", "cuh", "m", "mm"],
  ["py", "pyi"],
  ["rb", "rake"],
  ["ex", "exs"],
  ["hs", "lhs"],
];

/** Whether a declaration in `target` can be referenced from code in `from` (same language family). */
export function compatibleFiles(from: string, target: string): boolean {
  const a = extensionOf(from);
  const b = extensionOf(target);
  if (!a || a === b) return true;
  const family = FAMILIES.find((f) => f.includes(a));
  return family ? family.includes(b) : false;
}

/** Current file first, then files of the same extension, then by path / position. */
export function rankTargets<T extends Location>(targets: readonly T[], currentPath: string): T[] {
  const ext = extensionOf(currentPath);
  const rank = (t: T) => (t.path === currentPath ? 0 : extensionOf(t.path) === ext ? 1 : 2);
  return [...targets].sort(
    (a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path) || comparePos(a.range.start, b.range.start),
  );
}

function sameRange(a: Range, b: Range) {
  return comparePos(a.start, b.start) === 0 && comparePos(a.end, b.end) === 0;
}

/** Local declaration targets: the definition when certain, else every same-scope declaration. */
export function localTargets(path: string, symbol: LocalSymbol): { targets: DeclarationTarget[]; ambiguous: boolean } {
  const ranges = symbol.certain ? [symbol.definition] : [symbol.definition, ...symbol.conflicts];
  const unique = ranges.filter((r, i) => ranges.findIndex((o) => sameRange(o, r)) === i);
  unique.sort((a, b) => comparePos(a.start, b.start));
  return {
    targets: unique.map((range) => ({ path, range, name: symbol.name })),
    ambiguous: unique.length > 1,
  };
}

const SYMBOL_LIMIT = 500;

/**
 * Index definitions named `name` — what the project index knows beyond the language
 * server's scope: only the roots `path` may navigate into (its own root plus its
 * configured dependencies; see Project Structure › Dependencies). No local-variable
 * heuristics: an empty server answer stays authoritative about the code it analyses.
 */
export async function indexDefinitions(path: string, name: string): Promise<DeclarationTarget[]> {
  const matches = await call(commands.navIndexDefinitions(name, path));
  const symbols = filterSymbols(matches, name, "other").filter((s) => compatibleFiles(path, s.path));
  return rankTargets(
    symbols.map((s) => ({
      path: s.path,
      range: s.range,
      name: s.name,
      kind: s.kind,
      container: s.container,
      definition: s.definition,
    })),
    path,
  );
}

/**
 * Exact-name declarations from the whole project index, filtered by use and language
 * family. `definitionsOnly` keeps symbols that carry their implementation (C/C++ prototypes
 * out), for Go to Implementation.
 */
export async function projectIndexDefinitions(
  path: string,
  name: string,
  role: UsageRole,
  definitionsOnly = false,
): Promise<DeclarationTarget[]> {
  const matches = await call(commands.findSymbols(name, "all", SYMBOL_LIMIT));
  const symbols = filterSymbols(matches, name, role).filter(
    (s) => (!definitionsOnly || s.definition) && compatibleFiles(path, s.path),
  );
  return rankTargets(
    symbols.map((s) => ({
      path: s.path,
      range: s.range,
      name: s.name,
      kind: s.kind,
      container: s.container,
      definition: s.definition,
    })),
    path,
  );
}

/**
 * Go to Declaration without a language server: a certain local definition,
 * otherwise project index symbols with exactly that name (filtered by the
 * syntactic role when the tree tells). Call after `whenSynced`.
 */
export async function declarationFallback(
  doc: { doc: number; path: string; language: string },
  text: Text,
  pos: Pos,
  signal?: AbortSignal,
  allowMember = true,
): Promise<DeclarationFallback> {
  const support = await structure.support(doc.language);
  if (!support.tree) return { kind: "unsupported" };
  let locals: Locals | null = null;
  if (support.locals) locals = await structure.locals(doc.doc, pos, { signal });
  if (locals?.status === "local") return { kind: "targets", ...localTargets(doc.path, locals.symbol) };
  if (!allowMember && locals?.status === "notLocal" && locals.reason === "member")
    return { kind: "targets", targets: [], ambiguous: false };

  const at = await structure.nodeAt(doc.doc, { start: pos, end: pos }, { signal });
  if (locals?.status === "noIdentifier" && at?.node.kind !== "preproc_arg")
    return { kind: "targets", targets: [], ambiguous: false };
  if (!allowMember && at?.node.kind === "field_identifier") return { kind: "targets", targets: [], ambiguous: false };
  const name = locals?.status === "notLocal" ? locals.name : identifierText(text, at, pos);
  if (!name) return { kind: "targets", targets: [], ambiguous: false };
  // A member (`obj.name`) can be any member of that name; only a plain name has a syntactic role.
  const member = locals?.status === "notLocal" && locals.reason === "member";
  const role = member ? "other" : usageRole(at);
  const targets = isJvmLanguage(doc.language)
    ? await jvmDefinitions(doc, text, pos, name, role, at, member)
    : await projectIndexDefinitions(doc.path, name, role);
  return { kind: "targets", targets, ambiguous: targets.length > 1 };
}

/** At most this many same-named candidates are read for their package. */
const MAX_PACKAGE_READS = 20;

/**
 * Index symbols `name` refers to in a JVM source file: of several same-named classes, the one
 * the file's imports or package mean; for a name an import introduces (`import a.B as C`), `a.B`.
 */
async function jvmDefinitions(
  doc: { path: string; language: string },
  text: Text,
  pos: Pos,
  name: string,
  role: UsageRole,
  at: NodeAt | null,
  member: boolean,
): Promise<DeclarationTarget[]> {
  const inImport = at?.ancestors.some((n) => /^import(_declaration)?$/.test(n.kind)) ?? false;
  const source = text.toString();
  const imported = importedNames(source, name, inImport ? posToOffset(text, pos) : undefined);
  const declared = declaredNames(imported, name);
  const targets = await projectIndexDefinitions(doc.path, name, role);
  // `obj.name` is a member of that name first of all.
  if (declared.some((n) => n !== name) && (inImport || !member || !targets.length)) {
    const renamed = await importedDefinitions(doc.path, source, name, declared, role, imported);
    // The file's own `name` may hide the imported one.
    if (renamed.length) return inImport ? renamed : [...targets.filter((t) => t.path === doc.path), ...renamed];
  }
  if (targets.length < 2) return targets;
  if (member) {
    const start = at ? posToOffset(text, at.node.range.start) : posToOffset(text, pos);
    const types = receiverTypes(doc.language, source, start);
    // An inherited member is declared in another class: then all of them stay.
    const own = types && targets.filter((t) => t.container && types.includes(t.container.split(/[.$]/).pop()!));
    if (own?.length) return own;
  }
  if (targets.length > MAX_PACKAGE_READS) return targets;
  return narrowByImports(doc.language, source, name, targets, await qualifiedNames(name, targets), imported);
}

/** Index symbols called one of `declared` that `name` means by the file's imports and package. */
async function importedDefinitions(
  path: string,
  source: string,
  name: string,
  declared: readonly string[],
  role: UsageRole,
  imported: readonly string[],
): Promise<DeclarationTarget[]> {
  const named = await Promise.all(declared.map((n) => projectIndexDefinitions(path, n, role)));
  const symbols = named.flat().filter((t) => t.kind !== "constructor");
  if (!symbols.length || symbols.length > MAX_PACKAGE_READS) return [];
  return matchImports(source, name, symbols, await qualifiedNames(name, symbols), imported);
}

/** Fully qualified names of JVM classes called `name`, from the package their files declare. */
async function qualifiedNames(name: string, targets: readonly DeclarationTarget[]) {
  const packages = new Map<string, string | null>();
  await Promise.all(
    [...new Set(targets.map((t) => t.path))].map(async (path) => {
      const content = await call(commands.fsReadText(path)).catch(() => null);
      packages.set(path, content === null ? null : packageOf(content));
    }),
  );
  return (t: DeclarationTarget) => {
    const pkg = packages.get(t.path);
    if (pkg === null || pkg === undefined) return null;
    const outer = t.container ? `${t.container}.` : "";
    return `${pkg ? `${pkg}.` : ""}${outer}${t.name ?? name}`;
  };
}

/**
 * The project's class that `name` means in a JVM source file by its imports and package, for a
 * server that doesn't read the other JVM languages' sources. Empty when they name none.
 */
export async function importedClassDefinitions(path: string, text: Text, name: string): Promise<DeclarationTarget[]> {
  const source = text.toString();
  const imported = importedNames(source, name);
  return importedDefinitions(path, source, name, declaredNames(imported, name), "type", imported);
}

const IDENT = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const IDENT_PART = /[\p{L}\p{N}_$]/u;

/** Name of a leaf identifier node, or the identifier at `pos` in a macro replacement body. */
export function identifierText(text: Text, at: NodeAt | null, pos: Pos): string | null {
  if (at?.node.kind === "preproc_arg") {
    if (pos.line >= text.lines) return null;
    const line = text.line(pos.line + 1).text;
    let from = Math.min(pos.col, line.length);
    let to = from;
    while (from > 0 && IDENT_PART.test(charAround(line, from - 1))) from--;
    while (to < line.length && IDENT_PART.test(charAround(line, to))) to++;
    const name = line.slice(from, to);
    return IDENT.test(name) ? name : null;
  }
  if (!at || !/identifier|^name$|^constant$|^word$/.test(at.node.kind)) return null;
  const { from, to } = rangeToOffsets(text, at.node.range);
  const name = text.sliceString(from, to);
  return IDENT.test(name) ? name : null;
}

/** Whether `targets` is just the declaration the caret is on (IDEA then shows usages). */
export function isSelfTarget(targets: readonly Location[], path: string, pos: Pos): boolean {
  return targets.length === 1 && targets[0]!.path === path && rangeContains(targets[0]!.range, pos);
}

// ---------------------------------------------------------------------------
// Highlight usages

export interface LocalHighlight {
  range: Range;
  kind: "write" | "text";
}

/** Same-scope occurrences of a certain local (the definition marked as a write). */
export function localHighlights(locals: Locals): LocalHighlight[] | null {
  if (locals.status !== "local" || !locals.symbol.certain) return null;
  const { symbol } = locals;
  return [
    { range: symbol.definition, kind: "write" as const },
    ...symbol.references.map((range) => ({ range, kind: "text" as const })),
  ].sort((a, b) => comparePos(a.range.start, b.range.start));
}

// ---------------------------------------------------------------------------
// Rename

/** Languages whose shorthand fields (`{ x }`, `S { x }`) name both a key and a variable;
 * the web containers host the same TS/JS inside their `<script>` blocks. */
const SHORTHAND_LANGUAGES = new Set([
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
  "rust",
  "vue",
  "svelte",
  "html",
  "jsp",
]);
const SHORTHAND_NODES = new Set([
  "shorthand_property_identifier",
  "shorthand_property_identifier_pattern",
  "shorthand_field_identifier",
]);

export interface RenameOccurrence {
  range: Range;
  /** `{ x }` shorthand: renaming must keep the key (`{ x: y }`). */
  shorthand: boolean;
}

export function isShorthand(at: NodeAt | null): boolean {
  if (!at) return false;
  if (SHORTHAND_NODES.has(at.node.kind)) return true;
  return at.ancestors[0]?.kind === "shorthand_field_initializer";
}

export interface LocalRenamePlan {
  symbol: LocalSymbol;
  occurrences: RenameOccurrence[];
}

export type RenamePlanResult =
  | { kind: "plan"; plan: LocalRenamePlan }
  /** Not something the syntax fallback may rename; `message` says why. */
  | { kind: "refused"; message: string }
  | { kind: "unsupported" };

/** Plans an in-file rename of the local at `pos` (definition + same-scope references). Call after `whenSynced`. */
export async function planLocalRename(
  doc: { doc: number; language: string },
  pos: Pos,
  signal?: AbortSignal,
): Promise<RenamePlanResult> {
  const support = await structure.support(doc.language);
  if (!support.locals) return { kind: "unsupported" };
  const locals = await structure.locals(doc.doc, pos, { signal });
  if (locals.status === "noIdentifier") return { kind: "refused", message: "This element can't be renamed" };
  if (locals.status === "notLocal")
    return {
      kind: "refused",
      message: tx`Can't rename '${locals.name}' based on syntax: only local variables can be renamed this way`,
    };
  const { symbol } = locals;
  const ranges = [symbol.definition, ...symbol.references].sort((a, b) => comparePos(a.start, b.start));
  const shorthand = SHORTHAND_LANGUAGES.has(doc.language)
    ? await Promise.all(ranges.map((r) => structure.nodeAt(doc.doc, r, { signal }).then(isShorthand)))
    : ranges.map(() => false);
  return {
    kind: "plan",
    plan: { symbol, occurrences: ranges.map((range, i) => ({ range, shorthand: shorthand[i]! })) },
  };
}

/** CodeMirror changes renaming every occurrence; shorthands keep their key. Null when the text no longer matches. */
export function renameChanges(doc: Text, plan: LocalRenamePlan, newName: string): ChangeSpec[] | null {
  const out: ChangeSpec[] = [];
  for (const o of plan.occurrences) {
    const { from, to } = rangeToOffsets(doc, o.range);
    if (doc.sliceString(from, to) !== plan.symbol.name) return null;
    out.push({ from, to, insert: o.shorthand ? `${plan.symbol.name}: ${newName}` : newName });
  }
  return out;
}

/** Why a syntax-based rename needs confirmation (empty: safe to apply). */
export async function renameRisks(
  doc: number,
  plan: LocalRenamePlan,
  newName: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const risks: string[] = [];
  const { symbol } = plan;
  if (!symbol.certain)
    risks.push(
      `'${symbol.name}' is declared ${symbol.conflicts.length + 1} times in this scope; occurrences were assigned by position.`,
    );
  const clashes = (await structure.identifiers(doc, newName, { signal })).filter(
    (o) => !o.qualified && rangeContains(symbol.scope, o.range.start),
  );
  if (clashes.length)
    risks.push(
      `'${newName}' is already used in this scope (${clashes.length} ${clashes.length === 1 ? "occurrence" : "occurrences"}).`,
    );
  return risks;
}

export const VALID_NAME = IDENT;
