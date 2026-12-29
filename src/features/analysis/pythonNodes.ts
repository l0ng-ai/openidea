import type { SyntaxNode, Tree } from "@lezer/common";

const indexes = new WeakMap<Tree, Map<string, SyntaxNode[]>>();
const EMPTY: readonly SyntaxNode[] = [];

/**
 * All nodes of `tree` whose type is `name`, in document order. The first request for a tree walks
 * it once and indexes every named node by type, so the Python syntax inspections that share one
 * parse tree do not each walk the whole tree.
 */
export function nodesNamed(tree: Tree, name: string): readonly SyntaxNode[] {
  let index = indexes.get(tree);
  if (!index) {
    index = new Map<string, SyntaxNode[]>();
    const current = index;
    tree.iterate({
      enter: (ref) => {
        let list = current.get(ref.name);
        if (!list) current.set(ref.name, (list = []));
        list.push(ref.node);
      },
    });
    indexes.set(tree, current);
  }
  return index.get(name) ?? EMPTY;
}
