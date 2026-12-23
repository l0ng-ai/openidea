import type { Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

/** Variables that are the same in every scope. */
export const SUPERGLOBALS: Record<string, true> = {
  $GLOBALS: true,
  $_SERVER: true,
  $_GET: true,
  $_POST: true,
  $_FILES: true,
  $_COOKIE: true,
  $_SESSION: true,
  $_REQUEST: true,
  $_ENV: true,
  $this: true,
};

/** Properties (`public $x;`, `self::$x`), `$this` and the superglobals are not locals. */
export function phpLocalName(node: SyntaxNode, doc: Text): string | undefined {
  const parent = node.parent;
  if (parent?.name === "ClassMemberName") return;
  if (parent?.name === "VariableDeclarator" && parent.parent?.name === "PropertyDeclaration") return;
  const name = doc.sliceString(node.from, node.to);
  return SUPERGLOBALS[name] ? undefined : name;
}
