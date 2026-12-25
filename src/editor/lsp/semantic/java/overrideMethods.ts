/** Java servers can provide a type hierarchy without an Override Methods code action. */
import { javaLanguage } from "@codemirror/lang-java";
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { placeItem } from "@/editor/navigation/structureNav";
import { commands, isCancelled, nextRequestId, type HierarchyItem, type Pos } from "@/platform/ipc";
import { virtualName, virtualParent } from "@/platform/virtualDocs";
import { readFileLines, readManyFileLines, withDocument } from "../../files";
import { packageOf } from "../../jvmImports";
import { docOf, lspRequest, reportLspError } from "../../lsp";
import { chooseMembers, type ChooserMember } from "../../memberChooser";
import { offsetToPos, posToOffset } from "../../positions";

interface JavaType {
  doc: Text;
  body: SyntaxNode;
  name: string;
  pos: Pos;
  pkg: string;
  isInterface: boolean;
  imports: Map<string, string>;
  bindings: Map<string, string>;
}

function text(doc: Text, node: SyntaxNode | null) {
  return node ? doc.sliceString(node.from, node.to) : "";
}

function typeAt(doc: Text, tree: Tree, offset: number): JavaType | null {
  let node: SyntaxNode | null = tree.resolve(offset, 1);
  if (node.name === "Program") node = tree.resolve(offset, -1);
  while (node && node.name !== "InterfaceDeclaration" && node.name !== "ClassDeclaration") {
    if (node.name === "ClassBody" && node.parent?.name !== "ClassDeclaration") return null;
    node = node.parent;
  }
  if (!node) return null;
  const isInterface = node.name === "InterfaceDeclaration";
  const body = node.getChild(isInterface ? "InterfaceBody" : "ClassBody");
  const name = node.getChild("Definition");
  if (!body || !name) return null;
  const pkg = text(doc, tree.topNode.getChild("PackageDeclaration")).replace(/^package\s+|;$/g, "");
  const imports = new Map<string, string>();
  for (const entry of tree.topNode.getChildren("ImportDeclaration")) {
    if (entry.getChild("static") || entry.getChild("Asterisk")) continue;
    const path = text(doc, entry.getChild("ScopedIdentifier"));
    imports.set(path.slice(path.lastIndexOf(".") + 1), path);
  }
  return {
    doc,
    body,
    name: text(doc, name),
    pos: offsetToPos(doc, name.from),
    pkg,
    isInterface,
    imports,
    bindings: new Map(),
  };
}

const typeParameters = (node: SyntaxNode) => node.getChild("TypeParameters")?.getChildren("TypeParameter") ?? [];

/** Same-package and wildcard imports have no explicit name to copy. Resolve each simple name once per file. */
async function resolveSignatureTypes(type: JavaType, document: string | number) {
  if (type.pkg === "java.lang" && type.name === "Object") return;
  const { doc, imports } = type;
  const names = new Map<string, Pos>();
  const parameters = typeParameters(type.body.parent!).map((p) => text(doc, p.getChild("Definition")));
  for (const method of methods(type, true)) {
    const mods = method.getChild("Modifiers");
    if (mods?.getChild("private") || mods?.getChild("static")) continue;
    const local = typeParameters(method).map((p) => text(doc, p.getChild("Definition")));
    method.cursor().iterate((node) => {
      if (node.name === "Block" || node.name === "ConstructorBody" || node.name === "Modifiers") return false;
      if (node.name !== "TypeName" || node.node.parent?.name === "ScopedTypeName") return;
      const name = text(doc, node.node);
      if (imports.has(name) || names.has(name) || parameters.includes(name) || local.includes(name)) return;
      names.set(name, offsetToPos(doc, node.from));
    });
  }
  if (!names.size) return;
  try {
    const query = (id: number) =>
      lspRequest(() => commands.lspGotos(nextRequestId(), id, "definition", [...names.values()]));
    const definitions = await (typeof document === "number" ? query(document) : withDocument(document, query));
    const paths = new Map<string, string>();
    [...names.keys()].forEach((name, index) => {
      const locations = definitions[index];
      if (locations?.length !== 1) return;
      const file = locations[0]!.path;
      // A nested type in an enclosing class's file isn't a top-level type in its package.
      const leaf = file.startsWith("jdt:") ? virtualName(file) : (file.split(/[\\/]/).pop() ?? "");
      if (leaf === `${name}.java` || leaf === `${name}.class`) paths.set(name, file);
    });
    const sources = await readManyFileLines([...paths.values()].filter((p): p is string => !p.startsWith("jdt:")));
    for (const [name, file] of paths) {
      const leaf = file.startsWith("jdt:") ? virtualName(file) : (file.split(/[\\/]/).pop() ?? "");
      const pkg = file.startsWith("jdt:")
        ? virtualName(virtualParent(file))
        : packageOf(sources.get(file)?.join("\n") ?? "");
      if ((leaf === `${name}.java` || leaf === `${name}.class`) && pkg && pkg !== "java.lang")
        imports.set(name, `${pkg}.${name}`);
    }
  } catch (e) {
    if (isCancelled(e)) throw e;
  }
}

/** Carry type arguments through each edge, e.g. Child extends Mid<String>, Mid<T> extends Base<List<T>>. */
function bindParent(parent: JavaType, child: JavaType, target: JavaType): string {
  const decl = child.body.parent!;
  const interfaces = decl.getChild(child.isInterface ? "ExtendsInterfaces" : "SuperInterfaces");
  const clause = parent.isInterface ? interfaces?.getChild("InterfaceTypeList") : decl.getChild("Superclass");
  const ref = clause
    ?.getChildren("Type")
    .find((n) => text(child.doc, n).split("<")[0]!.split(".").at(-1) === parent.name);
  if (!ref) return parent.name;
  const args = ref.getChild("TypeArguments")?.getChildren("Type") ?? [];
  typeParameters(parent.body.parent!).forEach((param, i) => {
    const name = text(parent.doc, param.getChild("Definition"));
    const bound = param.getChild("TypeBound")?.getChild("Type");
    const value = args[i] ? renderType(child, target, args[i]) : bound ? renderType(parent, target, bound) : "Object";
    parent.bindings.set(name, value);
  });
  return text(child.doc, ref).split("<")[0]!;
}

const IDENTIFIER = /[\p{L}_$][\p{L}\p{N}_$]*/gu;

/** Keep imported types usable when the declaring file and the destination have different imports. */
function renderType(owner: JavaType, target: JavaType, node: SyntaxNode, local?: ReadonlyMap<string, string>) {
  return text(owner.doc, node).replace(IDENTIFIER, (word, index: number, source: string) => {
    if (local?.has(word) || source[index - 1] === ".") return word;
    const path = owner.imports.get(word);
    return owner.bindings.get(word) ?? (path && target.imports.get(word) !== path ? path : word);
  });
}

/** Compare parameter types in the target's scope, without depending on the names of method type variables. */
function parameterKey(type: string, target: JavaType, local: ReadonlyMap<string, string>) {
  return type
    .replace(/\.\.\.$/, "[]")
    .replace(IDENTIFIER, (word, index: number, source: string) => {
      if (source[index - 1] === ".") return word;
      return local.get(word) ?? target.imports.get(word) ?? word;
    })
    .replace(/\bjava\.lang\.|\s/g, "");
}

interface Base {
  type: JavaType;
  path: string;
  /** All the types in this hierarchy that directly extend or implement this one. */
  children: Base[];
  /** Default methods must be qualified by a direct superinterface, even when declared further up. */
  receiver: string;
}

async function readBase(item: HierarchyItem, children: Base[], target: JavaType): Promise<Base | null> {
  const path = item.uri ?? item.path;
  const lines = await readFileLines(path);
  if (!lines) return null;
  const doc = Text.of(lines);
  const placed = await placeItem(item, (p) => withDocument(p, (doc) => lspRequest(() => commands.docOutline(doc))));
  const type = typeAt(doc, javaLanguage.parser.parse(doc.toString()), posToOffset(doc, placed.selectionRange.start));
  if (!type) return null;
  await resolveSignatureTypes(type, path);
  const name = bindParent(type, children[0]!.type, target);
  return { type, path, children, receiver: type.isInterface ? `${name}.super` : "super" };
}

async function bases(root: JavaType, path: string, id: number): Promise<Base[]> {
  const found: Base[] = [];
  const seen = new Map<string, Base[]>();
  let level: Base[] = [{ type: root, path, receiver: "super", children: [] }];
  while (level.length) {
    // oxlint-disable-next-line no-await-in-loop -- a level supplies the documents for the next
    const parents = await Promise.all(
      level.map(async (child) => {
        const { type } = child;
        if (type.isInterface && !type.body.parent!.getChild("ExtendsInterfaces")) return [];
        if (type.pkg === "java.lang" && type.name === "Object") return [];
        const query = (doc: number) =>
          lspRequest(() => commands.lspTypeHierarchy(nextRequestId(), doc, type.pos, "incoming"));
        try {
          return child.path === path ? await query(id) : await withDocument(child.path, query);
        } catch (e) {
          if (type === root || isCancelled(e)) throw e;
          return [];
        }
      }),
    );
    const pending: Promise<Base | null>[] = [];
    parents.forEach((items, i) => {
      for (const item of items) {
        const { line, col } = item.selectionRange.start;
        const key = `${item.uri ?? item.path}:${line}:${col}:${item.name}`;
        const children = seen.get(key);
        if (children) children.push(level[i]!);
        else {
          const first = [level[i]!];
          seen.set(key, first);
          pending.push(readBase(item, first, root));
        }
      }
    });
    // oxlint-disable-next-line no-await-in-loop -- process closer declarations before inherited ones
    level = (await Promise.all(pending)).filter((base) => base !== null);
    found.push(...level);
  }
  // In `extends A, B` where B extends A, B's declarations win and only B.super is legal.
  const ordered: Base[] = [];
  const visited = new Set<Base>();
  function visit(base: Base) {
    if (visited.has(base)) return;
    visited.add(base);
    for (const child of base.children) {
      if (child.type === root) continue;
      visit(child);
      base.receiver = child.receiver;
    }
    ordered.push(base);
  }
  found.forEach(visit);
  // A class method (including a final one) takes precedence over an interface declaration.
  return ordered.sort((a, b) => Number(a.type.isInterface) - Number(b.type.isInterface));
}

function signature(owner: JavaType, target: JavaType, method: SyntaxNode) {
  const constructor = method.name === "ConstructorDeclaration";
  const name = method.getChild("Definition");
  const params = method.getChild("FormalParameters");
  if (!name || !params) return null;
  const local = new Map<string, string>();
  const render = (node: SyntaxNode) => renderType(owner, target, node, local);
  for (const param of typeParameters(method)) {
    const bound = param.getChild("TypeBound")?.getChild("Type");
    local.set(text(owner.doc, param.getChild("Definition")), bound ? render(bound) : "Object");
  }
  const parameters: string[] = [];
  const types: string[] = [];
  const args: string[] = [];
  for (const param of [...params.getChildren("FormalParameter"), ...params.getChildren("SpreadParameter")]) {
    const variable = param.getChild("VariableDeclarator") ?? param;
    const id = variable.getChild("Definition");
    const type = param.getChild("Type");
    if (!id || !type) return null;
    const dimensions = param.getChildren("Dimension").map(render).join("");
    const parameter = render(type) + dimensions + (param.name === "SpreadParameter" ? "..." : "");
    const arg = text(owner.doc, id);
    parameters.push(`${parameter} ${arg}`);
    args.push(arg);
    types.push(parameterKey(parameter, target, local));
  }
  const label = constructor ? owner.name : text(owner.doc, name);
  const key = `${constructor ? "<init>" : label}(${types.join(",")})`;
  const returnType = method.getChild("Type");
  if (!constructor && !returnType) return null;
  const result = returnType ? render(returnType) + method.getChildren("Dimension").map(render).join("") : "";
  const generics = method.getChild("TypeParameters");
  const throws = method.getChild("Throws");
  const header = [
    generics && render(generics),
    result,
    `${constructor ? target.name : label}(${parameters.join(", ")})`,
  ]
    .filter(Boolean)
    .join(" ");
  const detail = `(${parameters.join(", ")})${result ? `: ${result}` : ""}`;
  const exceptions = throws ? " " + render(throws) : "";
  return { constructor, label, key, result, returnType, args: args.join(", "), header, exceptions, detail };
}

interface Candidate {
  base: Base;
  sig: NonNullable<ReturnType<typeof signature>>;
  abstract: boolean;
  protected: boolean;
}

interface Choice {
  member: ChooserMember;
  lines: string[];
}

function methods(type: JavaType, constructors: boolean) {
  const declarations = type.body.getChildren("MethodDeclaration");
  return constructors ? [...type.body.getChildren("ConstructorDeclaration"), ...declarations] : declarations;
}

function candidates(target: JavaType, inherited: Base[]) {
  const taken = new Set<string>();
  const result = new Map<string, Candidate[]>();
  for (const method of methods(target, true)) {
    const sig = signature(target, target, method);
    if (sig) taken.add(sig.key);
  }
  for (const base of inherited) {
    const { type, children } = base;
    const group = type.pkg ? `${type.pkg}.${type.name}` : type.name;
    const constructors = !type.isInterface && children[0]?.type === target && group !== "java.lang.Object";
    for (const method of methods(type, constructors)) {
      const mods = method.getChild("Modifiers");
      if (mods?.getChild("private") || mods?.getChild("static")) continue;
      const visible = type.isInterface || mods?.getChild("public") || mods?.getChild("protected");
      if (!visible && type.pkg !== target.pkg) continue;
      const sig = signature(type, target, method);
      if (!sig || taken.has(sig.key)) continue;
      // IDEA leaves Object's deprecated finalizer out of the chooser.
      if (mods?.getChild("final") || (group === "java.lang.Object" && sig.key === "finalize()")) {
        taken.add(sig.key);
        continue;
      }
      const abstract = type.isInterface ? !mods?.getChild("default") : !!mods?.getChild("abstract");
      const candidate = { base, sig, abstract, protected: !!mods?.getChild("protected") };
      const existing = result.get(sig.key);
      if (!existing) result.set(sig.key, [candidate]);
      else if (abstract && existing[0]!.abstract && existing[0]!.base.type.isInterface) existing.push(candidate);
    }
  }
  return [...result.values()];
}

/** Unrelated interfaces may declare the same method with covariant returns. */
async function declaration(group: Candidate[]): Promise<Candidate> {
  const first = group[0]!;
  if (group.every(({ sig }) => sig.result === first.sig.result)) return first;
  const parents = await Promise.all(
    group.map(async ({ base, sig }) => {
      const pos = offsetToPos(base.type.doc, sig.returnType!.from);
      try {
        return await withDocument(base.path, (doc) =>
          lspRequest(() => commands.lspTypeHierarchy(nextRequestId(), doc, pos, "incoming")),
        );
      } catch (e) {
        if (isCancelled(e)) throw e;
        return [];
      }
    }),
  );
  const simpleName = (name: string) => name.split("<")[0]!.split(".").at(-1)!;
  const wider = new Set(parents.flat().map((item) => simpleName(item.name)));
  return group.find(({ sig }) => !wider.has(simpleName(sig.result))) ?? first;
}

async function choice(target: JavaType, group: Candidate[], unit: string): Promise<Choice> {
  const { base, sig, abstract, protected: isProtected } = await declaration(group);
  const { type, receiver } = base;
  const member: ChooserMember = {
    id: sig.key,
    label: sig.label,
    detail: sig.detail,
    group: type.pkg ? `${type.pkg}.${type.name}` : type.name,
    groupIcon: type.isInterface ? "interface" : "class",
    icon: sig.constructor ? "symbol-constructor" : abstract ? "gutter-implemented" : "gutter-overridden",
  };
  const lines = sig.constructor ? [] : ["@Override"];
  // An abstract stub can omit checked exceptions when the declarations disagree.
  const header = sig.header + (group.every((c) => c.sig.exceptions === sig.exceptions) ? sig.exceptions : "");
  if (target.isInterface && abstract) {
    lines.push(`${header};`);
  } else {
    const access = target.isInterface ? "default" : isProtected ? "protected" : "public";
    const call = sig.constructor ? "super" : `${receiver}.${sig.label}`;
    const prefix = sig.result && sig.result !== "void" ? "return " : "";
    const body = abstract ? "throw new UnsupportedOperationException();" : `${prefix}${call}(${sig.args});`;
    lines.push(`${access} ${header} {`, unit + body, "}");
  }
  return { member, lines };
}

/** A blank line between members is an insertion point. From inside a method, append to its declaring type. */
function insert(view: EditorView, target: JavaType, caret: number, selected: Choice[], unit: string) {
  const { body, doc } = target;
  const line = doc.lineAt(caret);
  const atCaret =
    !line.text.trim() &&
    line.from > body.from &&
    line.to < body.to &&
    (body.childAfter(caret)?.from ?? body.to) >= caret;
  const outer = doc.lineAt(body.parent!.from).text.match(/^\s*/)![0];
  const indent = outer + unit;
  const code = selected.map(({ lines }) => lines.map((line) => indent + line).join("\n")).join("\n\n");
  const to = atCaret ? line.to : body.getChild("}")!.from;
  const before = doc.sliceString(body.from + 1, atCaret ? line.from : to).trimEnd();
  const from = body.from + 1 + before.length;
  const prefix = before ? "\n\n" : "\n";
  const suffix = atCaret ? "" : "\n" + outer;
  view.dispatch({
    changes: { from, to, insert: prefix + code + suffix },
    selection: { anchor: from + prefix.length + indent.length },
    userEvent: "input.complete",
    scrollIntoView: true,
  });
}

export async function overrideJavaMethods(view: EditorView): Promise<boolean> {
  const file = docOf(view);
  const { state } = view;
  if (!file || file.readOnly || state.readOnly) return false;
  const caret = state.selection.main.head;
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const target = typeAt(state.doc, tree, caret);
  if (!target?.body.getChild("}")) return false;
  const unit = state.facet(indentUnit);
  let options: Choice[];
  try {
    const inherited = await bases(target, file.path, file.doc);
    if (inherited.length) await resolveSignatureTypes(target, file.doc);
    if (view.state.doc !== state.doc) return true;
    options = await Promise.all(candidates(target, inherited).map((group) => choice(target, group, unit)));
  } catch (e) {
    reportLspError(view, e, true);
    return true;
  }
  if (view.state.doc !== state.doc) return true;
  if (!options.length) return false;
  const ids = await chooseMembers(view, { title: "Select Methods to Override", members: options.map((c) => c.member) });
  if (ids?.length && view.state.doc === state.doc && !view.state.readOnly) {
    insert(
      view,
      target,
      caret,
      options.filter((c) => ids.includes(c.member.id)),
      unit,
    );
  }
  return true;
}
