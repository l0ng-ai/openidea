/**
 * What a Go file says about its routers, reduced from its syntax tree to the declarations, calls
 * and assignments `routes.ts` follows across files. Names are resolved to local variables and
 * imports here, so a file is parsed once however often the project's routes are put together.
 */
import type { SyntaxNode } from "@lezer/common";
import { parser } from "@lezer/go";

export interface GoSource {
  path: string;
  rel: string;
  text: string;
}

export interface TypeRef {
  dir: string;
  /** Import path, or null for a type of the file's own package. */
  pkg: string | null;
  name: string;
  pointer: boolean;
}

/** One value a local name stands for: a new one for each assignment, so `r = r.With(auth)` changes only what follows. */
export interface Variable {
  type: TypeRef | null;
  /** What it may hold: several after a branch that assigns it. */
  values: Expr[];
  param?: { func: Func; index: number };
  /** After branches: the variables it may be. */
  joined?: Set<Variable>;
}

export interface Func {
  dir: string;
  name: string;
  /** The receiver's type, for a method. */
  receiver: string | null;
  literal: boolean;
  params: Variable[];
  /** The last parameter takes any number of arguments: `paths ...string`. */
  variadic: boolean;
  results: (TypeRef | null)[];
  returns: Expr[][];
}

export interface Call {
  kind: "call";
  fn: Expr;
  args: Expr[];
  /** The last argument is a list handed on whole: `register(mux, paths...)`. */
  spread: boolean;
  offset: number;
  /** The function the call is made in; null for a package variable's value. */
  within: Func | null;
  /** The call made on this one's result: `.Methods("GET")` after `r.HandleFunc(…)`. */
  next?: Call;
}

export type Expr =
  | { kind: "local"; variable: Variable }
  | { kind: "name"; dir: string; name: string }
  | { kind: "imported"; dir: string; pkg: string; name: string }
  | { kind: "member"; of: Expr; name: string }
  | { kind: "string"; value: string }
  | { kind: "concat"; left: Expr; right: Expr }
  | { kind: "struct"; type: TypeRef; fields: { key: string | number; value: Expr }[] }
  | { kind: "list"; items: Expr[] }
  | { kind: "func"; func: Func }
  /** The `index`th result of a call. */
  | { kind: "result"; of: Expr; index: number }
  /** An element of a collection being ranged over, or its index or key. */
  | { kind: "element"; of: Expr; index: boolean }
  | { kind: "unknown" }
  | Call;

export interface Struct {
  fields: { name: string; type: TypeRef | null; embedded: boolean }[];
}

export interface GoFile {
  source: GoSource;
  dir: string;
  packageName: string;
  /** The module path, for a `go.mod`; such a file has nothing else. */
  module: string | null;
  funcs: Func[];
  types: Map<string, Struct | "interface">;
  vars: Map<string, Variable>;
  consts: Map<string, Expr>;
  calls: Call[];
  /** Assignments to a field or a package variable. */
  assignments: { target: Expr; value: Expr }[];
  /** What is passed, assigned or returned: a function among them may be called from anywhere. */
  values: Expr[];
  /** Struct literals, which assign their fields. */
  literals: Extract<Expr, { kind: "struct" }>[];
}

const UNKNOWN: Expr = { kind: "unknown" };
const EXPRESSIONS = new Set([
  "BinaryExp",
  "CallExpr",
  "Conversion",
  "FunctionLiteral",
  "IndexExpr",
  "ParameterizedExpr",
  "ParenthesizedExpr",
  "SelectorExpr",
  "SliceExpr",
  "String",
  "TypeAssertion",
  "TypedLiteral",
  "UnaryExp",
  "VariableName",
]);
const TYPES = new Set([
  "ArrayType",
  "ChannelType",
  "FunctionType",
  "InterfaceType",
  "MapType",
  "ParameterizedType",
  "ParenthesizedType",
  "PointerType",
  "QualifiedType",
  "SliceType",
  "StructType",
  "TypeName",
]);
/** Statements that hold the names declared in them. */
const SCOPES = new Set(["Block", "ForStatement", "SelectStatement", "SwitchStatement", "TypeSwitchStatement"]);

class Scope {
  private readonly declared = new Map<string, Variable>();
  private readonly assigned = new Map<string, Variable>();

  constructor(private readonly parent: Scope | null) {}

  find(name: string): Variable | undefined {
    return this.declared.get(name) ?? this.assigned.get(name) ?? this.parent?.find(name);
  }

  declare(name: string, variable: Variable) {
    if (name !== "_") this.declared.set(name, variable);
  }

  assign(name: string, variable: Variable) {
    (this.declared.has(name) ? this.declared : this.assigned).set(name, variable);
  }

  /**
   * After branches, each read as if the others weren't there, a variable holds what any of them
   * gave it; also what it held before, unless one of the `branches` is always taken.
   */
  join(branches: Scope[], always: boolean) {
    const names = new Set(branches.flatMap((branch) => [...branch.assigned.keys()]));
    for (const name of names) {
      const before = this.find(name);
      if (!before) continue;
      const joined = new Set<Variable>();
      const held = branches.map((branch) => branch.assigned.get(name) ?? before);
      for (const variable of always ? held : [before, ...held])
        for (const each of variable.joined ?? [variable]) joined.add(each);
      const values = [...joined].map((variable): Expr => ({ kind: "local", variable }));
      this.assign(name, { type: before.type, values, joined });
    }
  }
}

export function parseGo(source: GoSource): GoFile {
  const reader = new Reader(source);
  if (source.path.endsWith("/go.mod")) reader.file.module = /^\s*module\s+"?([^\s"]+)/m.exec(source.text)?.[1] ?? null;
  else reader.read();
  return reader.file;
}

class Reader {
  readonly file: GoFile;
  private within: Func | null = null;
  private readonly resultNames = new Map<Func, string[]>();
  private readonly imports = new Map<string, string>();
  private readonly text: string;
  private readonly dir: string;

  constructor(source: GoSource) {
    this.text = source.text;
    this.dir = source.path.replace(/\/?[^/]*$/, "");
    this.file = {
      source,
      dir: this.dir,
      packageName: "",
      module: null,
      funcs: [],
      types: new Map(),
      vars: new Map(),
      consts: new Map(),
      calls: [],
      assignments: [],
      values: [],
      literals: [],
    };
  }

  read() {
    const nodes = children(parser.parse(parseable(this.text)).topNode);
    for (const node of nodes) if (node.name === "ImportDecl") this.readImports(node);
    for (const node of nodes) this.readDeclaration(node);
  }

  private readonly textOf = (node: SyntaxNode) => this.text.slice(node.from, node.to);

  private readImports(node: SyntaxNode) {
    const guessed: [string, string][] = [];
    for (const spec of specs(node, "ImportSpec")) {
      const literal = spec.getChild("String");
      const path = literal && stringValue(this.textOf(literal));
      if (!path) continue;
      const alias = spec.getChild("DefName");
      const [name, ...others] = alias ? [this.textOf(alias)] : packageNames(path);
      this.imports.set(name!, path);
      guessed.push(...others.map((other): [string, string] => [other, path]));
    }
    // A folder's own name comes before what another one may be called.
    for (const [name, path] of guessed) if (!this.imports.has(name)) this.imports.set(name, path);
  }

  private readDeclaration(node: SyntaxNode) {
    const scope = new Scope(null);
    if (node.name === "PackageClause") {
      const name = node.getChild("DefName");
      if (name) this.file.packageName = this.textOf(name);
    } else if (node.name === "FunctionDecl" || node.name === "MethodDecl") {
      this.file.funcs.push(this.readFunc(node, scope));
    } else if (node.name === "TypeDecl") {
      for (const spec of specs(node, "TypeSpec")) this.readType(spec);
    } else if (node.name === "VarDecl") {
      for (const spec of specs(node, "VarSpec"))
        for (const [name, variable] of this.readVariables(spec, scope)) this.file.vars.set(name, variable);
    } else if (node.name === "ConstDecl") {
      for (const spec of specs(node, "ConstSpec"))
        for (const [name, { values }] of this.readVariables(spec, scope))
          this.file.consts.set(name, values[0] ?? UNKNOWN);
    }
  }

  private readType(spec: SyntaxNode) {
    const name = spec.getChild("DefName");
    if (!name) return;
    if (spec.getChild("InterfaceType")) this.file.types.set(this.textOf(name), "interface");
    const body = spec.getChild("StructType")?.getChild("StructBody");
    if (!body) return;
    const fields: Struct["fields"] = [];
    for (const field of body.getChildren("FieldDecl")) {
      const names = field.getChildren("FieldName").map(this.textOf);
      const type = this.typeRef(children(field).find((child) => TYPES.has(child.name)));
      if (names.length) for (const each of names) fields.push({ name: each, type, embedded: false });
      else if (type) fields.push({ name: type.name, type, embedded: true });
    }
    this.file.types.set(this.textOf(name), { fields });
  }

  private typeRef(node: SyntaxNode | null | undefined, pointer = false): TypeRef | null {
    switch (node?.name) {
      case "TypeName":
      case "VariableName":
        return { dir: this.dir, pkg: null, name: this.textOf(node), pointer };
      case "QualifiedType": {
        const [pkg, , name] = children(node);
        const path = pkg && this.imports.get(this.textOf(pkg));
        return path && name ? { dir: this.dir, pkg: path, name: this.textOf(name), pointer } : null;
      }
      case "PointerType":
        return this.typeRef(node.lastChild, true);
      case "ParameterizedType":
        return this.typeRef(node.firstChild, pointer);
      default:
        return null;
    }
  }

  private readFunc(node: SyntaxNode, outer: Scope): Func {
    const lists = node.getChildren("Parameters");
    const receiver = node.name === "MethodDecl" ? this.readParameters(lists.shift()) : [];
    const name = node.getChild("DefName") ?? node.getChild("FieldName");
    const func: Func = {
      dir: this.dir,
      name: name ? this.textOf(name) : "",
      receiver: receiver[0]?.type?.name ?? null,
      literal: node.name === "FunctionLiteral",
      params: [],
      variadic: !!lists[0]?.getChildren("Parameter").at(-1)?.getChild("..."),
      results: [],
      returns: [],
    };
    const scope = new Scope(outer);
    const { within } = this;
    this.within = func;
    for (const each of receiver) scope.declare(each.name, { type: each.type, values: [] });
    this.readParameters(lists[0]).forEach((each, index) => {
      const variable: Variable = { type: each.type, values: [], param: { func, index } };
      func.params.push(variable);
      scope.declare(each.name, variable);
    });
    if (lists[1]) {
      const results = this.readParameters(lists[1]);
      this.resultNames.set(
        func,
        results.map((each) => each.name),
      );
      for (const each of results) {
        func.results.push(each.type);
        scope.declare(each.name, { type: each.type, values: [] });
      }
    } else {
      const result = children(node).find((child) => TYPES.has(child.name));
      if (result) func.results.push(this.typeRef(result));
    }
    const body = node.getChild("Block");
    if (body) this.readStatements(body, scope, func);
    // Runs at any time or never, so what it assigns outside may or may not have happened.
    outer.join([scope], false);
    this.within = within;
    return func;
  }

  private readParameters(list: SyntaxNode | undefined): { name: string; type: TypeRef | null }[] {
    return (list?.getChildren("Parameter") ?? []).flatMap((parameter) => {
      const type = this.typeRef(children(parameter).find((child) => TYPES.has(child.name)));
      const names = parameter.getChildren("DefName").map(this.textOf);
      return (names.length ? names : ["_"]).map((name) => ({ name, type }));
    });
  }

  private readStatements(parent: SyntaxNode, scope: Scope, func: Func) {
    for (const node of children(parent)) this.readStatement(node, scope, func);
  }

  private readStatement(node: SyntaxNode, scope: Scope, func: Func) {
    if (EXPRESSIONS.has(node.name)) {
      this.readExpr(node, scope);
    } else if (node.name === "IfStatement") {
      const inner = new Scope(scope);
      const branches: Scope[] = [];
      for (const child of children(node)) {
        if (child.name === "Block" || child.name === "IfStatement") {
          const branch = new Scope(inner);
          this.readStatement(child, branch, func);
          branches.push(branch);
        } else this.readStatement(child, inner, func);
      }
      inner.join(branches, !!node.getChild("else"));
      scope.join([inner], true);
    } else if (/^(?:Switch|Select)Block$/.test(node.name)) {
      // A case and its statements are siblings.
      const branches: Scope[] = [];
      for (const child of children(node)) {
        if (child.name === "Case") branches.push(new Scope(scope));
        this.readStatement(child, branches.at(-1) ?? scope, func);
      }
      const always = node.name === "SelectBlock" || node.getChildren("Case").some((each) => each.getChild("default"));
      scope.join(branches, always);
    } else if (SCOPES.has(node.name)) {
      const inner = new Scope(scope);
      this.readStatements(node, inner, func);
      // A loop may not run at all.
      scope.join([inner], node.name !== "ForStatement");
    } else if (node.name === "VarDecl" || node.name === "ConstDecl") {
      // `x := …` has its names and values in the declaration itself.
      for (const spec of node.getChild(":=") ? [node] : specs(node, node.name === "VarDecl" ? "VarSpec" : "ConstSpec"))
        for (const [name, variable] of this.readVariables(spec, scope)) scope.declare(name, variable);
    } else if (node.name === "Assignment") {
      this.readAssignment(node, scope);
    } else if (node.name === "RangeClause") {
      const [of = UNKNOWN] = children(node)
        .filter((child) => EXPRESSIONS.has(child.name))
        .map((child) => this.readExpr(child, scope));
      node.getChildren("DefName").forEach((name, i) => {
        scope.declare(this.textOf(name), { type: null, values: [{ kind: "element", of, index: i === 0 }] });
      });
    } else if (node.name === "ReturnStatement") {
      const values = this.readExprs(children(node), scope);
      const named = values.length ? [] : (this.resultNames.get(func) ?? []);
      func.returns.push(
        named.length
          ? named.map((name) => {
              const variable = scope.find(name);
              return variable ? { kind: "local", variable } : UNKNOWN;
            })
          : values,
      );
    } else {
      this.readStatements(node, scope, func);
    }
  }

  private readVariables(spec: SyntaxNode, scope: Scope): [string, Variable][] {
    const nodes = children(spec);
    const equals = nodes.findIndex((node) => node.name === "=" || node.name === ":=");
    const type = this.typeRef(nodes.find((node, i) => TYPES.has(node.name) && (equals < 0 || i < equals)));
    const values = equals < 0 ? [] : this.readExprs(nodes.slice(equals + 1), scope);
    const names = spec.getChildren("DefName").map(this.textOf);
    return names.map((name, i) => [name, { type, values: valueAt(values, i, names.length) }]);
  }

  private readAssignment(node: SyntaxNode, scope: Scope) {
    const nodes = children(node);
    const equals = nodes.findIndex((child) => child.name === "=" || child.name === "UpdateOp");
    const operator = nodes[equals];
    const values = this.readExprs(nodes.slice(equals + 1), scope);
    if (!operator) return;
    const targets = nodes.slice(0, equals).filter((child) => child.name !== ",");
    targets.forEach((target, i) => {
      const assigned = operator.name === "=" ? valueAt(values, i, targets.length) : [UNKNOWN];
      const local = target.name === "VariableName" ? scope.find(this.textOf(target)) : undefined;
      if (local) scope.assign(this.textOf(target), { type: local.type, values: assigned });
      else {
        const expr = this.readExpr(target, scope);
        for (const value of assigned) this.file.assignments.push({ target: expr, value });
      }
    });
  }

  private readExprs(nodes: SyntaxNode[], scope: Scope): Expr[] {
    return nodes
      .filter((node) => !/^\W+$|^return$|Comment$/.test(node.name))
      .map((node) => this.readValue(node, scope));
  }

  private readValue(node: SyntaxNode, scope: Scope): Expr {
    const value = this.readExpr(node, scope);
    this.file.values.push(value);
    return value;
  }

  private readExpr(node: SyntaxNode, scope: Scope): Expr {
    switch (node.name) {
      case "String": {
        const value = stringValue(this.textOf(node));
        return value === null ? UNKNOWN : { kind: "string", value };
      }
      case "VariableName": {
        const name = this.textOf(node);
        const variable = scope.find(name);
        return variable ? { kind: "local", variable } : { kind: "name", dir: this.dir, name };
      }
      case "ParenthesizedExpr":
        return this.inner(node, scope);
      case "UnaryExp": {
        const value = this.inner(node, scope);
        return node.getChild("DerefOp") ? value : UNKNOWN;
      }
      case "TypeAssertion":
        return node.firstChild ? this.readExpr(node.firstChild, scope) : UNKNOWN;
      case "BinaryExp": {
        const [left, operator, right] = children(node).filter((child) => !child.name.endsWith("Comment"));
        if (!left || !operator || !right) return UNKNOWN;
        const sides = { left: this.readExpr(left, scope), right: this.readExpr(right, scope) };
        return this.textOf(operator) === "+" ? { kind: "concat", ...sides } : UNKNOWN;
      }
      case "SelectorExpr": {
        const of = node.firstChild;
        const member = node.getChild("FieldName");
        if (!of || !member) return UNKNOWN;
        const name = this.textOf(member);
        const pkg =
          of.name === "VariableName" && !scope.find(this.textOf(of)) ? this.imports.get(this.textOf(of)) : undefined;
        return pkg
          ? { kind: "imported", dir: this.dir, pkg, name }
          : { kind: "member", of: this.readExpr(of, scope), name };
      }
      case "CallExpr":
        return this.readCall(node, scope);
      case "FunctionLiteral":
        return { kind: "func", func: this.readFunc(node, scope) };
      case "TypedLiteral":
        return this.readLiteral(node, scope);
      default:
        for (const child of children(node)) this.readStatement(child, scope, NOWHERE);
        return UNKNOWN;
    }
  }

  private inner(node: SyntaxNode, scope: Scope): Expr {
    const operand =
      node.name === "UnaryExp" ? node.lastChild : children(node).find((child) => EXPRESSIONS.has(child.name));
    return operand ? this.readExpr(operand, scope) : UNKNOWN;
  }

  private readCall(node: SyntaxNode, scope: Scope): Expr {
    let callee = node.firstChild;
    const list = node.getChild("Arguments");
    if (!callee || !list) return UNKNOWN;
    if (callee.name === "new") {
      const type = this.typeRef(children(list).find((child) => TYPES.has(child.name) || child.name === "VariableName"));
      return type ? { kind: "struct", type, fields: [] } : UNKNOWN;
    }
    // `register[T](r)`
    if ((callee.name === "ParameterizedExpr" || callee.name === "IndexExpr") && callee.firstChild)
      callee = callee.firstChild;
    const fn = this.readExpr(callee, scope);
    const call: Call = {
      kind: "call",
      fn,
      args: this.readExprs(children(list), scope),
      spread: !!list.getChild("..."),
      offset: node.from,
      within: this.within,
    };
    // The member's own position: a chain has one route on each of its lines.
    const member = callee.name === "SelectorExpr" ? callee.getChild("FieldName") : null;
    if (member) call.offset = member.from;
    if (fn.kind === "member" && fn.of.kind === "call") fn.of.next = call;
    this.file.calls.push(call);
    return call;
  }

  private readLiteral(node: SyntaxNode, scope: Scope): Expr {
    const body = node.getChild("LiteralValue");
    const type = this.typeRef(node.firstChild);
    const items = (body?.getChildren("Element") ?? []).map((element, i) => {
      const key = element.getChild("Key");
      const value = element.lastChild;
      return {
        key: key ? this.textOf(key) : i,
        value: value ? this.readValue(value, scope) : UNKNOWN,
      };
    });
    if (!type) return node.getChild("SliceType") ? { kind: "list", items: items.map((item) => item.value) } : UNKNOWN;
    const literal: Extract<Expr, { kind: "struct" }> = { kind: "struct", type, fields: items };
    this.file.literals.push(literal);
    return literal;
  }
}

/**
 * `text` in a form the grammar reads, each node at the same offsets: it knows no `for range ch`,
 * and no end of statement after `true` and `false`, and loses track of the code that follows.
 */
const parseable = (text: string) =>
  text
    .replace(/^\uFEFF/, " ")
    .replace(/\bfor(\s+)range\b/g, "for$1     ")
    .replace(/\btrue\b/g, "tru_")
    .replace(/\bfalse\b/g, "fals_");

/** Takes the `return` statements of an expression that has none of its own. */
const NOWHERE: Func = {
  dir: "",
  name: "",
  receiver: null,
  literal: true,
  params: [],
  variadic: false,
  results: [],
  returns: [],
};

function children(node: SyntaxNode): SyntaxNode[] {
  const nodes: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) nodes.push(child);
  return nodes;
}

/** The specs of `var x = 1` and of `var ( … )`. */
const specs = (node: SyntaxNode, name: string) => [
  ...node.getChildren(name),
  ...node.getChildren("SpecList").flatMap((list) => list.getChildren(name)),
];

/**
 * The names a package may have by its import path: usually the last folder, but not a major
 * version (`chi/v5`, `chi.v5`), and without what a Go name can't have (`go-users`, `user-api`).
 */
function packageNames(path: string): string[] {
  const parts = path.replace(/\.v\d+$/, "").split("/");
  const last = parts.at(-1)!;
  const folders = /^v[2-9]\d*$|^v1\d+$/.test(last) && parts.length > 1 ? [last, parts.at(-2)!] : [last];
  return folders.flatMap((name) => [name, name.replace(/^go-|[-.]go$/g, ""), name.replace(/[-.]/g, "")]);
}

/** What the `index`th of `count` names gets: its own value, or a result of the one call. */
function valueAt(values: Expr[], index: number, count: number): Expr[] {
  if (values.length === count) return [values[index]!];
  return values.length === 1 ? [{ kind: "result", of: values[0]!, index }] : [];
}

/** The text of a Go string literal; null for escapes a path has no use for. */
function stringValue(literal: string): string | null {
  if (literal.startsWith("`")) return literal.slice(1, -1).replaceAll("\r", "");
  try {
    return JSON.parse(literal) as string;
  } catch {
    return null;
  }
}
