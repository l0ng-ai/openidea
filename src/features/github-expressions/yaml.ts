/** Reads keys and values from the editor's own YAML syntax tree (`@lezer/yaml`). */
import type { Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";

const VALUES = new Set([
  "BlockMapping",
  "FlowMapping",
  "BlockSequence",
  "FlowSequence",
  "Literal",
  "QuotedLiteral",
  "BlockLiteral",
  "Anchored",
  "Tagged",
]);

/** The value among the children of `node`, without the anchor and tag before it. */
function valueIn(node: SyntaxNode): SyntaxNode | null {
  for (let child = node.lastChild; child; child = child.prevSibling) {
    if (VALUES.has(child.name)) return child.name === "Anchored" || child.name === "Tagged" ? valueIn(child) : child;
  }
  return null;
}

/** The text of a scalar, its quotes left out and its escapes left as they are. */
export function scalarText(doc: Text, node: SyntaxNode | null): string {
  if (!node) return "";
  const text = doc.sliceString(node.from, node.to);
  if (node.name === "QuotedLiteral") return text.slice(1, -1);
  if (node.name !== "BlockLiteral") return text;
  const content = node.getChild("BlockLiteralContent");
  return content ? doc.sliceString(content.from, content.to) : "";
}

const keyOf = (doc: Text, pair: SyntaxNode) => {
  const key = pair.getChild("Key");
  return key && scalarText(doc, valueIn(key));
};

/** The pairs of a mapping, by key; the value is null after a bare `key:`. */
export function pairs(doc: Text, node: SyntaxNode | null): Map<string, SyntaxNode | null> {
  const found = new Map<string, SyntaxNode | null>();
  for (const pair of node?.getChildren("Pair") ?? []) {
    const key = keyOf(doc, pair);
    if (key) found.set(key, valueIn(pair));
  }
  return found;
}

export const items = (node: SyntaxNode | null): Array<SyntaxNode | null> =>
  (node?.getChildren("Item") ?? []).map(valueIn);

export const rootOf = (tree: Tree): SyntaxNode | null => {
  const document = tree.topNode.getChild("Document");
  return document && valueIn(document);
};

/** The value under `path`, whose steps are keys and item numbers. */
export function valueAt(doc: Text, root: SyntaxNode | null, path: readonly string[]): SyntaxNode | null {
  let node = root;
  for (const step of path) {
    node = (node?.name.endsWith("Sequence") ? items(node)[Number(step)] : pairs(doc, node).get(step)) ?? null;
  }
  return node;
}

/** The keys and item numbers that lead to `node`; null inside a key. */
function pathTo(doc: Text, node: SyntaxNode): string[] | null {
  const path: string[] = [];
  for (let at: SyntaxNode | null = node; at; at = at.parent) {
    if (at.name === "Key") return null;
    if (at.name === "Pair") path.unshift(keyOf(doc, at) ?? "");
    else if (at.name === "Item") {
      let index = 0;
      for (let before = at.prevSibling; before; before = before.prevSibling) if (before.name === "Item") index++;
      path.unshift(String(index));
    }
  }
  return path;
}

export interface ScalarBefore {
  path: string[];
  /** The scalar's text up to the position. */
  text: string;
}

/** The scalar `pos` is in or after on the same line, up to `pos`; empty text after a bare `key:`. */
export function scalarBefore(doc: Text, tree: Tree, pos: number): ScalarBefore | null {
  const line = doc.lineAt(pos);
  const end = line.from + doc.sliceString(line.from, pos).trimEnd().length;
  // `resolve`, not `resolveInner`: a script can have another language's tree inside it.
  let node = tree.resolve(pos, -1);
  if (!/Literal/.test(node.name)) node = tree.resolve(end, -1);
  if (node.name === ":" && node.parent?.name === "Pair") {
    const path = pathTo(doc, node);
    return path && { path, text: "" };
  }
  if (!/^(?:Literal|QuotedLiteral|BlockLiteralContent)$/.test(node.name)) return null;
  // After the closing quote.
  if (node.name === "QuotedLiteral" && node.to <= pos && node.to - node.from > 1) {
    if (doc.sliceString(node.from, node.from + 1) === doc.sliceString(node.to - 1, node.to)) return null;
  }
  const path = pathTo(doc, node);
  const from = node.from + (node.name === "QuotedLiteral" ? 1 : 0);
  return path && { path, text: doc.sliceString(from, pos) };
}
