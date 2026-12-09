/**
 * JavaScript and TypeScript (tsserver), coloured as WebStorm does: a decorator's
 * whole name (`@Component`, `@Outer.Inner`) is a decorator, not the class or
 * function the server reports; a variable or function without tsserver's `local`
 * modifier is a module-level global; methods are instance or static methods.
 */
import { Tree, TreeBuffer, type NodeSet, type SyntaxNode } from "@lezer/common";
import { registerLanguageSemantics, type LanguageSemantics, type SemanticRange } from "../languages";

const decoratorTypes = new WeakMap<NodeSet, number>();

function decoratorType(set: NodeSet): number {
  let id = decoratorTypes.get(set);
  if (id === undefined) decoratorTypes.set(set, (id = set.types.find((t) => t.name === "Decorator")?.id ?? -1));
  return id;
}

/**
 * Subtrees without a decorator. An incremental parse keeps most of the old tree's nodes as they are,
 * so after an edit only the nodes on the changed path are scanned again, not the whole file.
 */
const decoratorFree = new WeakSet<Tree | TreeBuffer>();

/** Appends the start of every `Decorator` node in `node` (which starts at `offset`) to `out`. */
function findDecorators(node: Tree | TreeBuffer, offset: number, out: number[], probe?: { visited: number }): void {
  if (decoratorFree.has(node)) return;
  if (probe) probe.visited++;
  const before = out.length;
  if (node instanceof Tree) {
    if (node.type.name === "Decorator") out.push(offset);
    for (let i = 0; i < node.children.length; i++)
      findDecorators(node.children[i]!, offset + node.positions[i]!, out, probe);
  } else {
    // [type, from, to, end of children] per node; `from` is relative to the buffer.
    const type = decoratorType(node.set);
    if (type >= 0)
      for (let i = 0; i < node.buffer.length; i += 4)
        if (node.buffer[i] === type) out.push(offset + node.buffer[i + 1]!);
  }
  if (out.length === before) decoratorFree.add(node);
}

/**
 * The names of decorators, left of their arguments: `@A`, `@a.B`, `@A()`, `@a.B<T>()`.
 * `probe` counts the tree nodes looked at (tests).
 */
export function decoratorRanges(tree: Tree, probe?: { visited: number }): SemanticRange[] {
  const starts: number[] = [];
  findDecorators(tree, 0, starts, probe);
  const out: SemanticRange[] = [];
  for (const from of starts) {
    // The innermost node starting there is the `@` token.
    let decorator: SyntaxNode | null = tree.resolve(from, 1);
    while (decorator && decorator.name !== "Decorator") decorator = decorator.parent;
    if (!decorator) continue;
    // The node after `@`.
    let head = decorator.firstChild?.nextSibling ?? null;
    while (head) {
      if (head.name === "CallExpression") head = head.firstChild;
      else if (head.name === "MemberExpression") {
        const name = head.lastChild;
        if (name?.name === "PropertyName")
          out.push({ from: name.from, to: name.to, className: "cm-sem-annotation", source: "syntax" });
        head = head.firstChild;
      } else {
        if (head.name === "VariableName")
          out.push({ from: head.from, to: head.to, className: "cm-sem-annotation", source: "syntax" });
        head = null;
      }
    }
  }
  return out;
}

const TYPE_KIND_CLASS: Record<string, string> = {
  interface: "cm-sem-js-interface",
  type: "cm-sem-js-type-alias",
  typeParameter: "cm-sem-js-type-parameter",
};

/**
 * Whether the file is an ES module (it has an `import` or `export` statement). tsserver attaches
 * `local` only to bindings declared inside a function or block, so a top-level `const` or
 * `function` differs by file kind: a global in a script, an exported variable in a module.
 * Kept per tree: the parse is reused across token calls, and an edit re-parses only a new tree.
 */
const moduleFiles = new WeakMap<Tree, boolean>();

function isModule(tree: Tree): boolean {
  const cached = moduleFiles.get(tree);
  if (cached !== undefined) return cached;
  let found = false;
  for (let node = tree.topNode.firstChild; node && !found; node = node.nextSibling)
    found = node.name === "ImportDeclaration" || node.name === "ExportDeclaration";
  moduleFiles.set(tree, found);
  return found;
}

/**
 * Whether the parameter named at `from` is a TypeScript parameter property
 * (`constructor(private readonly service: S)`): with an access modifier or `readonly` it also
 * declares an instance field.
 */
export function isParameterProperty(tree: Tree, from: number): boolean {
  let node: SyntaxNode | null = tree.resolveInner(from, 1);
  while (node && node.name !== "VariableDefinition" && node.name !== "ParamList") node = node.parent;
  if (node?.name !== "VariableDefinition" || node.parent?.name !== "ParamList") return false;
  for (let s = node.prevSibling; s && s.name !== "," && s.name !== "("; s = s.prevSibling)
    if (s.name === "Privacy" || s.name === "readonly") return true;
  return false;
}

const javascriptSemantics: LanguageSemantics = {
  syntaxRanges: (tree) => decoratorRanges(tree),
  tokenClasses(token) {
    const { type, modifiers, classes, marksLocals, tree } = token;
    // A parameter property's declaration is styled as the instance field it declares, as its
    // `this.name` uses are, not as a (rainbow-coloured) parameter (#9220).
    if (type === "parameter" && tree && isParameterProperty(tree, token.from)) {
      const at = classes.indexOf("cm-sem-parameter");
      if (at >= 0) classes.splice(at, 1);
      classes.push("cm-sem-property");
      token.local = false;
      return;
    }
    // WebStorm's Instance / Static member function: a method's declaration and its calls (a
    // library's own keep the Predefined style).
    if ((type === "method" || type === "member") && !modifiers.includes("defaultLibrary"))
      classes.push(modifiers.includes("static") ? "cm-sem-js-static-method" : "cm-sem-js-instance-method");
    // TypeScript's interfaces, type aliases (tsserver's `type`) and type parameters.
    if (!modifiers.includes("defaultLibrary") && Object.hasOwn(TYPE_KIND_CLASS, type))
      classes.push(TYPE_KIND_CLASS[type]!);
    if (!marksLocals || modifiers.includes("local") || modifiers.includes("defaultLibrary")) return;
    // A module's top-level bindings are exported variables (`JS.EXPORTED.VARIABLE`), which
    // WebStorm colours as variables; only a script's top-level bindings are globals (#7047).
    if (tree && isModule(tree)) return;
    if (type === "variable" && !classes.includes("cm-sem-constant")) classes.push("cm-sem-global");
    else if (type === "function") classes.push("cm-sem-global-function");
  },
};

registerLanguageSemantics(["javascript", "javascriptreact", "typescript", "typescriptreact"], javascriptSemantics);
