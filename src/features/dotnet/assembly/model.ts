/**
 * The Assembly view's tree (#8836): namespaces › types (nested types under their parent) ›
 * members, from what `ilspycmd` lists, and the editor input a .NET assembly opens as.
 */
import type { AssemblyMember, AssemblyType } from "@/bindings";
import type { EditorInput } from "@/workbench/contributions";

export const ASSEMBLY_KIND = "dotnetAssembly";

/** Files that may be .NET assemblies; the backend checks for a CLI header before claiming one. */
export const isAssemblyCandidate = (path: string) => /\.(dll|exe|winmd)$/i.test(path);

export const assemblyInput = (path: string): EditorInput => ({
  kind: ASSEMBLY_KIND,
  key: `${ASSEMBLY_KIND}:${path}`,
  path,
  data: {},
});

export type AssemblyNode =
  | { kind: "namespace"; key: string; name: string; children: AssemblyNode[] }
  | { kind: "type"; key: string; type: AssemblyType; label: string; nested: AssemblyNode[] }
  | { kind: "member"; key: string; typeName: string; member: AssemblyMember; label: string };

/** `Box`2` → `Box<T1, T2>`; `Box`1` → `Box<T>` (the parameter names aren't listed). */
export function typeLabel(segment: string): string {
  const [name, arity] = segment.split("`");
  const n = Number(arity);
  if (!arity || !Number.isInteger(n) || n < 1) return name!;
  return `${name}<${n === 1 ? "T" : Array.from({ length: n }, (_, i) => `T${i + 1}`).join(", ")}>`;
}

/** The namespace of a top-level metadata name (`Ns.Sub.Box`1` → `Ns.Sub`; global: ""). */
export function namespaceOf(name: string): string {
  const top = name.split("+")[0]!;
  const dot = top.lastIndexOf(".");
  return dot < 0 ? "" : top.slice(0, dot);
}

/** The global namespace's row, as ILSpy shows it. */
export const GLOBAL_NAMESPACE = "-";

// Kept between trees: `localeCompare` with options sets its rules up on every call.
let typeNameOrder: Intl.Collator | undefined;

export function buildTree(types: readonly AssemblyType[]): AssemblyNode[] {
  const namespaces = new Map<string, AssemblyNode & { kind: "namespace" }>();
  const byName = new Map<string, AssemblyNode & { kind: "type" }>();
  // Numeric, so `Action`2` comes before `Action`10`.
  const nameOrder = (typeNameOrder ??= new Intl.Collator(undefined, { numeric: true }));
  const sorted = [...types].sort((a, b) => nameOrder.compare(a.name, b.name));
  for (const type of sorted) {
    const segments = type.name.split("+");
    const own = segments[segments.length - 1]!;
    const label = typeLabel(segments.length > 1 ? own : own.slice(own.lastIndexOf(".") + 1));
    const node: AssemblyNode & { kind: "type" } = { kind: "type", key: `t:${type.name}`, type, label, nested: [] };
    byName.set(type.name, node);
    const parent = segments.length > 1 ? byName.get(segments.slice(0, -1).join("+")) : undefined;
    if (parent) {
      parent.nested.push(node);
      continue;
    }
    const ns = namespaceOf(type.name);
    let group = namespaces.get(ns);
    if (!group) {
      group = { kind: "namespace", key: `n:${ns}`, name: ns || GLOBAL_NAMESPACE, children: [] };
      namespaces.set(ns, group);
    }
    group.children.push(node);
  }
  return [...namespaces.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function memberNodes(typeName: string, members: readonly AssemblyMember[]): AssemblyNode[] {
  const own = typeName.split("+").pop()!;
  const ctorName = typeLabel(own.slice(own.lastIndexOf(".") + 1)).replace(/<.*$/, "");
  return members.map((member, i) => ({
    kind: "member",
    key: `m:${typeName}:${i}:${member.name}`,
    typeName,
    member,
    // C# code, not UI text: the static constructor reads as it is declared.
    label: member.kind === "constructor" ? (member.name === ".cctor" ? "static " + ctorName : ctorName) : member.name,
  }));
}

export function nodeIcon(node: AssemblyNode): string {
  if (node.kind === "namespace") return "symbol-namespace";
  if (node.kind === "member")
    return {
      field: "symbol-field",
      constructor: "symbol-constructor",
      method: "symbol-method",
      property: "symbol-property",
      event: "symbol-field",
    }[node.member.kind];
  // A forwarded type's kind is only known to the assembly it lives in.
  if (node.type.forwardedTo) return "symbol-type";
  switch (node.type.kind) {
    case "interface":
      return "symbol-interface";
    case "struct":
      return "symbol-struct";
    case "enum":
      return "symbol-enum";
    case "delegate":
      return "symbol-type";
    default:
      return "symbol-class";
  }
}
