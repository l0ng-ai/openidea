/**
 * Outline-based navigation: Next / Previous Method (⌃⇧↓ / ⌃⇧↑) and Super
 * Method (⌘U). The outline is the language server's document symbols, or
 * tree-sitter's without a server (`doc_outline`).
 */
import {
  isCancelled,
  type HierarchyItem,
  type Location,
  type OutlineItem,
  type Pos,
  type SymbolKind,
} from "@/platform/ipc";

const METHODS = new Set<SymbolKind>(["function", "method", "constructor"]);
const TYPES = new Set<SymbolKind>(["class", "interface", "struct", "enum", "trait", "module", "namespace"]);

const before = (a: Pos, b: Pos) => a.line < b.line || (a.line === b.line && a.col <= b.col);
const inside = (i: OutlineItem, p: Pos) => before(i.range.start, p) && before(p, i.range.end);

/** Navigation stops of Next / Previous Method: methods and types, in document order. */
export function methodStops(outline: readonly OutlineItem[]): Pos[] {
  const out: Pos[] = [];
  const walk = (items: readonly OutlineItem[]) => {
    for (const i of items) {
      if (METHODS.has(i.kind) || TYPES.has(i.kind)) out.push(i.selection_range.start);
      walk(i.children);
    }
  };
  walk(outline);
  const key = (p: Pos) => p.line * 1e6 + p.col;
  return [...new Map(out.map((p) => [key(p), p])).values()].sort((a, b) => key(a) - key(b));
}

/** The next (dir 1) / previous (-1) stop from `caret`, comparing by line like IDEA. */
export function methodStop(outline: readonly OutlineItem[], caret: Pos, dir: 1 | -1): Pos | null {
  const stops = methodStops(outline);
  if (dir === 1) return stops.find((p) => p.line > caret.line) ?? null;
  for (let i = stops.length - 1; i >= 0; i--) {
    const p = stops[i]!;
    if (p.line < caret.line || (p.line === caret.line && p.col < caret.col)) return p;
  }
  return null;
}

/** The outermost type around `caret`, looking through namespaces and packages (C#, Kotlin scripts). */
export function topLevelTypeAt(outline: readonly OutlineItem[], caret: Pos): OutlineItem | null {
  let level: readonly OutlineItem[] = outline;
  for (;;) {
    const hit = level.find((i) => inside(i, caret));
    if (!hit) return null;
    if (hit.kind !== "namespace" && hit.kind !== "package") return TYPES.has(hit.kind) ? hit : null;
    level = hit.children;
  }
}

export interface CaretMember {
  /** Innermost method at the caret. */
  method: OutlineItem | null;
  /** Innermost type around the caret (around `method` when there is one). */
  type: OutlineItem | null;
}

export function memberAt(outline: readonly OutlineItem[], caret: Pos): CaretMember {
  let method: OutlineItem | null = null;
  let type: OutlineItem | null = null;
  let level: readonly OutlineItem[] = outline;
  for (;;) {
    const hit = level.find((i) => inside(i, caret));
    if (!hit) break;
    if (METHODS.has(hit.kind)) method = hit;
    else if (TYPES.has(hit.kind) && !method) type = hit;
    level = hit.children;
  }
  return { method, type };
}

/** `beta(int)` (jdtls) and `beta` name the same method. */
export const baseName = (name: string) => name.replace(/\s*[(<].*$/, "");

/** The text between a signature's parentheses, respecting nested `()`, `<>` and `[]`. */
function parameterText(text: string): string | null {
  const open = text.indexOf("(");
  if (open < 0) return null;
  let depth = 0;
  let angle = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === "<") angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (angle > 0) continue;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  return null;
}

/** A parameter without its name (`String s` → `String`, `String args[]` → `String[]`). */
function parameterType(parameter: string): string {
  let text = parameter.replace(/\s+/g, " ").trim();
  if (!text) return "";
  // Modifiers and type annotations are not part of the type.
  text = text.replace(/^(?:(?:final|@[\w.]+(?:\([^)]*\))?)\s+)+/, "").trim();
  // The last space outside `<...>`, `(...)` and `[...]` separates the type from the parameter name.
  let angle = 0;
  let brackets = 0;
  let space = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "<") angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (c === "[") brackets++;
    else if (c === "]" && brackets > 0) brackets--;
    else if (c === " " && angle === 0 && brackets === 0) space = i;
  }
  if (space < 0) return text;
  const type = text.slice(0, space).trim();
  const name = text.slice(space + 1);
  const dims = /^[\p{L}_$][\p{L}\p{N}_$]*((?:\[\])+)$/u.exec(name)?.[1];
  if (dims) return type + dims;
  return /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name) ? type : text;
}

/** The parameter types of `text`, or null when it names no parameters. */
function parameterTypes(text: string): string[] | null {
  const raw = parameterText(text);
  if (raw === null) return null;
  const types: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= raw.length; i++) {
    const c = raw[i];
    if (i === raw.length || (c === "," && depth === 0)) {
      const type = parameterType(raw.slice(start, i));
      if (type) types.push(type);
      start = i + 1;
    } else if (c === "<" || c === "(" || c === "[") depth++;
    else if ((c === ">" || c === ")" || c === "]") && depth > 0) depth--;
  }
  return types;
}

/** How many parameters `signature` names; null when it names none. */
const parameterCount = (signature: string): number | null => parameterTypes(signature)?.length ?? null;

/**
 * The signature a server names a method with. jdtls writes it in the name (`eat(String)`,
 * `eat(String) : void`); java-analyzer writes a bare name and puts the parameters in `detail`
 * (`eat` + `(String s): void`). Parameter names are dropped, so both forms compare equal.
 */
export function methodSignature(name: string, detail?: string | null): string {
  const direct = parameterTypes(name);
  if (direct) return `${baseName(name)}(${direct.join(", ")})`;
  const fromDetail = detail?.trim().startsWith("(") ? parameterTypes(detail) : null;
  if (fromDetail) return `${baseName(name)}(${fromDetail.join(", ")})`;
  // No parameter list anywhere: the bare name, without a return type some servers append.
  return name.replace(/\s*:.*$/, "").trim();
}

/** The signature of an outline method, from its `name` and the `detail` its server sends. */
export const outlineSignature = (item: OutlineItem): string => methodSignature(item.name, item.detail);

/**
 * Whether the server names `item` but not its place: for a class it decompiles, jdtls answers a
 * hierarchy with an empty range at the start of the file.
 */
export function isUnplaced(item: HierarchyItem): boolean {
  const { start, end } = item.selectionRange;
  return item.path.startsWith("jdt:") && !start.line && !start.col && !end.line && !end.col;
}

/**
 * The type jdtls names in `item` (`Outer$Inner`, or `p.Outer$Inner` as a method's detail), or null
 * when the outline lacks it. Its URI can be that of another class of the same source, open in a
 * tab; only a local class's own file lists it.
 */
function typeNamed(outline: readonly OutlineItem[], item: HierarchyItem): OutlineItem | null {
  const asked = METHODS.has(item.kind) ? item.detail?.split(".").pop() : baseName(item.name);
  const types: OutlineItem[] = [];
  const collect = (items: readonly OutlineItem[]) => {
    for (const i of items) {
      // jdtls reports an annotation type as a property.
      if (TYPES.has(i.kind) || i.kind === "property") types.push(i);
      collect(i.children);
    }
  };
  collect(outline);
  // By extent: jdtls lists the nested types of a decompiled class beside it, not below it.
  const binaryName = (type: OutlineItem) =>
    types
      .filter((t) => inside(t, type.selection_range.start))
      .map((t) => baseName(t.name))
      .join("$");
  return types.find((t) => binaryName(t) === asked) ?? null;
}

/** The outline node of the type declared at `item` (found by position, or by name when the server gives none). */
export function typeOf(outline: readonly OutlineItem[], item: HierarchyItem): OutlineItem | null {
  if (isUnplaced(item)) return typeNamed(outline, item);
  const at = item.selectionRange.start;
  const find = (items: readonly OutlineItem[]): OutlineItem | null => {
    for (const i of items) {
      if (TYPES.has(i.kind) && i.selection_range.start.line === at.line) return i;
      const deeper = inside(i, at) ? find(i.children) : null;
      if (deeper) return deeper;
    }
    return null;
  };
  return find(outline);
}

/** `signature` with the simple names of its types: a decompiled class has `put(Map.Entry)` where the server names `put(Entry)`. */
export const simpleTypeNames = (signature: string) => signature.replace(/[\p{L}\p{N}_$]+\.(?!\.)/gu, "");

/** Those of `methods`, declared by the type at `item`, with the signature `name`. */
function withSignature(methods: OutlineItem[], item: HierarchyItem, name: string): OutlineItem[] {
  const asked = methodSignature(name);
  const exact = methods.filter((m) => outlineSignature(m) === asked);
  if (exact.length || !isUnplaced(item)) return exact;
  // A decompiled class also has `Map<K,V>` where the server names `Map<K, V>`.
  const loose = (signature: string) => simpleTypeNames(signature).replace(/\s+/g, "");
  return methods.filter((m) => loose(outlineSignature(m)) === loose(asked));
}

/**
 * Methods named `name` directly inside the type declared at `item`: the
 * overload with the same signature when the server names them with one
 * (`eat(String)` in the name, or `eat` + `(String s): void` in `detail`).
 */
export function methodsInType(outline: readonly OutlineItem[], item: HierarchyItem, name: string): OutlineItem[] {
  const type = typeOf(outline, item);
  const bare = baseName(name);
  const named = type ? type.children.filter((c) => METHODS.has(c.kind) && baseName(c.name) === bare) : [];
  const exact = withSignature(named, item, name);
  if (exact.length) return exact;
  // Another parameter count is another method: `notify(ServerMetaInfo)` does not override
  // `Object.notify()` (java-analyzer names both `notify` and puts the parameters in `detail`).
  // Overloads with the same count stay, as a generic base `save(T)` may still be what `save(Order)` overrides.
  const count = parameterCount(methodSignature(name));
  if (count === null) return named;
  return named.filter((c) => {
    const other = parameterCount(outlineSignature(c));
    return other === null || other === count;
  });
}

/** `outline`, or none when it takes long: to open an item it only improves the line. */
export const promptOutline = (outline: Promise<OutlineItem[]>): Promise<OutlineItem[]> =>
  Promise.race([outline, new Promise<OutlineItem[]>((resolve) => setTimeout(() => resolve([]), 2000))]);

/**
 * `item` where its class's outline declares it, when the server gave no place: its method, or its
 * type for one the outline lacks (a record's constructor). Unchanged when neither is found.
 */
export async function placeItem(
  item: HierarchyItem,
  outlineOf: (path: string) => Promise<readonly OutlineItem[]>,
): Promise<HierarchyItem> {
  if (!isUnplaced(item)) return item;
  const outline = await outlineOf(item.path).catch(() => []);
  const methods = METHODS.has(item.kind) ? methodsInType(outline, item, item.name) : [];
  const declared = methods.length === 1 ? methods[0] : typeOf(outline, item);
  return declared ? { ...item, range: declared.range, selectionRange: declared.selection_range } : item;
}

/**
 * Methods of the type declared at `item` that override `signature` (`save(T, int)` as jdtls names
 * it): those with the same signature, or `null` when one with the same name has another signature
 * (`save(Order)` for a generic `save(T)`) and only the server can tell whether it overrides.
 */
export function overridersInType(
  outline: readonly OutlineItem[],
  item: HierarchyItem,
  signatureName: string,
): OutlineItem[] | null {
  const type = typeOf(outline, item);
  if (!type) return null;
  const bare = baseName(signatureName);
  const named = type.children.filter((c) => METHODS.has(c.kind) && baseName(c.name) === bare);
  const exact = withSignature(named, item, signatureName);
  if (named.length === exact.length) return exact;
  // A same-named method with another parameter count is an overload, not an override. One with
  // the same count may still be a generic base method (`save(T)`), which only the server can settle.
  const count = parameterCount(methodSignature(signatureName));
  if (count !== null) {
    const counts = named.map((c) => parameterCount(outlineSignature(c)));
    if (counts.every((n) => n !== null && n !== count)) return [];
  }
  return null;
}

export interface SuperDeps {
  supertypes: (path: string, pos: Pos) => Promise<HierarchyItem[]>;
  /** Direct subtypes, when the type hierarchy answers it (fallback for implementation requests). */
  subtypes?: (path: string, pos: Pos) => Promise<HierarchyItem[]>;
  outline: (path: string) => Promise<OutlineItem[]>;
}

export interface SuperMethod {
  location: Location;
  /** The supertype declaring it. */
  owner: HierarchyItem;
  method: OutlineItem;
}

/** Super methods of `method` (a member of the type at `typePos`), with their declaring types, nearest level first. */
export async function superMethodTargets(
  path: string,
  typePos: Pos,
  method: string,
  deps: SuperDeps,
  depth = 3,
): Promise<SuperMethod[]> {
  let level: Array<{ path: string; pos: Pos }> = [{ path, pos: typePos }];
  const seen = new Set<string>();
  for (let d = 0; d < depth && level.length; d++) {
    const next: Array<{ path: string; pos: Pos }> = [];
    const found: SuperMethod[] = [];
    // oxlint-disable-next-line no-await-in-loop -- levels are sequential; supertypes within a level are parallel
    const allSupers = await Promise.all(
      level.map((t) =>
        deps.supertypes(t.path, t.pos).catch((e) => {
          // A cancelled level is not "no supertypes": a partial answer must not be cached.
          if (isCancelled(e)) throw e;
          return [] as HierarchyItem[];
        }),
      ),
    );
    const pending: HierarchyItem[] = [];
    for (const supers of allSupers) {
      for (const s of supers) {
        const key = `${s.path}:${s.selectionRange.start.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        pending.push(s);
      }
    }
    // oxlint-disable-next-line no-await-in-loop -- levels are sequential; outlines within a level are parallel
    const outlines = await Promise.all(pending.map((s) => deps.outline(s.path).catch(() => [] as OutlineItem[])));
    pending.forEach((s, i) => {
      const methods = methodsInType(outlines[i]!, s, method);
      if (methods.length)
        for (const m of methods)
          found.push({ location: { path: s.path, range: m.selection_range }, owner: s, method: m });
      else next.push({ path: s.path, pos: s.selectionRange.start });
    });
    if (found.length) return found;
    level = next;
  }
  return [];
}

/**
 * Super Method's deps: nothing is cached there, so a level the server withdrew (`ContentModified`,
 * which arrives as a cancellation) counts as no supertypes and the other levels still answer.
 */
export const withdrawnLevelsEmpty = (deps: SuperDeps): SuperDeps => ({
  ...deps,
  supertypes: (path, pos) => deps.supertypes(path, pos).catch(() => []),
});

/** Super methods of `method` (a member of the type at `typePos`), searching up to `depth` levels of supertypes. */
export async function superMethods(
  path: string,
  typePos: Pos,
  method: string,
  deps: SuperDeps,
  depth = 3,
): Promise<Location[]> {
  return (await superMethodTargets(path, typePos, method, deps, depth)).map((s) => s.location);
}
