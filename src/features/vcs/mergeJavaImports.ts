/**
 * Automatic resolution of conflicts that lie entirely inside a Java file's import block:
 * replaces the conflict with the deduplicated union of both sides' import statements, minus the
 * base imports that either side removed.
 */
import { javaLanguage } from "@codemirror/lang-java";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import type { SnapshotImports } from "@/editor/lsp/format";
import { tx } from "@/platform/i18n";
import { resolveConflictsWith, unresolved, type MergeChange } from "./mergeModel";

const HEADER_NODES = new Set(["PackageDeclaration", "ImportDeclaration", "LineComment", "BlockComment", ";"]);

interface TopNode {
  name: string;
  from: number;
  to: number;
  isError: boolean;
}

interface ImportLayout {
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

function analyzeJavaImports(raw: string): ImportLayout {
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
function extractPureImports(layout: ImportLayout, from: number, to: number): string[] | null {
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
  left: ImportLayout,
  right: ImportLayout,
  result: ImportLayout,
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

// Kotlin's CodeMirror mode is a tokenizer. Only handle complete, unambiguous
// directives in the file header. Leave comments, escaped names and wildcards to the user.
function analyzeKotlinImports(raw: string): ImportLayout {
  const source = raw.replace(/\r\n?/g, "\n");
  const imports: TopNode[] = [];
  let regionStart = 0;
  let regionEnd = 0;
  for (const line of source.split("\n")) {
    const text = line.trim();
    if (text && !imports.length && /^(?:package\s+[\w.]+;?|\/\/.*)$/.test(text)) {
      regionStart = regionEnd + line.length;
    } else if (text) {
      if (!/^import[ \t]+[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+(?:[ \t]+as[ \t]+[A-Za-z_]\w*)?;?$/.test(text)) break;
      const from = regionEnd + line.indexOf(text);
      imports.push({ name: "ImportDeclaration", from, to: from + text.length, isError: false });
    }
    regionEnd += line.length + 1;
  }
  return { source, regionStart, regionEnd, nodes: imports, imports };
}

function hasAmbiguousNames(layouts: ImportLayout[]): boolean {
  const names = new Map<string, string>();
  for (const { imports, source } of layouts) {
    for (const { from, to } of imports) {
      const directive = normalizeImport(source.slice(from, to)).replace(/;$/, "");
      const name = directive.split(/[. ]/).at(-1)!;
      if (names.has(name) && names.get(name) !== directive) return true;
      names.set(name, directive);
    }
  }
  return false;
}

/** Only merge complete imports, preserving removals from the base on either side. */
export function resolveImportConflicts(
  state: EditorState,
  ours: string,
  theirs: string,
  kotlin = false,
): TransactionSpec | null {
  const analyze = kotlin ? analyzeKotlinImports : analyzeJavaImports;
  const left = analyze(ours);
  const right = analyze(theirs);
  const result = analyze(state.doc.toString());
  if (kotlin && hasAmbiguousNames([left, right, result])) return null;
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

const importName = (statement: string): string =>
  normalizeImport(statement)
    .replace(/^import (?:static )?/, "")
    .replace(/;$/, "");

/** The groups of IDEA's default import layout, separated by blank lines: all other, `javax` and `java`, static. */
function importGroup(statement: string): number {
  if (/^import static /.test(normalizeImport(statement))) return 2;
  return /^javax?\./.test(importName(statement)) ? 1 : 0;
}

function compareImports(a: string, b: string): number {
  const x = importName(a);
  const y = importName(b);
  const javax = Number(y.startsWith("javax.")) - Number(x.startsWith("javax."));
  if (importGroup(a) === 1 && javax) return javax;
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Sorts, groups and deduplicates the Java import block. Null when that changes nothing or is not
 * safe: the block holds a comment or a syntax error, or a part of it is still to be merged.
 */
function sortJavaImports(state: EditorState): TransactionSpec | null {
  const layout = analyzeJavaImports(state.doc.toString());
  const from = layout.imports[0]?.from;
  const to = layout.imports.at(-1)?.to;
  if (from === undefined || to === undefined) return null;
  if (unresolved(state).some((c) => c.from <= to && c.to >= from)) return null;
  const statements = extractPureImports(layout, from, to);
  if (!statements) return null;
  const unique = [...new Map(statements.map((s) => [normalizeImport(s), s])).values()];
  const groups = [0, 1, 2].map((g) => unique.filter((s) => importGroup(s) === g).sort(compareImports));
  const insert = groups
    .filter((g) => g.length)
    .map((g) => g.join("\n"))
    .join("\n\n");
  return layout.source.slice(from, to) === insert ? null : { changes: { from, to, insert } };
}

/**
 * Optimize Imports in the merge result. While changes are unresolved the text is not the final one,
 * so nothing is removed as unused; Java imports are then still sorted.
 */
export const mergeImports = (java: boolean): SnapshotImports => ({
  incomplete: (state) =>
    unresolved(state).length
      ? tx(
          java
            ? "Unused imports are removed only after all changes are resolved"
            : "Imports can be optimized after all changes are resolved",
        )
      : null,
  cleanUp: java ? deduplicateJavaImports : undefined,
  organize: java ? (state) => sortJavaImports(state) ?? deduplicateJavaImports(state) : undefined,
});

/**
 * Removes duplicate Java import statements in the file's import block, keeping the first
 * occurrence of each normalized statement. Works even when the class body below has syntax errors
 * or no language server is available.
 */
export function deduplicateJavaImports(state: EditorState): TransactionSpec | null {
  const layout = analyzeJavaImports(state.doc.toString());
  const seen = new Set<string>();
  const changes: Array<{ from: number; to: number }> = [];
  const { doc } = state;

  for (const node of layout.imports) {
    if (node.isError) continue;
    const key = normalizeImport(layout.source.slice(node.from, node.to));
    if (!seen.has(key)) {
      seen.add(key);
      continue;
    }
    const startLine = doc.lineAt(node.from);
    const endLine = doc.lineAt(node.to);
    const beforeOnLine = doc.sliceString(startLine.from, node.from);
    const afterOnLine = doc.sliceString(node.to, endLine.to);
    const ownsLines = !/\S/.test(beforeOnLine) && !/\S/.test(afterOnLine);

    let from: number;
    let to: number;
    if (ownsLines) {
      if (endLine.to < doc.length) {
        from = startLine.from;
        to = endLine.to + 1;
      } else if (startLine.from > 0) {
        from = startLine.from - 1;
        to = endLine.to;
      } else {
        from = startLine.from;
        to = endLine.to;
      }
    } else if (/\S[ \t]+$/.test(beforeOnLine)) {
      from = node.from - (beforeOnLine.length - beforeOnLine.trimEnd().length);
      to = node.to;
    } else if (/^[ \t]+\S/.test(afterOnLine)) {
      from = node.from;
      to = node.to + (afterOnLine.length - afterOnLine.trimStart().length);
    } else {
      from = node.from;
      to = node.to;
    }

    const prev = changes[changes.length - 1];
    if (prev && from < prev.to) from = prev.to;
    if (from < to) changes.push({ from, to });
  }

  return changes.length ? { changes } : null;
}
