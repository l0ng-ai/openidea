import type { SyntaxNode, Tree } from "@lezer/common";
import type { Text } from "@codemirror/state";
import type { SemanticRange } from "../languages";

export type PythonSymbolKind =
  | "function"
  | "type"
  | "parameter"
  | "localVariable"
  | "globalVariable"
  | "instanceAttribute"
  | "classAttribute"
  | "constant"
  | "property"
  | "typeParameter"
  | "unusedParameter"
  | "builtin";

const PYTHON_CLASSES: Record<PythonSymbolKind, string> = {
  function: "cm-sem-function",
  type: "cm-sem-type",
  parameter: "cm-sem-parameter",
  localVariable: "cm-sem-variable cm-sem-python-local-variable",
  globalVariable: "cm-sem-global cm-sem-python-global-variable",
  instanceAttribute: "cm-sem-property cm-sem-python-instance-attribute",
  classAttribute: "cm-sem-property cm-sem-python-class-attribute",
  constant: "cm-sem-constant cm-sem-python-constant",
  property: "cm-sem-property cm-sem-python-property",
  typeParameter: "cm-sem-typeParameter cm-sem-python-type-parameter",
  unusedParameter: "cm-sem-parameter cm-sem-unused",
  builtin: "cm-sem-builtin cm-sem-python-builtin",
};

export const pythonSymbolClasses = (kind: PythonSymbolKind) => PYTHON_CLASSES[kind];

const BUILTIN_TYPES = new Set([
  "int",
  "str",
  "bool",
  "bytes",
  "float",
  "complex",
  "list",
  "dict",
  "tuple",
  "set",
  "frozenset",
  "object",
  "type",
  "None",
]);

function hasAncestor(node: SyntaxNode, name: string): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) if (parent.name === name) return true;
  return false;
}

/** Whether `node` is in the parameter list of `fn`, its default values included. */
function inSignature(node: SyntaxNode, fn: SyntaxNode): boolean {
  for (let parent = node.parent; parent && parent.from >= fn.from; parent = parent.parent)
    if (parent.name === "ParamList" && parent.parent?.from === fn.from && parent.parent.name === fn.name) return true;
  return false;
}

function enclosingFunction(node: SyntaxNode | null): SyntaxNode | null {
  for (; node; node = node.parent) if (node.name === "FunctionDefinition") return node;
  return null;
}

const FUNCTION_SCOPES = new Set(["FunctionDefinition", "LambdaExpression"]);
const COMPREHENSION_SCOPES = new Set([
  "ArrayComprehensionExpression",
  "DictionaryComprehensionExpression",
  "SetComprehensionExpression",
]);
const SCOPE_NODES = new Set([
  "FunctionDefinition",
  "LambdaExpression",
  "ClassDefinition",
  "TypeDefinition",
  "Script",
  ...COMPREHENSION_SCOPES,
]);
const PATTERN_CONTAINERS = new Set([
  "TupleExpression",
  "ArrayExpression",
  "ParenthesizedExpression",
  "SequencePattern",
  "PatternArgList",
  "StarPattern",
]);
const TYPE_VAR_CALLS = new Set(["TypeVar", "ParamSpec", "TypeVarTuple"]);
const KIND_PRIORITY: Record<PythonSymbolKind, number> = {
  globalVariable: 70,
  typeParameter: 90,
  parameter: 80,
  unusedParameter: 80,
  property: 80,
  constant: 70,
  classAttribute: 60,
  localVariable: 50,
  function: 40,
  type: 40,
  instanceAttribute: 40,
  builtin: 30,
};

function scope(node: SyntaxNode | null): SyntaxNode | null {
  for (; node; node = node.parent) if (SCOPE_NODES.has(node.name)) return node;
  return null;
}

/** Symbol facts the per-node classifications read, built globally or lazily for a window. */
interface SymbolInfo {
  resolve(start: SyntaxNode | null, name: string): PythonSymbolKind | undefined;
  classMember(owner: SyntaxNode | null, name: string): PythonSymbolKind | undefined;
  classByName(name: string): SyntaxNode | undefined;
  hasSelfAttr(owner: SyntaxNode, name: string): boolean;
  hasPropertyName(name: string): boolean;
  isParameterUsed(owner: SyntaxNode, name: string): boolean;
}

function resolveFrom(
  start: SyntaxNode | null,
  name: string,
  bindingOf: (owner: SyntaxNode, name: string) => PythonSymbolKind | undefined,
): PythonSymbolKind | undefined {
  let crossedFunction = false;
  for (let current = start; current; current = scope(current.parent)) {
    if (FUNCTION_SCOPES.has(current.name)) crossedFunction = true;
    const kind = bindingOf(current, name);
    if (!kind) continue;
    if (crossedFunction && current.name === "ClassDefinition" && kind !== "typeParameter") continue;
    return kind;
  }
  return undefined;
}

function assignmentKindFor(
  owner: SyntaxNode | null,
  name: string,
  annotation: SyntaxNode | null,
  doc: Text,
): PythonSymbolKind {
  if (annotation && hasFinalAnnotation(annotation, doc)) return "constant";
  if (isConstantName(name)) return "constant";
  if (owner?.name === "Script") return "globalVariable";
  if (owner?.name === "ClassDefinition") return "classAttribute";
  return "localVariable";
}

function memberKindFor(node: SyntaxNode, name: string, doc: Text, info: SymbolInfo): PythonSymbolKind | undefined {
  const member = node.parent;
  if (member?.name !== "MemberExpression") return undefined;
  const object = member.firstChild;
  if (!object) return undefined;
  const objectName = object.name === "VariableName" ? doc.sliceString(object.from, object.to) : undefined;
  const currentClass = enclosingClass(node);
  const selfMember = objectName === "self" && currentClass !== null;
  const clsMember = objectName === "cls" && currentClass !== null;
  const namedClass = objectName && !selfMember && !clsMember ? info.classByName(objectName) : undefined;
  const owner = objectName === "self" || objectName === "cls" ? currentClass : namedClass;
  const bound = info.classMember(owner ?? null, name);
  const call = member.parent?.name === "CallExpression" && member.parent.firstChild?.from === member.from;
  if (call) return bound === "property" || bound === "constant" ? bound : undefined;
  if (selfMember) {
    if (bound === "property") return "property";
    if (owner && info.hasSelfAttr(owner, name)) return "instanceAttribute";
    if (bound) return bound;
    if (info.hasPropertyName(name)) return "property";
    if (isConstantName(name)) return "constant";
    return "instanceAttribute";
  }
  if (clsMember) {
    if (bound) return bound;
    if (isConstantName(name)) return "constant";
    return "classAttribute";
  }
  if (namedClass) {
    if (bound) return bound;
    if (isConstantName(name)) return "constant";
    return "classAttribute";
  }
  if (info.hasPropertyName(name)) return "property";
  if (isConstantName(name)) return "constant";
  return "instanceAttribute";
}

function kindForNode(node: SyntaxNode, doc: Text, info: SymbolInfo): PythonSymbolKind | undefined {
  const name = doc.sliceString(node.from, node.to);
  if (node.name === "PropertyName") return memberKindFor(node, name, doc, info);
  if (node.parent?.name === "ParamList") {
    const owner = scope(node);
    if (
      owner &&
      name !== "self" &&
      name !== "cls" &&
      !name.startsWith("_") &&
      checksUnusedParameters(owner, doc) &&
      !info.isParameterUsed(owner, name)
    )
      return "unusedParameter";
  }
  const start = node.parent?.name === "FunctionDefinition" ? scope(node.parent.parent) : scope(node);
  const resolved = info.resolve(start, name);
  if (resolved) return resolved;
  if (isConstantName(name) && !PYTHON_BUILTIN_NAMES.has(name)) return "constant";
  return undefined;
}

const STUB_STATEMENTS = new Set(["PassStatement", "RaiseStatement"]);

/**
 * Whether the parameters `fn` doesn't read count as unused. Not for stubs (a body of only a
 * docstring, `...`, `pass` or `raise`), `@abstractmethod` / `@overload` / `@override`, dunder
 * methods or methods of a class with bases: those signatures are dictated elsewhere.
 */
function checksUnusedParameters(fn: SyntaxNode, doc: Text): boolean {
  if (fn.name !== "FunctionDefinition") return true;
  const name = directName(fn);
  if (name && /^__\w+__$/.test(doc.sliceString(name.from, name.to))) return false;
  if (fn.parent?.name === "DecoratedStatement")
    for (let d = fn.parent.firstChild; d; d = d.nextSibling)
      if (d.name === "Decorator" && /\b(?:abstractmethod|overload|override)\b/.test(doc.sliceString(d.from, d.to)))
        return false;
  const owner = scope(fn.parent);
  if (owner?.name === "ClassDefinition" && owner.getChild("ArgList")) return false;
  const body = fn.getChild("Body");
  for (let st = body?.firstChild; st; st = st.nextSibling) {
    if (st.name === ":" || st.name === "Comment" || STUB_STATEMENTS.has(st.name)) continue;
    const only = st.name === "ExpressionStatement" ? st.firstChild : null;
    if (only && !only.nextSibling && (only.name === "String" || only.name === "Ellipsis")) continue;
    return true;
  }
  return false;
}

function enclosingClass(node: SyntaxNode | null): SyntaxNode | null {
  for (; node; node = node.parent) if (node.name === "ClassDefinition") return node;
  return null;
}

function directName(node: SyntaxNode | null): SyntaxNode | null {
  for (let child = node?.firstChild; child; child = child.nextSibling) if (child.name === "VariableName") return child;
  return null;
}

function isConstantName(name: string): boolean {
  return /^_*[A-Z][A-Z0-9_]*$/.test(name);
}

function hasFinalAnnotation(node: SyntaxNode, doc: Text): boolean {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (
      (child.name === "VariableName" || child.name === "PropertyName") &&
      doc.sliceString(child.from, child.to) === "Final"
    )
      return true;
    if (hasFinalAnnotation(child, doc)) return true;
  }
  return false;
}

function callName(node: SyntaxNode | null, doc: Text): string | undefined {
  if (node?.name !== "CallExpression") return undefined;
  const callee = node.firstChild;
  if (callee?.name === "VariableName") return doc.sliceString(callee.from, callee.to);
  if (callee?.name === "MemberExpression") {
    const property = callee.getChild("PropertyName");
    if (property) return doc.sliceString(property.from, property.to);
  }
  return undefined;
}

function assignmentRight(node: SyntaxNode): SyntaxNode | null {
  const assign = node.getChild("AssignOp");
  return assign?.nextSibling ?? null;
}

function assignmentAnnotation(node: SyntaxNode): SyntaxNode | null {
  return node.getChild("TypeDef");
}

function collectPattern(node: SyntaxNode, out: SyntaxNode[]) {
  if (node.name === "VariableName" || node.name === "MemberExpression") {
    out.push(node);
    return;
  }
  if (!PATTERN_CONTAINERS.has(node.name)) return;
  for (let child = node.firstChild; child; child = child.nextSibling) collectPattern(child, out);
}

function assignmentTargets(node: SyntaxNode, stop: string): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === stop) break;
    if (child.name === "TypeDef") continue;
    collectPattern(child, out);
  }
  return out;
}

/** The property name of a `self.x = …` target, as recorded for instance attributes. */
function selfPropertyName(target: SyntaxNode, doc: Text): string | undefined {
  if (target.name !== "MemberExpression") return undefined;
  const object = target.firstChild;
  const property = target.getChild("PropertyName");
  if (object?.name !== "VariableName" || !property) return undefined;
  return doc.sliceString(object.from, object.to) === "self" ? doc.sliceString(property.from, property.to) : undefined;
}

function forTargets(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  let collecting = false;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "for") {
      collecting = true;
      continue;
    }
    if (!collecting) continue;
    if (child.name === "in") break;
    collectPattern(child, out);
  }
  return out;
}

function aliasTargets(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "as") {
      const target = child.nextSibling;
      if (target) collectPattern(target, out);
    }
  }
  return out;
}

function isPropertyFunction(node: SyntaxNode, name: string, doc: Text): boolean {
  const decorated = node.parent;
  if (decorated?.name !== "DecoratedStatement") return false;
  for (let child = decorated.firstChild; child; child = child.nextSibling) {
    if (child.name !== "Decorator") continue;
    const decorator = doc.sliceString(child.from + 1, child.to).trim();
    if (decorator === "property" || decorator === "cached_property" || decorator.endsWith(".cached_property"))
      return true;
    const dot = decorator.lastIndexOf(".");
    if (
      dot > 0 &&
      decorator.slice(0, dot) === name &&
      ["setter", "getter", "deleter"].includes(decorator.slice(dot + 1))
    )
      return true;
  }
  return false;
}

/** Classifies every Python identifier from scope bindings; the server only distinguishes some of them. */
export function pythonSymbolKinds(tree: Tree, doc: Text): Map<string, PythonSymbolKind> {
  const bindings = new Map<string, Map<string, PythonSymbolKind>>();
  const classByName = new Map<string, SyntaxNode>();
  const classData = new Map<string, Set<string>>();
  const propertyNames = new Set<string>();
  const key = (node: SyntaxNode) => `${node.name}:${node.from}`;
  const text = (node: SyntaxNode) => doc.sliceString(node.from, node.to);
  const dataFor = (node: SyntaxNode) => {
    const scopeKey = key(node);
    let data = classData.get(scopeKey);
    if (!data) classData.set(scopeKey, (data = new Set()));
    return data;
  };
  const bind = (owner: SyntaxNode | null, name: string, kind: PythonSymbolKind) => {
    if (!owner) return;
    let names = bindings.get(key(owner));
    if (!names) bindings.set(key(owner), (names = new Map()));
    const previous = names.get(name);
    if (previous && KIND_PRIORITY[previous] >= KIND_PRIORITY[kind]) return;
    names.set(name, kind);
  };

  tree.iterate({
    enter(cursor) {
      const node = cursor.node;
      if (node.name === "ClassDefinition") {
        const classNode = directName(node);
        if (classNode) {
          bind(scope(node.parent), text(classNode), "type");
          classByName.set(text(classNode), node);
          dataFor(node);
        }
      } else if (node.name === "TypeDefinition") {
        const typeNode = directName(node);
        if (typeNode) bind(scope(node.parent), text(typeNode), "type");
      } else if (node.name === "FunctionDefinition") {
        const functionNode = directName(node);
        if (!functionNode) return;
        const functionName = text(functionNode);
        const property = isPropertyFunction(node, functionName, doc);
        bind(scope(node.parent), functionName, property ? "property" : "function");
        if (property) {
          propertyNames.add(functionName);
        }
      } else if (node.name === "ParamList") {
        const owner = scope(node);
        for (let child = node.firstChild; child; child = child.nextSibling)
          if (child.name === "VariableName") bind(owner, text(child), "parameter");
      } else if (node.name === "TypeParam") {
        const param = directName(node);
        if (param) bind(scope(node), text(param), "typeParameter");
      } else if (node.name === "ScopeStatement" && node.firstChild?.name === "global") {
        const owner = scope(node);
        for (let child: SyntaxNode | null = node.firstChild; child; child = child.nextSibling)
          if (child.name === "VariableName") bind(owner, text(child), "globalVariable");
      }
      if (node.name === "CapturePattern") {
        const capture = directName(node);
        if (capture) {
          const owner = scope(node);
          const kind =
            owner?.name === "ClassDefinition"
              ? "classAttribute"
              : owner?.name === "Script"
                ? "globalVariable"
                : "localVariable";
          bind(owner, text(capture), kind);
        }
      }
    },
  });

  tree.iterate({
    enter(cursor) {
      const node = cursor.node;
      if (node.name === "AssignStatement" || node.name === "UpdateStatement") {
        const stop = node.name === "AssignStatement" ? "AssignOp" : "UpdateOp";
        const owner = scope(node);
        const targets = assignmentTargets(node, stop);
        const annotation = node.name === "AssignStatement" ? assignmentAnnotation(node) : null;
        const called = node.name === "AssignStatement" ? callName(assignmentRight(node), doc) : undefined;
        const typeParameter = called !== undefined && TYPE_VAR_CALLS.has(called);
        for (const target of targets) {
          if (target.name === "MemberExpression") {
            const property = selfPropertyName(target, doc);
            if (property !== undefined) {
              const ownerClass = enclosingClass(node);
              if (ownerClass) dataFor(ownerClass).add(property);
            }
            continue;
          }
          const name = text(target);
          bind(owner, name, typeParameter ? "typeParameter" : assignmentKindFor(owner, name, annotation, doc));
        }
      } else if (node.name === "NamedExpression") {
        const target = node.firstChild;
        if (target?.name === "VariableName")
          bind(scope(node), text(target), assignmentKindFor(scope(node), text(target), null, doc));
      } else if (node.name === "ForStatement") {
        const owner = scope(node);
        for (const target of forTargets(node))
          if (target.name === "VariableName")
            bind(owner, text(target), assignmentKindFor(owner, text(target), null, doc));
      } else if (COMPREHENSION_SCOPES.has(node.name)) {
        const owner = scope(node);
        for (const target of forTargets(node))
          if (target.name === "VariableName") bind(owner, text(target), "localVariable");
      } else if (node.name === "WithStatement" || node.name === "TryStatement") {
        const owner = scope(node);
        for (const target of aliasTargets(node))
          if (target.name === "VariableName")
            bind(owner, text(target), assignmentKindFor(owner, text(target), null, doc));
      }
    },
  });

  const usedParameters = new Set<string>();
  tree.iterate({
    enter(cursor) {
      const node = cursor.node;
      if (node.name !== "VariableName") return;
      const name = text(node);
      let crossedFunction = false;
      for (let current = scope(node); current; current = scope(current.parent)) {
        if (FUNCTION_SCOPES.has(current.name)) crossedFunction = true;
        const kind = bindings.get(key(current))?.get(name);
        if (!kind) continue;
        if (crossedFunction && current.name === "ClassDefinition" && kind !== "typeParameter") continue;
        if (kind === "parameter" && !inSignature(node, current)) usedParameters.add(`${key(current)}:${name}`);
        break;
      }
    },
  });

  const info: SymbolInfo = {
    resolve: (start, name) => resolveFrom(start, name, (owner, member) => bindings.get(key(owner))?.get(member)),
    classMember: (owner, name) => (owner ? bindings.get(key(owner))?.get(name) : undefined),
    classByName: (name) => classByName.get(name),
    hasSelfAttr: (owner, name) => classData.get(key(owner))?.has(name) ?? false,
    hasPropertyName: (name) => propertyNames.has(name),
    isParameterUsed: (owner, name) => usedParameters.has(`${key(owner)}:${name}`),
  };
  const out = new Map<string, PythonSymbolKind>();
  tree.iterate({
    enter(cursor) {
      const node = cursor.node;
      if (node.from === node.to) return;
      if (node.name !== "VariableName" && node.name !== "PropertyName") return;
      const kind = kindForNode(node, doc, info);
      if (kind) out.set(`${node.from}:${node.to}`, kind);
    },
  });
  return out;
}

/**
 * The part of `pythonSymbolKinds` a windowed pass needs, computed on demand: only the scopes it resolves
 * through, the class attributes it checks and, when a member access needs them, the file's class and
 * property names are scanned.
 */
class WindowSymbols implements SymbolInfo {
  private readonly bindings = new Map<string, Map<string, PythonSymbolKind>>();
  private readonly used = new Map<string, Set<string>>();
  private readonly selfAttrs = new Map<string, Set<string>>();
  private globalIndex: { classes: Map<string, SyntaxNode>; properties: Set<string> } | undefined = undefined;

  constructor(
    private readonly tree: Tree,
    private readonly doc: Text,
  ) {}

  private key(node: SyntaxNode): string {
    return `${node.name}:${node.from}`;
  }

  private text(node: SyntaxNode): string {
    return this.doc.sliceString(node.from, node.to);
  }

  resolve(start: SyntaxNode | null, name: string): PythonSymbolKind | undefined {
    return resolveFrom(start, name, (owner, member) => this.bindingOf(owner, member));
  }

  classMember(owner: SyntaxNode | null, name: string): PythonSymbolKind | undefined {
    return owner ? this.bindingOf(owner, name) : undefined;
  }

  classByName(name: string): SyntaxNode | undefined {
    return this.ensureGlobal().classes.get(name);
  }

  hasPropertyName(name: string): boolean {
    return this.ensureGlobal().properties.has(name);
  }

  isParameterUsed(owner: SyntaxNode, name: string): boolean {
    return this.usedParametersFor(owner).has(name);
  }

  hasSelfAttr(owner: SyntaxNode, name: string): boolean {
    return this.selfAttrsFor(owner).has(name);
  }

  /** Every `self.<attr>` assigned in `owner`'s methods (nested classes excluded), collected in one walk. */
  private selfAttrsFor(owner: SyntaxNode): Set<string> {
    const key = this.key(owner);
    const cached = this.selfAttrs.get(key);
    if (cached) return cached;
    const names = new Set<string>();
    this.selfAttrs.set(key, names);
    const scan = (node: SyntaxNode): void => {
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name === "ClassDefinition") continue;
        if (child.name === "AssignStatement" || child.name === "UpdateStatement") {
          const stop = child.name === "AssignStatement" ? "AssignOp" : "UpdateOp";
          for (const target of assignmentTargets(child, stop)) {
            const property = selfPropertyName(target, this.doc);
            if (property !== undefined) names.add(property);
          }
        }
        scan(child);
      }
    };
    scan(owner);
    return names;
  }

  kindFor(node: SyntaxNode): PythonSymbolKind | undefined {
    return kindForNode(node, this.doc, this);
  }

  /** The kind `pythonSymbolKinds` records for an identifier with exactly this range, if any. */
  kindAt(from: number, to: number): PythonSymbolKind | undefined {
    if (from >= to) return undefined;
    const node = this.tree.resolveInner(from, 1);
    if (node.from !== from || node.to !== to) return undefined;
    if (node.name !== "VariableName" && node.name !== "PropertyName") return undefined;
    return this.kindFor(node);
  }

  private bindingOf(owner: SyntaxNode, name: string): PythonSymbolKind | undefined {
    return this.bindingsFor(owner).get(name);
  }

  private bindingsFor(owner: SyntaxNode): Map<string, PythonSymbolKind> {
    const key = this.key(owner);
    let names = this.bindings.get(key);
    if (names) return names;
    names = new Map();
    this.bindings.set(key, names);
    this.collectBindings(owner, names);
    return names;
  }

  /** Bindings declared directly in `owner`'s scope, in the same order as `pythonSymbolKinds`. */
  private collectBindings(owner: SyntaxNode, names: Map<string, PythonSymbolKind>): void {
    const bind = (name: string, kind: PythonSymbolKind) => {
      const previous = names.get(name);
      if (previous && KIND_PRIORITY[previous] >= KIND_PRIORITY[kind]) return;
      names.set(name, kind);
    };
    const secondPass: SyntaxNode[] = [];
    const walk = (node: SyntaxNode): void => {
      if (SCOPE_NODES.has(node.name)) {
        if (node.name === "ClassDefinition") {
          const name = directName(node);
          if (name) bind(this.text(name), "type");
        } else if (node.name === "TypeDefinition") {
          const name = directName(node);
          if (name) bind(this.text(name), "type");
        } else if (node.name === "FunctionDefinition") {
          const name = directName(node);
          if (name) {
            const functionName = this.text(name);
            bind(functionName, isPropertyFunction(node, functionName, this.doc) ? "property" : "function");
          }
        }
        return;
      }
      if (node.name === "ParamList") {
        for (let child = node.firstChild; child; child = child.nextSibling)
          if (child.name === "VariableName") bind(this.text(child), "parameter");
      } else if (node.name === "TypeParam") {
        const param = directName(node);
        if (param) bind(this.text(param), "typeParameter");
      } else if (node.name === "ScopeStatement" && node.firstChild?.name === "global") {
        for (let child: SyntaxNode | null = node.firstChild; child; child = child.nextSibling)
          if (child.name === "VariableName") bind(this.text(child), "globalVariable");
      } else if (node.name === "CapturePattern") {
        const capture = directName(node);
        if (capture) {
          const kind =
            owner.name === "ClassDefinition"
              ? "classAttribute"
              : owner.name === "Script"
                ? "globalVariable"
                : "localVariable";
          bind(this.text(capture), kind);
        }
      }
      if (
        node.name === "AssignStatement" ||
        node.name === "UpdateStatement" ||
        node.name === "NamedExpression" ||
        node.name === "ForStatement" ||
        node.name === "WithStatement" ||
        node.name === "TryStatement"
      )
        secondPass.push(node);
      for (let child = node.firstChild; child; child = child.nextSibling) walk(child);
    };
    if (COMPREHENSION_SCOPES.has(owner.name)) secondPass.push(owner);
    for (let child = owner.firstChild; child; child = child.nextSibling) walk(child);
    for (const node of secondPass) {
      if (node.name === "AssignStatement" || node.name === "UpdateStatement") {
        const stop = node.name === "AssignStatement" ? "AssignOp" : "UpdateOp";
        const targets = assignmentTargets(node, stop);
        const annotation = node.name === "AssignStatement" ? assignmentAnnotation(node) : null;
        const called = node.name === "AssignStatement" ? callName(assignmentRight(node), this.doc) : undefined;
        const typeParameter = called !== undefined && TYPE_VAR_CALLS.has(called);
        for (const target of targets) {
          if (target.name === "MemberExpression") continue;
          const name = this.text(target);
          bind(name, typeParameter ? "typeParameter" : assignmentKindFor(owner, name, annotation, this.doc));
        }
      } else if (node.name === "NamedExpression") {
        const target = node.firstChild;
        if (target?.name === "VariableName")
          bind(this.text(target), assignmentKindFor(owner, this.text(target), null, this.doc));
      } else if (node.name === "ForStatement") {
        for (const target of forTargets(node))
          if (target.name === "VariableName")
            bind(this.text(target), assignmentKindFor(owner, this.text(target), null, this.doc));
      } else if (COMPREHENSION_SCOPES.has(node.name)) {
        for (const target of forTargets(node))
          if (target.name === "VariableName") bind(this.text(target), "localVariable");
      } else if (node.name === "WithStatement" || node.name === "TryStatement") {
        for (const target of aliasTargets(node))
          if (target.name === "VariableName")
            bind(this.text(target), assignmentKindFor(owner, this.text(target), null, this.doc));
      }
    }
  }

  private usedParametersFor(owner: SyntaxNode): Set<string> {
    const key = this.key(owner);
    let used = this.used.get(key);
    if (used) return used;
    used = new Set();
    this.used.set(key, used);
    const params = owner.getChild("ParamList");
    if (!params) return used;
    const candidates = new Set<string>();
    for (let child = params.firstChild; child; child = child.nextSibling)
      if (child.name === "VariableName") candidates.add(this.text(child));
    if (!candidates.size) return used;
    const scan = (node: SyntaxNode): void => {
      if (node.name === "VariableName") {
        const name = this.text(node);
        if (candidates.has(name) && this.resolvesToOwnParameter(node, name, owner)) used.add(name);
      }
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name === "ParamList") continue;
        scan(child);
      }
    };
    scan(owner);
    return used;
  }

  private resolvesToOwnParameter(node: SyntaxNode, name: string, owner: SyntaxNode): boolean {
    let crossedFunction = false;
    for (let current = scope(node); current; current = scope(current.parent)) {
      if (FUNCTION_SCOPES.has(current.name)) crossedFunction = true;
      const kind = this.bindingOf(current, name);
      if (kind) {
        if (crossedFunction && current.name === "ClassDefinition" && kind !== "typeParameter") {
          if (current === owner) return false;
          continue;
        }
        return current === owner && kind === "parameter";
      }
      if (current === owner) return false;
    }
    return false;
  }

  private ensureGlobal(): { classes: Map<string, SyntaxNode>; properties: Set<string> } {
    if (this.globalIndex) return this.globalIndex;
    const classes = new Map<string, SyntaxNode>();
    const properties = new Set<string>();
    const scan = (node: SyntaxNode): void => {
      if (node.name === "ClassDefinition") {
        const name = directName(node);
        if (name) classes.set(this.text(name), node);
      } else if (node.name === "FunctionDefinition") {
        const name = directName(node);
        if (name) {
          const functionName = this.text(name);
          if (isPropertyFunction(node, functionName, this.doc)) properties.add(functionName);
        }
      }
      for (let child = node.firstChild; child; child = child.nextSibling) scan(child);
    };
    scan(this.tree.topNode);
    return (this.globalIndex = { classes, properties });
  }
}

/** The symbols last looked up in a tree, shared by the windows of one pass. */
const symbolsOf = new WeakMap<Tree, { doc: Text; symbols: WindowSymbols }>();

function windowSymbols(tree: Tree, doc: Text): WindowSymbols {
  const known = symbolsOf.get(tree);
  if (known?.doc === doc) return known.symbols;
  const symbols = new WindowSymbols(tree, doc);
  symbolsOf.set(tree, { doc, symbols });
  return symbols;
}

/** The `pythonSymbolKinds` entry at `from..to`, computed lazily like `pythonRangesIn`. */
export function pythonSymbolKindAt(tree: Tree, doc: Text, from: number, to: number): PythonSymbolKind | undefined {
  return windowSymbols(tree, doc).kindAt(from, to);
}

/** Python categories absent from LSP tokens, derived from the editor's existing parse tree. */

const SYNTAX_NODE_NAMES = new Set([
  "VariableName",
  "PropertyName",
  "String",
  "FormatString",
  "type",
  "Escape",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
]);

/** Emits the syntax colours of one node; returns true when the walk should skip its children (docstrings). */
function syntaxNodeRanges(
  node: SyntaxNode,
  doc: Text,
  symbolFor: (node: SyntaxNode) => PythonSymbolKind | undefined,
  format: string,
  firstStatements: Map<number, number>,
  ranges: SemanticRange[],
): boolean {
  // Incomplete declarations may contain zero-width recovery nodes.
  if (node.from === node.to) return false;
  if (!SYNTAX_NODE_NAMES.has(node.name)) return false;
  if (node.name === "FormatString") {
    const className = "cm-sem-python-fstring";
    let from = node.from;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name !== "FormatReplacement") continue;
      if (child.from > from) ranges.push({ from, to: child.from, className, source: "syntax" });
      from = child.to;
    }
    if (from < node.to) ranges.push({ from, to: node.to, className, source: "syntax" });
    return false;
  }
  let style: string | undefined;
  let className: string | undefined;
  let docstringText: string | undefined;
  if (["(", ")"].includes(node.name)) style = "python-parentheses";
  else if (["[", "]"].includes(node.name)) style = "python-brackets";
  else if (["{", "}"].includes(node.name)) style = "python-braces";
  else if (node.name === "VariableName") {
    const symbol = symbolFor(node);
    if (symbol === "typeParameter" || symbol === "unusedParameter") className = pythonSymbolClasses(symbol);
    else {
      const text = doc.sliceString(node.from, node.to);
      if (node.parent?.name === "FunctionDefinition") {
        if (symbol === "property") className = pythonSymbolClasses(symbol);
        else
          style = /^__.*__$/.test(text)
            ? "python-predefined-definition"
            : enclosingFunction(node.parent.parent)
              ? "python-nested"
              : "python-definition";
      } else if (hasAncestor(node, "TypeDef") && !BUILTIN_TYPES.has(text)) style = "python-annotation";
      else if ((text === "self" || text === "cls") && enclosingFunction(node.parent)) style = "self";
      else if (node.parent?.name === "ArgList" && node.nextSibling?.name === "AssignOp") style = "python-keyword-arg";
    }
  } else if (node.name === "PropertyName") {
    const text = doc.sliceString(node.from, node.to);
    if (/^__.*__$/.test(text)) style = "python-predefined-usage";
    else if (node.parent?.name === "MemberExpression" && node.parent.parent?.name === "CallExpression")
      style = "python-method-call";
  } else if (node.name === "String") {
    const statement = node.parent;
    const body = statement?.parent;
    let first = body ? firstStatements.get(body.from) : undefined;
    if (body && first === undefined) {
      let child = body.firstChild;
      while (child && (child.name === ":" || child.name === "Comment")) child = child.nextSibling;
      first = child?.from ?? -1;
      firstStatements.set(body.from, first);
    }
    const docstring =
      statement?.name === "ExpressionStatement" &&
      statement.firstChild?.from === node.from &&
      statement.firstChild?.to === node.to &&
      first === statement.from &&
      (body?.name === "Script" ||
        (body?.name === "Body" && ["FunctionDefinition", "ClassDefinition"].includes(body.parent?.name ?? "")));
    const head = doc.sliceString(node.from, Math.min(node.to, node.from + 5));
    const prefix = /['"]/.test(head) ? head : doc.sliceString(node.from, node.to);
    if (docstring && !/^[rubf]*[bf][rubf]*['"]/i.test(prefix)) style = "python-docstring";
    else if (/^[rub]*b[rub]*['"]/i.test(prefix)) style = "python-bytes";
    if (style === "python-docstring" && format !== "plain")
      docstringText = prefix.length === node.to - node.from ? prefix : doc.sliceString(node.from, node.to);
  } else if (node.name === "Escape") style = "python-escape";
  else if (node.name === "type" && node.parent?.name === "TypeDefinition") style = "keyword";
  if (style) className = `cm-sem-${style}`;
  if (className) ranges.push({ from: node.from, to: node.to, className, source: "syntax" });
  if (style === "python-docstring") {
    docstringMarkup(node, doc, format, ranges, docstringText);
    return true;
  }
  return false;
}

export function pythonSyntaxRanges(
  tree: Tree,
  doc: Text,
  symbols: Map<string, PythonSymbolKind> = pythonSymbolKinds(tree, doc),
  format = "rest",
): SemanticRange[] {
  const ranges: SemanticRange[] = [];
  const firstStatements = new Map<number, number>();
  const symbolFor = (node: SyntaxNode) => symbols.get(`${node.from}:${node.to}`);
  tree.iterate({
    enter(cursor) {
      if (syntaxNodeRanges(cursor.node, doc, symbolFor, format, firstStatements, ranges)) return false;
    },
  });
  return ranges;
}

export const PYTHON_BUILTIN_NAMES = new Set(
  "abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex delattr dict dir divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash help hex id input int isinstance issubclass iter len list locals map max memoryview min next object oct open ord pow print property range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip __import__ BaseException Exception ArithmeticError AssertionError AttributeError EOFError ImportError IndexError KeyError LookupError NameError NotImplementedError OSError OverflowError RuntimeError StopIteration SyntaxError TypeError UnboundLocalError ValueError ZeroDivisionError".split(
    " ",
  ),
);

/** Docstring tag (`:param:`, `Args:`, `@return`) and the name it introduces (`x` in `:param x:`). */
const DOCSTRING_TAG = "cm-sem-python-docstring-tag";
const DOCSTRING_KEYWORD = "cm-sem-python-docstring-keyword";

type DocstringPush = (from: number, to: number, className: string) => void;

function scanLines(text: string, base: number, visit: (line: string, at: number) => void) {
  let pos = 0;
  for (;;) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 ? text.length : nl;
    visit(text.slice(pos, end), base + pos);
    if (nl === -1) return;
    pos = nl + 1;
  }
}

/** Tagged field line, reST `:param x:` / Epytext `@param x:` (marker `:` or `@`). */
const REST_FIELD = /^(\s*):([a-zA-Z][\w.]*)(\s+([^:\s][^:]*))?:(\s|$)/;
const EPYTEXT_FIELD = /^(\s*)@([a-zA-Z][\w.]*)(\s+([^:\s][^:]*))?:(\s|$)/;

function restDocstring(text: string, base: number, push: DocstringPush) {
  scanLines(text, base, (line, at) => {
    const directive = /^(\s*\.\.\s+)([\w][\w.-]*)::/.exec(line);
    if (directive) {
      const from = at + directive[1]!.length;
      push(from, from + directive[2]!.length + 2, DOCSTRING_TAG);
      return;
    }
    const field = REST_FIELD.exec(line);
    if (field) pushField(field, at, push);
  });
}

function epytextDocstring(text: string, base: number, push: DocstringPush) {
  scanLines(text, base, (line, at) => {
    const field = EPYTEXT_FIELD.exec(line);
    if (field) pushField(field, at, push);
  });
}

/** `:param x:` / `@param x:` — the tag (`param`) and the name it introduces (`x`). */
function pushField(field: RegExpExecArray, at: number, push: DocstringPush) {
  const indent = field[1]!.length;
  const nameFrom = at + indent + 1;
  push(nameFrom, nameFrom + field[2]!.length, DOCSTRING_TAG);
  if (field[3]) {
    const from = nameFrom + field[2]!.length + field[3]!.length - field[3]!.trimStart().length;
    push(from, from + field[3]!.trim().length, DOCSTRING_KEYWORD);
  }
}

const GOOGLE_LISTS = new Set([
  "args",
  "arguments",
  "params",
  "parameters",
  "keyword args",
  "other params",
  "attributes",
]);
const GOOGLE_SECTIONS = new Set([
  ...GOOGLE_LISTS,
  "returns",
  "yields",
  "receives",
  "raises",
  "exceptions",
  "warns",
  "warnings",
  "examples",
  "example",
  "notes",
  "note",
  "see also",
]);

function googleDocstring(text: string, base: number, push: DocstringPush) {
  const lines: Array<{ text: string; at: number }> = [];
  scanLines(text, base, (line, at) => lines.push({ text: line, at }));
  let section: { indent: number; entry: number | null } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const { text: line, at } = lines[i]!;
    const header = /^(\s*)([A-Z][\w ]*?):\s*$/.exec(line);
    let next = i + 1;
    if (header) while (next < lines.length && !lines[next]!.text.trim()) next++;
    const following = lines[next]?.text ?? "";
    if (
      header &&
      GOOGLE_SECTIONS.has(header[2]!.trim().toLowerCase()) &&
      following.length - following.trimStart().length > header[1]!.length
    ) {
      push(at + header[1]!.length, at + header[1]!.length + header[2]!.length, DOCSTRING_TAG);
      section = GOOGLE_LISTS.has(header[2]!.trim().toLowerCase()) ? { indent: header[1]!.length, entry: null } : null;
      continue;
    }
    if (!section) continue;
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= section.indent) {
      section = null;
      continue;
    }
    if (section.entry === null) section.entry = indent;
    if (indent !== section.entry) continue;
    const content = line.slice(indent);
    const colon = content.indexOf(":");
    if (colon < 1 || (colon + 1 < content.length && !/\s/.test(content[colon + 1]!))) continue;
    const entry = content.slice(0, colon).trimEnd();
    const type = entry.indexOf("(");
    const name = (type < 0 ? entry : entry.slice(0, type)).trimEnd();
    if (!/^[\p{ID_Continue}*,. [\]]+$/u.test(name)) continue;
    const from = at + indent;
    push(from, from + name.length, DOCSTRING_KEYWORD);
  }
}

const NUMPY_LISTS = new Set([
  "parameters",
  "other parameters",
  "attributes",
  "returns",
  "yields",
  "receives",
  "raises",
  "warns",
]);
const NUMPY_SECTIONS = new Set([...NUMPY_LISTS, "notes", "see also", "examples", "warnings"]);

function numpyDocstring(text: string, base: number, push: DocstringPush) {
  const lines: Array<{ text: string; at: number }> = [];
  scanLines(text, base, (l, at) => lines.push({ text: l, at }));
  let section: { indent: number; entry: number | null } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const { text: line, at } = lines[i]!;
    const header = /^(\s*)([A-Z][\w ]*[a-zA-Z])(\s*)$/.exec(line);
    if (
      header &&
      NUMPY_SECTIONS.has(header[2]!.trim().toLowerCase()) &&
      /^\s*-{3,}\s*$/.test(lines[i + 1]?.text ?? "")
    ) {
      push(at + header[1]!.length, at + header[1]!.length + header[2]!.length, DOCSTRING_TAG);
      section = NUMPY_LISTS.has(header[2]!.trim().toLowerCase()) ? { indent: header[1]!.length, entry: null } : null;
      i++;
      continue;
    }
    if (!section) continue;
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent < section.indent) {
      section = null;
      continue;
    }
    if (section.entry === null) section.entry = indent;
    if (indent !== section.entry) continue;
    const content = line.slice(indent);
    const colon = content.indexOf(":");
    if (colon < 1 || !/\s/.test(content[colon + 1] ?? "")) continue;
    const name = content.slice(0, colon).trimEnd();
    if (!/^[\p{ID_Continue}*,. ]+$/u.test(name)) continue;
    const from = at + indent;
    push(from, from + name.length, DOCSTRING_KEYWORD);
  }
}

/** Marks tags and keywords inside a docstring per the configured markup format. */
export function docstringMarkup(
  node: SyntaxNode,
  doc: Text,
  format: string,
  ranges: SemanticRange[],
  preSliced?: string,
): void {
  if (format === "plain") return;
  const literal = preSliced ?? doc.sliceString(node.from, node.to);
  const opening = /^[ru]?("""|'''|"|')/i.exec(literal);
  if (!opening) return;
  const base = node.from + opening[0].length;
  const end = literal.endsWith(opening[1]!) ? literal.length - opening[1]!.length : literal.length;
  const text = literal.slice(opening[0].length, Math.max(opening[0].length, end));
  const push: DocstringPush = (from, to, className) => {
    if (to > from) ranges.push({ from, to, className, source: "syntax" });
  };
  if (format === "epytext") epytextDocstring(text, base, push);
  else if (format === "google") googleDocstring(text, base, push);
  else if (format === "numpy") numpyDocstring(text, base, push);
  else restDocstring(text, base, push);
}

function fallbackNodeRange(
  node: SyntaxNode,
  doc: Text,
  kind: PythonSymbolKind | undefined,
  rainbow: ((name: string) => string) | undefined,
  ranges: SemanticRange[],
): void {
  const name = doc.sliceString(node.from, node.to);
  const resolved = kind ?? (node.name === "VariableName" && PYTHON_BUILTIN_NAMES.has(name) ? "builtin" : undefined);
  if (!resolved) return;
  const local = resolved === "parameter" || resolved === "localVariable";
  ranges.push({
    from: node.from,
    to: node.to,
    className:
      pythonSymbolClasses(resolved) +
      (local && rainbow && name !== "self" && name !== "cls" ? ` ${rainbow(name)}` : ""),
    source: "fallback",
  });
}

/** Fast local guesses while LSP is pending. Server tokens take precedence over these. */
export function pythonFallbackRanges(
  tree: Tree,
  doc: Text,
  rainbow?: (name: string) => string,
  symbols: Map<string, PythonSymbolKind> = pythonSymbolKinds(tree, doc),
): SemanticRange[] {
  const ranges: SemanticRange[] = [];
  tree.iterate({
    enter(cursor) {
      const node = cursor.node;
      if (node.from === node.to) return;
      if (node.name !== "VariableName" && node.name !== "PropertyName") return;
      fallbackNodeRange(node, doc, symbols.get(`${node.from}:${node.to}`), rainbow, ranges);
    },
  });
  return ranges;
}

/**
 * `pythonSyntaxRanges` and `pythonFallbackRanges` for `windows` only. The symbol facts each node
 * needs are computed lazily for the scopes it resolves through, so an edit does not walk the file.
 */
export function pythonRangesIn(
  tree: Tree,
  doc: Text,
  windows: ReadonlyArray<{ from: number; to: number }>,
  rainbow?: (name: string) => string,
  format = "rest",
): { syntax: SemanticRange[]; fallback: SemanticRange[] } {
  const syntax: SemanticRange[] = [];
  const fallback: SemanticRange[] = [];
  const symbols = windowSymbols(tree, doc);
  const firstStatements = new Map<number, number>();
  const seen = new Set<string>();
  const skipChildren = new Set<string>();
  for (const { from, to } of windows) {
    tree.iterate({
      from,
      to,
      enter(cursor) {
        const node = cursor.node;
        const id = `${node.name}:${node.from}:${node.to}`;
        if (seen.has(id)) return skipChildren.has(id) ? false : undefined;
        seen.add(id);
        let kind: PythonSymbolKind | undefined;
        let kindDone = false;
        const symbolFor = () => {
          if (!kindDone) {
            kindDone = true;
            if (node.from !== node.to) kind = symbols.kindFor(node);
          }
          return kind;
        };
        if (node.from !== node.to && (node.name === "VariableName" || node.name === "PropertyName"))
          fallbackNodeRange(node, doc, symbolFor(), rainbow, fallback);
        if (syntaxNodeRanges(node, doc, symbolFor, format, firstStatements, syntax)) {
          skipChildren.add(id);
          return false;
        }
      },
    });
  }
  const overlap = (range: SemanticRange) => windows.some((w) => range.from <= w.to && range.to >= w.from);
  return { syntax: syntax.filter(overlap), fallback: fallback.filter(overlap) };
}
