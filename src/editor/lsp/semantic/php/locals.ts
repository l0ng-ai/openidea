import type { Text } from "@codemirror/state";
import type { Tree } from "@lezer/common";
import type { SemanticRange } from "../languages";

/** Variables PHP provides in every scope: not locals of the code that reads them. */
const SUPERGLOBALS = new Set([
  "$GLOBALS",
  "$_SERVER",
  "$_GET",
  "$_POST",
  "$_FILES",
  "$_COOKIE",
  "$_SESSION",
  "$_REQUEST",
  "$_ENV",
  "$this",
]);

/**
 * Variables and parameters coloured by name from the parse tree, for Semantic highlighting
 * when the server sends no tokens (Intelephense has none). Properties (`public $x;`,
 * `self::$x`), `$this` and the superglobals are not locals.
 */
export function phpLocalRanges(
  tree: Tree,
  doc: Text,
  rainbow: ((name: string) => string) | undefined,
): SemanticRange[] {
  if (!rainbow) return [];
  const ranges: SemanticRange[] = [];
  tree.iterate({
    enter(cursor) {
      if (cursor.name !== "VariableName") return;
      const parent = cursor.node.parent;
      if (parent?.name === "ClassMemberName") return;
      if (parent?.name === "VariableDeclarator" && parent.parent?.name === "PropertyDeclaration") return;
      const name = doc.sliceString(cursor.from, cursor.to);
      if (SUPERGLOBALS.has(name)) return;
      ranges.push({ from: cursor.from, to: cursor.to, className: rainbow(name), source: "fallback" });
    },
  });
  return ranges;
}
