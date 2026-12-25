/**
 * Structure › Show Inherited: members of each type's supertypes (LSP type
 * hierarchy + the supertypes' document symbols), minus the ones the type
 * itself or a nearer supertype declares.
 */
import { javaLanguage } from "@codemirror/lang-java";
import type { Text } from "@codemirror/state";
import { baseName, isUnplaced, outlineSignature, simpleTypeNames, typeOf } from "@/editor/navigation/structureNav";
import type { HierarchyItem, OutlineItem, Pos } from "@/platform/ipc";
import { isTypeKind } from "../common/open";

export interface InheritedMember {
  item: OutlineItem;
  /** File (or virtual document URI) declaring the member. */
  path: string;
  /** Name of the supertype declaring it. */
  owner: string;
  /** Kind of the supertype declaring it. */
  ownerKind?: OutlineItem["kind"];
  /** Where the supertype is declared, for navigating a Methods by Defining Type group. */
  ownerSelection?: Pos;
}

export interface InheritedDeps {
  supertypes: (path: string, pos: Pos) => Promise<HierarchyItem[]>;
  outline: (path: string) => Promise<OutlineItem[]>;
  recordComponents?: ReadonlyMap<string, readonly string[]>;
}

const SKIPPED = new Set(["constructor"]);

/** Key of a type in the current file: its identifier's position. */
export const typeKey = (item: OutlineItem) => `${item.selection_range.start.line}:${item.selection_range.start.col}`;

export function javaRecordComponents(source: Text): Map<string, string[]> {
  const records = new Map<string, string[]>();
  javaLanguage.parser.parse(source.toString()).iterate({
    enter(node) {
      if (node.name !== "RecordDeclaration") return;
      const name = node.node.getChild("Definition");
      const header = node.node.getChild("RecordHeader");
      if (!name || !header) return;
      const line = source.lineAt(name.from);
      const components = header.getChildren("RecordComponent").flatMap((component) => {
        const definition = component.getChild("Definition");
        return definition ? [source.sliceString(definition.from, definition.to)] : [];
      });
      records.set(`${line.number - 1}:${name.from - line.from}`, components);
    },
  });
  return records;
}

/** Every type declared in `items`, nested ones included. */
export function typesIn(items: readonly OutlineItem[], out: OutlineItem[] = []): OutlineItem[] {
  for (const i of items) {
    if (isTypeKind(i.kind)) out.push(i);
    typesIn(i.children ?? [], out);
  }
  return out;
}

/** The type declared at `at` in `outline` (matched by its identifier's line). */
function typeAt(outline: readonly OutlineItem[], at: Pos): OutlineItem | null {
  for (const i of outline) {
    if (isTypeKind(i.kind) && i.selection_range.start.line === at.line) return i;
    if (i.range.start.line <= at.line && at.line <= i.range.end.line) {
      const deeper = typeAt(i.children ?? [], at);
      if (deeper) return deeper;
    }
  }
  return null;
}

/**
 * Inherited members of `type` (declared in `path`), nearest supertypes first, up to `depth` levels.
 * With `bySignature` (Java), a method hides only one with the same signature (`eat()` leaves the
 * overload `eat(String)`) and a field never hides a method; otherwise any member hides by name,
 * as languages without overloading (Python) override by name whatever the parameters.
 */
export async function inheritedMembers(
  path: string,
  type: OutlineItem,
  deps: InheritedDeps,
  bySignature = false,
  depth = 6,
): Promise<InheritedMember[]> {
  // Signatures read from source text (java-analyzer, tree-sitter) keep the author's spacing, and
  // `T...` is `T[]` (`String...args` too).
  const varargs = (text: string) => text.replace(/\.\.\./g, "[] ");
  const key = (m: OutlineItem) =>
    bySignature && m.kind === "method"
      ? `m:${outlineSignature({ ...m, name: varargs(m.name), detail: m.detail && varargs(m.detail) }).replace(/\s+/g, "")}`
      : baseName(m.name);
  const own = new Set(type.children.map(key));
  const components = bySignature ? deps.recordComponents?.get(typeKey(type)) : undefined;
  const accessors = new Set(components?.map((name) => `m:${name}()`));
  const out: InheritedMember[] = [];
  const seen = new Set<string>();
  const outlines = new Map<string, Promise<OutlineItem[]>>();
  const outlineOf = (p: string) => {
    let o = outlines.get(p);
    if (!o) outlines.set(p, (o = deps.outline(p).catch(() => [] as OutlineItem[])));
    return o;
  };
  let level: Array<{ path: string; pos: Pos }> = [{ path, pos: type.selection_range.start }];
  for (let d = 0; d < depth && level.length; d++) {
    const next: Array<{ path: string; pos: Pos }> = [];
    // oxlint-disable-next-line no-await-in-loop -- levels are sequential; supertype queries within a level are parallel
    const supersLists = await Promise.all(
      level.map((t) => deps.supertypes(t.path, t.pos).catch(() => [] as HierarchyItem[])),
    );
    // Walk in level order so dedupe (`seen`) and nearest-declaration hiding (`own`) keep their meaning.
    const toOutline: HierarchyItem[] = [];
    for (const supers of supersLists) {
      for (const s of supers) {
        const key = `${s.path}:${s.selectionRange.start.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        next.push({ path: s.path, pos: s.selectionRange.start });
        toOutline.push(s);
      }
    }
    // oxlint-disable-next-line no-await-in-loop -- levels are sequential; outlines within a level are parallel
    const outlineLists = await Promise.all(toOutline.map((s) => outlineOf(s.path)));
    toOutline.forEach((s, i) => {
      const decl = isUnplaced(s) ? typeOf(outlineLists[i]!, s) : typeAt(outlineLists[i]!, s.selectionRange.start);
      // Overloads within one supertype all show; a nearer declaration hides farther ones.
      const declared: string[] = [];
      const fromInterface = decl?.kind === "interface";
      for (const m of decl?.children ?? []) {
        const k = key(m);
        const simple = isUnplaced(s) ? key({ ...m, name: simpleTypeNames(m.name) }) : k;
        const overridden = own.has(k) || own.has(simple);
        if (SKIPPED.has(m.kind) || isTypeKind(m.kind) || overridden || (fromInterface && accessors.has(k))) continue;
        declared.push(k, simple);
        out.push({
          item: m,
          path: s.path,
          owner: baseName(s.name),
          ownerKind: decl?.kind,
          ownerSelection: decl?.selection_range.start,
        });
      }
      declared.forEach((n) => own.add(n));
    });
    level = next;
  }
  return out;
}
