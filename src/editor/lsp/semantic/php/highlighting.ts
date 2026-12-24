/** PHP scheme roles that the base Lezer highlighter does not distinguish. */
import type { Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

/** Suffix of the `php.<suffix>` scheme attribute, mapped to classes in `lsp/semantic/php/index.ts`. */
type PhpStyle =
  | "constant"
  | "classConstant"
  | "classReference"
  | "enumCase"
  | "field"
  | "staticField"
  | "functionCall"
  | "parameter"
  | "promotedProperty"
  | "this"
  | "variable"
  | "namedArgument"
  | "metadata"
  | "attributeBracket"
  | "cast"
  | "predefinedType"
  | "keyword";

/** PHP's type keywords; `array` is a token of its own, the rest parse as `Name`. */
const PREDEFINED_TYPES: Record<string, true> = {
  array: true,
  bool: true,
  callable: true,
  false: true,
  float: true,
  int: true,
  iterable: true,
  mixed: true,
  never: true,
  null: true,
  object: true,
  string: true,
  true: true,
  void: true,
};

/** Class references that are keywords rather than names: `self::`, `new static`, `: parent`. */
const SELF_KEYWORDS: Record<string, true> = { self: true, parent: true, static: true };

/** PHP language constructs the grammar parses as `Name` calls; the rest are keyword tokens. */
const CONSTRUCTS: Record<string, true> = { die: true, empty: true, eval: true, exit: true, isset: true };

type ImportKind = "function" | "const" | undefined;

function declaredImportKind(node: SyntaxNode): ImportKind {
  if (node.getChild("function")) return "function";
  if (node.getChild("const")) return "const";
  return undefined;
}

/** `use function A\b` / `use const A\C`, also inherited by the clauses of a group. */
function importKind(node: SyntaxNode): ImportKind {
  const own = declaredImportKind(node);
  if (own) return own;
  const group = node.parent;
  return group?.name === "UseGroup" && group.parent ? declaredImportKind(group.parent) : undefined;
}

function isLastChild(node: SyntaxNode): boolean {
  const last = node.parent?.lastChild;
  return !!last && last.from === node.from && last.to === node.to;
}

/** The name of an attribute, whole when qualified: `#[Route]` and both leaves of `#[A\Route]`. */
function isAttributeName(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (parent?.name === "Attribute") return node.name === "Name";
  return parent?.name === "QualifiedName" && parent.parent?.name === "Attribute";
}

/** `int`, `array`, `self`, or a cast's `(int)` target. */
function typeStyle(type: SyntaxNode, text: string): PhpStyle | undefined {
  if (type.parent?.name === "CastExpression") return "cast";
  const lower = text.toLowerCase();
  if (Object.hasOwn(SELF_KEYWORDS, lower)) return "keyword";
  return Object.hasOwn(PREDEFINED_TYPES, lower) ? "predefinedType" : undefined;
}

function variableStyle(node: SyntaxNode, doc: Text): PhpStyle | undefined {
  if (node.to - node.from === 5 && doc.sliceString(node.from, node.to) === "$this") return "this";
  const parent = node.parent;
  if (parent?.name === "Parameter" || parent?.name === "VariadicParameter") return "parameter";
  if (parent?.name === "PropertyParameter") return "promotedProperty";
  if (parent?.name === "ClassMemberName" && parent.parent?.name === "ScopedExpression") return "staticField";
  if (parent?.name === "VariableDeclarator" && parent.parent?.name === "PropertyDeclaration")
    return parent.parent.getChild("static") ? "staticField" : "field";
  // The grammar tags the receiver of `$a->b` like a property; it is a variable, as in `$a = 1`.
  if (parent?.name === "MemberExpression" && parent.firstChild?.from === node.from) return "variable";
  return undefined;
}

/** A call's callee is the last name of its qualified name (`use function` imports alike). */
function qualifiedNameStyle(node: SyntaxNode, qualified: SyntaxNode, text: string): PhpStyle | undefined {
  const owner = qualified.parent;
  if (!owner) return undefined;
  if (owner.name === "CallExpression") return isLastChild(node) ? "functionCall" : undefined;
  // `new \App\Foo` and `\App\Foo::bar()`: the class is the last name.
  if (
    owner.name === "NewExpression" ||
    (owner.name === "ScopedExpression" && owner.firstChild?.from === qualified.from)
  )
    return isLastChild(node) ? classReferenceStyle(text) : undefined;
  if (owner.name === "NamespaceUseDeclaration" || owner.name === "UseClause") {
    if (!isLastChild(node)) return undefined;
    const kind = importKind(owner);
    return kind === "function" ? "functionCall" : kind === "const" ? "constant" : undefined;
  }
  // `false`, `true` and `(unset)` come out as a qualified name with an empty recovery node.
  if (owner.name === "NamedType") return typeStyle(owner, text);
  return undefined;
}

/** `Foo` after `new` or before `::`; `self`, `parent` and `static` are keywords. */
function classReferenceStyle(text: string): PhpStyle {
  return Object.hasOwn(SELF_KEYWORDS, text.toLowerCase()) ? "keyword" : "classReference";
}

function nameStyle(node: SyntaxNode, doc: Text): PhpStyle | undefined {
  const parent = node.parent;
  const text = doc.sliceString(node.from, node.to);

  if (parent?.name === "NamedArgument") return node.from === parent.from ? "namedArgument" : undefined;
  if (isAttributeName(node)) return "metadata";
  if (parent?.name === "EnumCase") return "enumCase";
  if (
    parent?.name === "VariableDeclarator" &&
    node.from === parent.from &&
    parent.parent?.name === "ConstDeclaration"
  ) {
    const body = parent.parent.parent?.name;
    return body === "DeclarationList" || body === "EnumBody" ? "classConstant" : "constant";
  }
  if (parent?.name === "NamedType") return typeStyle(parent, text);
  if (parent?.name === "ScopedExpression" && parent.firstChild?.from === node.from) return classReferenceStyle(text);
  if (parent?.name === "ClassMemberName") {
    const scoped = parent.parent;
    if (scoped?.name === "ScopedExpression") {
      const owner = scoped.parent?.name;
      // A method call, or a trait adaptation's method (`A::foo insteadof B`).
      if (owner === "CallExpression" || owner === "UseInsteadOfClause" || owner === "UseAsClause")
        return "functionCall";
    }
    // `Foo::class`; a plain `Foo::BAR` cannot be told from an enum case without the server.
    return text.toLowerCase() === "class" ? "keyword" : "constant";
  }
  if (parent?.name === "MemberExpression") {
    return parent.parent?.name === "CallExpression" ? "functionCall" : "field";
  }
  if (parent?.name === "CallExpression")
    return Object.hasOwn(CONSTRUCTS, text.toLowerCase()) ? "keyword" : "functionCall";
  if (parent?.name === "QualifiedName") return qualifiedNameStyle(node, parent, text);
  if (parent?.name === "NamespaceUseDeclaration" || parent?.name === "UseClause") {
    // `use A\{…}` starts with a bare `NamespaceName`; only a `Name` is imported (or an alias).
    if (node.name !== "Name") return undefined;
    const kind = importKind(parent);
    return kind === "function" ? "functionCall" : kind === "const" ? "constant" : undefined;
  }
  // `B::foo as bar`: both the method and its alias are method names.
  if (parent?.name === "UseAsClause") return "functionCall";
  // `foo insteadof B`: a bare method name on the left, the other trait's name on the right.
  if (parent?.name === "UseInsteadOfClause") return parent.firstChild?.from === node.from ? "functionCall" : undefined;
  if (parent?.name === "NewExpression") return classReferenceStyle(text);
  return /^(die|exit)$/i.test(text) ? "keyword" : undefined;
}

/**
 * Style suffix of one parse-tree node, or `undefined` where the base Lezer highlighting is already
 * right. Zero-width recovery nodes (unfinished code) and comments are never styled.
 */
export function phpHighlight(node: SyntaxNode, doc: Text): PhpStyle | undefined {
  if (node.from === node.to) return undefined;
  switch (node.name) {
    case "VariableName":
      return variableStyle(node, doc);
    case "Name":
    case "NamespaceName":
      return nameStyle(node, doc);
    case ":":
      return node.parent?.name === "NamedArgument" ? "namedArgument" : undefined;
    case "#[":
    case "]":
      return node.parent?.name === "Attributes" ? "attributeBracket" : undefined;
    case "instanceof":
    case "readonly":
      return "keyword";
    case "LogicOp":
      return doc.sliceString(node.from, node.to).toLowerCase() === "instanceof" ? "keyword" : undefined;
    case "array":
    case "null":
      return node.parent?.name === "NamedType"
        ? typeStyle(node.parent, doc.sliceString(node.from, node.to))
        : undefined;
    default:
      return undefined;
  }
}
