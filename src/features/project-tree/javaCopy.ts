// IDEA's Copy Class: a copied `.java` file under a new name declares its type under that name,
// and the copy's own references to the type (constructors, `Foo.this`, `new Foo()`) follow it.
import { javaLanguage } from "@codemirror/lang-java";
import type { SyntaxNode } from "@lezer/common";
import { call, commands } from "@/platform/ipc";
import { nameOf, splitExtension } from "./paths";

const JAVA_IDENTIFIER = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;

const TYPE_DECLARATIONS = new Set([
  "ClassDeclaration",
  "InterfaceDeclaration",
  "EnumDeclaration",
  "RecordDeclaration",
  "AnnotationTypeDeclaration",
]);

export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

/** The type a copy named `to` renames, or null when the copy is not a Java type under a new name. */
export function copiedJavaType(from: string, to: string): { oldName: string; newName: string } | null {
  const [oldName, oldExt] = splitExtension(from);
  const [newName, newExt] = splitExtension(to);
  if (oldExt !== ".java" || newExt !== ".java" || oldName === newName) return null;
  return JAVA_IDENTIFIER.test(oldName) && JAVA_IDENTIFIER.test(newName) ? { oldName, newName } : null;
}

const CONSTRUCTORS = new Set(["ConstructorDeclaration", "CompactConstructorDeclaration"]);

const ANNOTATIONS = new Set(["Annotation", "MarkerAnnotation"]);

/** Whether `node` names the type its parent declares or constructs. */
function isTypeDefinition(node: SyntaxNode): boolean {
  const parent = node.parent?.name ?? "";
  // The grammar has the name of an `@interface` as a plain identifier.
  if (node.name === "Identifier") return parent === "AnnotationTypeDeclaration";
  return node.name === "Definition" && (TYPE_DECLARATIONS.has(parent) || CONSTRUCTORS.has(parent));
}

/** Whether `node` is the type name of an annotation: `Foo` in `@Foo` and `@its.package.Foo`. */
function isAnnotationName(node: SyntaxNode): boolean {
  const name = node.parent?.name === "ScopedIdentifier" && !node.nextSibling ? node.parent : node;
  return ANNOTATIONS.has(name.parent?.name ?? "");
}

const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|\/\/.*|\s+/g, "");

/** The sibling before `node`, past annotations, comments and type arguments. */
function previous(node: SyntaxNode): SyntaxNode | null {
  let prev = node.prevSibling;
  while (prev && /Annotation|Comment|TypeArguments/.test(prev.name)) prev = prev.prevSibling;
  return prev;
}

/** The token after `node`, past comments. */
function following(node: SyntaxNode): SyntaxNode | null {
  let next: SyntaxNode | null = node;
  do {
    while (next && !next.nextSibling) next = next.parent;
    next = next?.nextSibling ?? null;
  } while (next && /Comment/.test(next.name));
  return next;
}

/** Whether the name at `node` can mean the file's own type: `Foo` unless `hidden`, or `its.package.Foo`, not `other.Foo`. */
function namesOwnType(node: SyntaxNode, text: string, packageName: string, hidden: boolean): boolean {
  const before = previous(node);
  if (before?.name === ".") {
    const qualifier = previous(before);
    return !!qualifier && code(text.slice(qualifier.from, qualifier.to)) === packageName;
  }
  if (hidden) return false;
  // `outer.new Foo()` creates a member class of `outer`.
  const created = node.parent?.name === "GenericType" ? previous(node.parent) : before;
  if (created?.name === "new" && previous(created)?.name === ".") return false;
  // A package or an import starts with a package.
  let root = node.parent;
  while (root?.name === "ScopedIdentifier") root = root.parent;
  return root?.name !== "PackageDeclaration" && root?.name !== "ImportDeclaration";
}

/** The definition of the type `name` declared directly in `body`. */
function typeDefinition(body: SyntaxNode, text: string, name: string): SyntaxNode | null | undefined {
  return [...TYPE_DECLARATIONS]
    .flatMap((type) => body.getChildren(type))
    .map((d) => d.getChild("Definition") ?? d.getChild("Identifier"))
    .find((d) => d && text.slice(d.from, d.to) === name);
}

/** Where in `node` a member or local type `name` hides the top-level one: a local type only from its declaration on. */
function hiddenRange(node: SyntaxNode, text: string, name: string): { from: number; to: number } | null {
  if (node.name === "Block" || node.name === "ConstructorBody") {
    const local = typeDefinition(node, text, name);
    return local ? { from: local.from, to: node.to } : null;
  }
  if (node.name === "RecordDeclaration") {
    // A record's members are in scope in its header too.
    const body = node.getChild("RecordBody");
    const header = node.getChild("RecordHeader") ?? body;
    return body && header && typeDefinition(body, text, name) ? { from: header.from, to: body.to } : null;
  }
  if (!node.name.endsWith("Body")) return null;
  const members = node.getChild("EnumBodyDeclarations") ?? node;
  return typeDefinition(members, text, name) ? { from: node.from, to: node.to } : null;
}

/**
 * Renames the top-level type `oldName` to `newName` in `text`: its declaration, constructors and
 * references, but not strings, comments, or members and types of other packages that happen to share
 * the name. Empty when the file declares no top-level type of that name.
 */
export function renameJavaTypeEdits(text: string, oldName: string, newName: string): TextEdit[] {
  const tree = javaLanguage.parser.parse(text);
  if (!typeDefinition(tree.topNode, text, oldName)) return [];
  const packageNode = tree.topNode.getChild("PackageDeclaration");
  const packageId = packageNode?.getChild("ScopedIdentifier") ?? packageNode?.getChild("Identifier");
  const packageName = packageId ? code(text.slice(packageId.from, packageId.to)) : "";
  const hidden: { from: number; to: number }[] = [];
  const edits: TextEdit[] = [];
  tree.iterate({
    enter(ref) {
      const range = hiddenRange(ref.node, text, oldName);
      if (range) hidden.push(range);
      if (ref.to - ref.from !== oldName.length || text.slice(ref.from, ref.to) !== oldName) return;
      const node = ref.node;
      const renamed =
        ref.name === "TypeName" ||
        isTypeDefinition(node) ||
        // `@Foo`, or a qualifier: `Foo.CONSTANT`, `Foo.this`, `Foo.of()`.
        (ref.name === "Identifier" && (isAnnotationName(node) || /^(\.|::)$/.test(following(node)?.name ?? "")));
      if (!renamed) return;
      const isHidden = hidden.some((h) => ref.from >= h.from && ref.to <= h.to);
      if (namesOwnType(node, text, packageName, isHidden)) edits.push({ from: ref.from, to: ref.to, insert: newName });
    },
  });
  return edits;
}

/** After copying `source` to `copy`, renames the copied type to the copy's name. */
export async function renameCopiedJavaType(source: string, copy: string): Promise<void> {
  const names = copiedJavaType(nameOf(source), nameOf(copy));
  if (!names) return;
  const info = await call(commands.docOpen(copy));
  try {
    const edits = renameJavaTypeEdits(info.text, names.oldName, names.newName);
    if (!edits.length) return;
    await call(commands.docEdit(info.id, info.version, { changes: edits }));
    await call(commands.docSave(info.id));
  } finally {
    void commands.docClose(info.id);
  }
}
