/**
 * JavaScript and TypeScript (tsserver), coloured as WebStorm does: a decorator's
 * whole name (`@Component`, `@Outer.Inner`) is a decorator, not the class or
 * function the server reports; a variable or function without tsserver's `local`
 * modifier is a module-level global; methods are instance or static methods.
 */
import { Tree, TreeBuffer, type NodeSet, type SyntaxNode } from "@lezer/common";
import type { Text } from "@codemirror/state";
import { registerLanguageSemantics, type LanguageSemantics, type SemanticRange } from "../languages";
import { arrowFunctionBracesFixes, arrowFunctionBracesIntentions } from "./arrowFunctionBraces";
import { conditionalIntentions } from "./conditional";
import { controlFlowBracesIntentions } from "./controlFlowBraces";
import { deMorganIntentions } from "./deMorgan";
import { duplicateAlternationBranchFixes, duplicateAlternationBranchIntentions } from "./duplicateAlternationBranch";
import { emptyAlternationBranchFixes, emptyAlternationBranchIntentions } from "./emptyAlternationBranch";
import { duplicateClassCharacterFixes, duplicateClassCharacterIntentions } from "./duplicateClassCharacter";
import { elseIfBracesIntentions } from "./elseIfBraces";
import { flipComparisonIntentions } from "./flipComparison";
import { flipIfIntentions } from "./flipIf";
import { joinDeclarationsIntentions } from "./joinDeclarations";
import { nullishCoalescingIntentions } from "./nullishCoalescing";
import { quotePropertyNamesIntentions } from "./quotePropertyNames";
import { octalEscapeFixes, octalEscapeIntentions } from "./octalEscape";
import { operatorAssignmentFixes, operatorAssignmentIntentions } from "./operatorAssignment";
import { splitDeclarationIntentions } from "./splitDeclaration";
import { splitIfIntentions } from "./splitIf";
import { numberLiteralIntentions } from "../numberLiterals";
import { redundantEscapeFixes, redundantEscapeIntentions } from "./redundantEscape";
import { repeatedSpaceFixes, repeatedSpaceIntentions } from "./repeatedSpace";
import { shorthandPropertyFixes, shorthandPropertyIntentions } from "./shorthandProperty";
import { simplifiableRegExpFixes, simplifiableRegExpIntentions } from "./simplifiableRegExp";
import { singleCharAlternationFixes, singleCharAlternationIntentions } from "./singleCharAlternation";
import { stringConcatenationFixes, stringConcatenationIntentions } from "./stringConcatenation";
import { stringQuotesIntentions } from "./stringQuotes";
import { switchIfIntentions } from "./switchIf";
import {
  unnecessaryNonCapturingGroupFixes,
  unnecessaryNonCapturingGroupIntentions,
} from "./unnecessaryNonCapturingGroup";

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
  // A component's scripts are parsed apart from its markup: their nodes aren't among the markup tree's children.
  for (const script of scriptsOf(tree)) findDecorators(script.toTree(), script.from, starts, probe);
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
 * The names an ES module imports or exports, or null when the file is a script (no `import` or
 * `export` statement). tsserver attaches `local` only to bindings declared inside a function or
 * block, so a top-level `const` differs by file kind: a global in a script, a module variable in a
 * module, and WebStorm's Exported variable when the module imports or exports it.
 * Kept per tree: the parse is reused across token calls, and an edit re-parses only a new tree.
 */
const moduleBindings = new WeakMap<Tree, Set<string> | null>();

const PATTERN_PARTS = new Set(["ObjectPattern", "ArrayPattern", "PatternProperty", "ImportGroup"]);

/** The scripts of a file: the whole tree, or the `<script>` elements of a Svelte or Vue component. */
function scriptsOf(tree: Tree): SyntaxNode[] {
  const top = tree.topNode;
  return top.name === "Script" ? [top] : top.getChildren("Element").flatMap((e) => e.getChildren("Script"));
}

function moduleBindingsOf(tree: Tree, doc: Text): Set<string> | null {
  const cached = moduleBindings.get(tree);
  if (cached !== undefined) return cached;
  // A component is always a module.
  let names: Set<string> | null = tree.topNode.name === "Document" ? new Set() : null;
  const add = (node: SyntaxNode) => names!.add(doc.sliceString(node.from, node.to));
  // The names a declaration binds, destructuring included (not the parameters of its initialisers).
  const definitions = (node: SyntaxNode) => {
    for (let child = node.firstChild; child; child = child.nextSibling)
      if (child.name === "VariableDefinition") add(child);
      else if (PATTERN_PARTS.has(child.name)) definitions(child);
  };
  const statements = scriptsOf(tree).flatMap((script) => [
    ...script.getChildren("ImportDeclaration"),
    ...script.getChildren("ExportDeclaration"),
  ]);
  for (const node of statements) {
    if (node.name === "ImportDeclaration") {
      names ??= new Set();
      definitions(node);
    } else if (node.name === "ExportDeclaration") {
      names ??= new Set();
      const declaration = node.getChild("VariableDeclaration");
      if (declaration) definitions(declaration);
      // `export { a, b as c }` exports local bindings; `export { a } from "./m"` another module's.
      const group = node.getChild("ExportGroup");
      if (group && !node.getChild("from"))
        for (let child = group.firstChild; child; child = child.nextSibling)
          if (child.name === "VariableName" && child.prevSibling?.name !== "as") add(child);
      const value = node.getChild("default")?.nextSibling;
      if (value?.name === "VariableName") add(value);
    }
  }
  moduleBindings.set(tree, names);
  return names;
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

/** Whether the identifier at `from` is part of a tag's name: the markup grammars wrap the whole
 * member name (`Table.Root`) in one `TagName` node; the same identifier in an expression is not. */
function inTagName(tree: Tree, from: number): boolean {
  for (let node: SyntaxNode | null = tree.resolveInner(from, 1); node; node = node.parent)
    if (node.name === "TagName") return true;
  return false;
}

const METHOD = "cm-sem-function cm-sem-js-instance-method";
const METHOD_DECLARATION = "cm-sem-function cm-sem-declaration cm-sem-js-instance-method";
const STATIC_METHOD_DECLARATION = "cm-sem-function cm-sem-static cm-sem-declaration cm-sem-js-static-method";
const FUNCTIONS = new Set(["FunctionExpression", "ArrowFunction"]);

/**
 * Method names in a component's scripts, coloured from the parse tree where the server sends no token: while it
 * starts, when the Vue language server isn't installed, and for a call on `this` it can't type. The grammar tags
 * an object literal's method as a property. The classes are those of the server's token.
 */
function componentMethodRanges(tree: Tree): SemanticRange[] {
  const out: SemanticRange[] = [];
  const add = (name: SyntaxNode | null, className: string) => {
    if (name) out.push({ from: name.from, to: name.to, className, source: "fallback" });
  };
  for (const script of scriptsOf(tree))
    script.cursor().iterate((cursor) => {
      if (cursor.name === "Property" || cursor.name === "MethodDeclaration") {
        const member = cursor.node;
        const name = member.getChild("PropertyDefinition") ?? member.getChild("PrivatePropertyDefinition");
        // Accessors are properties to the server.
        if (member.getChild("get") || member.getChild("set")) return;
        if (member.getChild("ParamList") || FUNCTIONS.has(member.lastChild?.name ?? ""))
          add(name, member.getChild("static") ? STATIC_METHOD_DECLARATION : METHOD_DECLARATION);
      } else if (cursor.name === "CallExpression") {
        let callee = cursor.node.firstChild;
        if (callee?.name === "InstantiationExpression") callee = callee.firstChild;
        const name = callee?.name === "MemberExpression" ? callee.lastChild : null;
        if (name?.name === "PropertyName" || name?.name === "PrivatePropertyName") add(name, METHOD);
      }
    });
  return out;
}

const javascriptColours: LanguageSemantics = {
  syntaxRanges: (tree) => decoratorRanges(tree),
  tokenClasses(token) {
    const { type, modifiers, classes, marksLocals, tree, doc } = token;
    // A component tag's name keeps the custom tag colour (#11392): svelte-language-server omits
    // the head identifier's token but still sends one for the member after `.`, and that mark
    // would be drawn above the tag colour. `{Table.Root}` in an expression keeps its tokens.
    if (tree && inTagName(tree, token.from)) {
      classes.length = 0;
      token.local = false;
      return;
    }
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
    if (type === "variable" && !classes.includes("cm-sem-constant")) {
      // Only script variables receive Global variable (#7047). A module's variables keep their
      // ordinary style, except those it imports or exports: Exported variable (#9237).
      const bindings = tree ? moduleBindingsOf(tree, doc) : null;
      if (!bindings) classes.push("cm-sem-global");
      else {
        const name = tree!.resolveInner(token.from, 1);
        if (bindings.has(doc.sliceString(name.from, name.to))) classes.push("cm-sem-js-exported-variable");
      }
    } else if (type === "function") {
      classes.push("cm-sem-global-function");
    }
  },
};

const javascriptSemantics: LanguageSemantics = {
  ...javascriptColours,
  intentions: (view) => [
    ...flipIfIntentions(view),
    ...deMorganIntentions(view),
    ...flipComparisonIntentions(view),
    ...conditionalIntentions(view),
    ...controlFlowBracesIntentions(view),
    ...elseIfBracesIntentions(view),
    ...splitIfIntentions(view),
    ...numberLiteralIntentions(view, "javascript"),
    ...switchIfIntentions(view),
    ...nullishCoalescingIntentions(view),
    ...joinDeclarationsIntentions(view),
    ...splitDeclarationIntentions(view),
    ...shorthandPropertyIntentions(view),
    ...stringQuotesIntentions(view),
    ...stringConcatenationIntentions(view),
    ...quotePropertyNamesIntentions(view),
    ...operatorAssignmentIntentions(view),
    ...arrowFunctionBracesIntentions(view),
    ...duplicateAlternationBranchIntentions(view),
    ...emptyAlternationBranchIntentions(view),
    ...repeatedSpaceIntentions(view),
    ...duplicateClassCharacterIntentions(view),
    ...octalEscapeIntentions(view),
    ...singleCharAlternationIntentions(view),
    ...unnecessaryNonCapturingGroupIntentions(view),
    ...redundantEscapeIntentions(view),
    ...simplifiableRegExpIntentions(view),
  ],
  quickFixes: (view, from, to) => [
    ...shorthandPropertyFixes(view, from, to),
    ...operatorAssignmentFixes(view, from, to),
    ...arrowFunctionBracesFixes(view, from, to),
    ...stringConcatenationFixes(view, from, to),
    ...duplicateAlternationBranchFixes(view, from, to),
    ...emptyAlternationBranchFixes(view, from, to),
    ...repeatedSpaceFixes(view, from, to),
    ...duplicateClassCharacterFixes(view, from, to),
    ...octalEscapeFixes(view, from, to),
    ...singleCharAlternationFixes(view, from, to),
    ...unnecessaryNonCapturingGroupFixes(view, from, to),
    ...redundantEscapeFixes(view, from, to),
    ...simplifiableRegExpFixes(view, from, to),
  ],
};

registerLanguageSemantics(
  ["javascript", "javascriptreact", "typescript", "typescriptreact", "svelte"],
  javascriptSemantics,
);
// A Vue component's `<script>` takes the colours only.
registerLanguageSemantics("vue", { ...javascriptColours, fallbackRanges: componentMethodRanges });
