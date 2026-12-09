/**
 * Automatic resolution of conflicts that lie entirely inside a Java file's import block:
 * replaces the conflict with the deduplicated union of both sides' import statements, minus the
 * base imports that either side removed.
 */
import { javaLanguage } from "@codemirror/lang-java";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { resolveConflictsWith, type MergeChange } from "./mergeModel";

const HEADER_NODES = new Set(["PackageDeclaration", "ImportDeclaration", "LineComment", "BlockComment", ";"]);

interface TopNode {
  name: string;
  from: number;
  to: number;
  isError: boolean;
}

interface JavaImportLayout {
  source: string;
  regionStart: number;
  regionEnd: number;
  nodes: readonly TopNode[];
  imports: readonly TopNode[];
}

function isPlainImport(node: SyntaxNode): boolean {
  let plain = true;
  node.cursor().iterate((child) => {
    if (child.type.isError || child.name === "LineComment" || child.name === "BlockComment") plain = false;
  });
  return plain;
}

function analyzeJavaImports(raw: string): JavaImportLayout {
  const source = raw.replace(/\r\n?/g, "\n");
  const top = javaLanguage.parser.parse(source).topNode;
  let regionStart = 0;
  let regionEnd = source.length;
  const nodes: TopNode[] = [];
  const imports: TopNode[] = [];

  for (let child = top.firstChild; child; child = child.nextSibling) {
    const isError = child.type.isError || (child.name === "ImportDeclaration" && !isPlainImport(child));
    const entry: TopNode = { name: child.name, from: child.from, to: child.to, isError };
    nodes.push(entry);

    if (child.name === "PackageDeclaration") {
      if (regionEnd === source.length) regionStart = Math.max(regionStart, child.to);
      continue;
    }
    if (child.name === "ImportDeclaration") {
      if (regionEnd === source.length) imports.push(entry);
      continue;
    }
    if (!HEADER_NODES.has(child.name) || isError) {
      if (regionEnd === source.length) regionEnd = child.from;
    }
  }

  return { source, regionStart, regionEnd, nodes, imports };
}

function normalizeImport(statement: string): string {
  return statement
    .replace(/\s*([.;])\s*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Verifies that `[from, to]` sits strictly inside the file's import block and contains only
 * complete, valid `ImportDeclaration` statements plus whitespace. Returns their source texts,
 * or `null` if the range touches non-import code, comments, or syntax errors.
 */
function extractPureImports(layout: JavaImportLayout, from: number, to: number): string[] | null {
  if (from < layout.regionStart || to > layout.regionEnd || from > to) return null;
  const matched: TopNode[] = [];
  for (const node of layout.nodes) {
    if (node.to <= from) continue;
    if (node.from >= to) break;
    if (node.name !== "ImportDeclaration" || node.isError) return null;
    if (node.from < from || node.to > to) return null;
    matched.push(node);
  }
  let pos = from;
  for (const node of matched) {
    if (/\S/.test(layout.source.slice(pos, node.from))) return null;
    pos = node.to;
  }
  if (/\S/.test(layout.source.slice(pos, to))) return null;
  return matched.map((node) => layout.source.slice(node.from, node.to).trim());
}

function leadingBlankPrefix(slice: string): string {
  const match = /^([ \t]*\n)+/.exec(slice);
  return match ? match[0] : "";
}

function trailingBlankSuffix(slice: string): string {
  const match = /\n([ \t]*\n)+$/.exec(slice);
  return match ? match[0].slice(1) : "";
}

function conflictImports(
  change: MergeChange,
  left: JavaImportLayout,
  right: JavaImportLayout,
  result: JavaImportLayout,
): string[] | null {
  const leftImports = extractPureImports(left, change.leftRange[0], change.leftRange[1]);
  const rightImports = extractPureImports(right, change.rightRange[0], change.rightRange[1]);
  const resultImports = extractPureImports(result, change.from, change.to);
  if (!leftImports || !rightImports || !resultImports) return null;
  if (leftImports.length === 0 && rightImports.length === 0) return null;

  // Three-way: an import of the base (the unedited result) that either side removed stays removed.
  const keys = (list: readonly string[]) => new Set(list.map(normalizeImport));
  const kept = [keys(leftImports), keys(rightImports)];
  const removed = new Set(resultImports.map(normalizeImport).filter((key) => kept.some((side) => !side.has(key))));
  return [...leftImports, ...rightImports].filter((stmt) => !removed.has(normalizeImport(stmt)));
}

function renderImportConflict(change: MergeChange, statements: readonly string[], seen: Set<string>): string {
  const merged: string[] = [];
  for (const stmt of statements) {
    const key = normalizeImport(stmt);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(stmt);
  }

  const leading = leadingBlankPrefix(change.left) || leadingBlankPrefix(change.right);
  const trailingBlank = trailingBlankSuffix(change.left) || trailingBlankSuffix(change.right);
  const needsNewline = change.left.endsWith("\n") || change.right.endsWith("\n") || change.base.endsWith("\n");

  if (merged.length === 0) return "";
  return `${leading}${merged.join("\n")}${needsNewline ? "\n" : ""}${trailingBlank}`;
}

/**
 * Resolves every unresolved conflict in `state` that lies wholly within the Java import block
 * to the deduplicated union of both sides' imports, without the base imports either side removed.
 */
export function resolveJavaImportConflicts(state: EditorState, ours: string, theirs: string): TransactionSpec | null {
  const left = analyzeJavaImports(ours);
  const right = analyzeJavaImports(theirs);
  const result = analyzeJavaImports(state.doc.toString());
  return resolveConflictsWith(state, (changes) => {
    const candidates = changes.flatMap((change) => {
      const statements = conflictImports(change, left, right, result);
      return statements ? [{ change, statements }] : [];
    });
    // Imports inside these ranges will be replaced by the same transaction.
    const seen = new Set<string>();
    for (const node of result.imports) {
      if (!candidates.some(({ change }) => node.from >= change.from && node.to <= change.to)) {
        seen.add(normalizeImport(result.source.slice(node.from, node.to)));
      }
    }
    return new Map(
      candidates.map(({ change, statements }) => [change, renderImportConflict(change, statements, seen)]),
    );
  });
}
