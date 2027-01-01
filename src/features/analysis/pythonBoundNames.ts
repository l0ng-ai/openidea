/**
 * Bound-name collection shared by the Python syntax inspections: bindings, imports, match
 * captures, type aliases and type parameters, collected once per syntax tree.
 */
import type { Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { nodesNamed } from "./pythonNodes";
import { collectBindings } from "./pythonShadowingBuiltins";

/** Names bound by an import statement, in the way Python binds them. */
export function importNames(statement: SyntaxNode, doc: Text): string[] {
  const children: SyntaxNode[] = [];
  for (let child = statement.firstChild; child; child = child.nextSibling) {
    if (child.name !== "Comment") children.push(child);
  }
  let importAt = -1;
  let fromImport = false;
  for (let i = 0; i < children.length; i++) {
    const text = doc.sliceString(children[i]!.from, children[i]!.to);
    if (text === "from") fromImport = true;
    else if (text === "import") {
      importAt = i;
      break;
    }
  }
  if (importAt < 0) return [];
  const segments: SyntaxNode[][] = [[]];
  for (let i = importAt + 1; i < children.length; i++) {
    const child = children[i]!;
    if (doc.sliceString(child.from, child.to) === ",") {
      segments.push([]);
      continue;
    }
    segments[segments.length - 1]!.push(child);
  }
  const out: string[] = [];
  for (const segment of segments) {
    if (!segment.length) continue;
    const asAt = segment.findIndex((child) => doc.sliceString(child.from, child.to) === "as");
    if (asAt >= 0) {
      const alias = segment.slice(asAt + 1).find((child) => child.name === "VariableName");
      if (alias) out.push(doc.sliceString(alias.from, alias.to));
      continue;
    }
    if (fromImport || segment.some((child) => child.name === "VariableName")) {
      const first = segment.find((child) => child.name === "VariableName");
      if (first) out.push(doc.sliceString(first.from, first.to));
    }
  }
  return out;
}

const namesByTree = new WeakMap<Tree, ReadonlySet<string>>();

/**
 * Names the file binds anywhere, including imports, collected once per syntax tree: the Python
 * syntax inspections that share one parse tree do not each walk it.
 */
export function fileBoundNames(tree: Tree, doc: Text): ReadonlySet<string> {
  let names = namesByTree.get(tree);
  if (!names) {
    const set = new Set<string>();
    for (const binding of collectBindings(tree, doc)) set.add(binding.name);
    for (const statement of nodesNamed(tree, "ImportStatement")) {
      for (const name of importNames(statement, doc)) set.add(name);
    }
    for (const node of nodesNamed(tree, "VariableName")) {
      const parent = node.parent?.name;
      if (parent === "CapturePattern" || parent === "TypeParam" || parent === "TypeDefinition")
        set.add(doc.sliceString(node.from, node.to));
    }
    names = set;
    namesByTree.set(tree, names);
  }
  return names;
}
