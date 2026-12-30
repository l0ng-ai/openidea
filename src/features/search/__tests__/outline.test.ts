import { describe, expect, it } from "vitest";
import type { OutlineItem } from "@/platform/ipc";
import { resetKeyboardLayout } from "@/platform/keyboardLayout";
import type { InheritedMember } from "../structure/inherited";
import {
  allKeys,
  applyViewFilter,
  filterOutline,
  groupByDefiningType,
  hasFields,
  hasVisibility,
  keyOutline,
  outlinePathAt,
  parentKeys,
  sortOutline,
  symbolPathAt,
  visibleCount,
  withInherited,
} from "../structure/outline";

const item = (
  name: string,
  kind: OutlineItem["kind"],
  from: number,
  to: number,
  children: OutlineItem[] = [],
): OutlineItem => ({
  name,
  detail: null,
  kind,
  range: { start: { line: from, col: 0 }, end: { line: to, col: 1 } },
  selection_range: { start: { line: from, col: 4 }, end: { line: from, col: 4 + name.length } },
  children,
});

const outline = [
  item("OrderController", "class", 0, 20, [
    item("list", "method", 2, 6),
    item("create", "method", 8, 12),
    item("list", "method", 14, 16),
  ]),
  item("helper", "function", 22, 25),
];

describe("structure view options", () => {
  const vis = (i: OutlineItem, visibility: OutlineItem["visibility"]): OutlineItem => ({ ...i, visibility });
  const cls = item("Repo", "class", 0, 30, [
    vis(item("cache", "field", 1, 1), "private"),
    vis(item("find", "method", 2, 5), "public"),
    vis(item("load", "method", 6, 9), "private"),
    vis(item("check", "method", 10, 12), "protected"),
    item("size", "property", 13, 13),
    item("all", "method", 14, 16),
  ]);
  const names = (nodes: ReturnType<typeof keyOutline>) => nodes[0]!.children.map((n) => n.item.name);

  it("hides fields and non-public symbols", () => {
    const nodes = keyOutline([cls]);
    expect(names(applyViewFilter(nodes, { fields: false, nonPublic: true }))).toEqual(["find", "load", "check", "all"]);
    expect(names(applyViewFilter(nodes, { fields: true, nonPublic: false }))).toEqual(["find", "size", "all"]);
    expect(applyViewFilter(nodes, { fields: true, nonPublic: true })).toBe(nodes);
  });

  it("sorts by visibility, then by name when alphabetical", () => {
    const nodes = keyOutline([cls]);
    expect(names(sortOutline(nodes, false, true))).toEqual(["find", "size", "all", "check", "cache", "load"]);
    expect(names(sortOutline(nodes, true, true))).toEqual(["all", "find", "size", "check", "cache", "load"]);
  });

  it("offers options only when the outline has the data", () => {
    expect(hasVisibility([cls])).toBe(true);
    expect(hasVisibility(outline)).toBe(false);
    expect(hasFields([cls])).toBe(true);
    expect(hasFields(outline)).toBe(false);
  });

  it("finds the symbols around a position", () => {
    expect(outlinePathAt(outline, { line: 9, col: 0 }).map((i) => i.name)).toEqual(["OrderController", "create"]);
    expect(outlinePathAt(outline, { line: 40, col: 0 })).toEqual([]);
  });
});

describe("outline helpers", () => {
  const nodes = keyOutline(outline);

  it("gives stable unique keys to same-named siblings", () => {
    const keys = nodes[0]!.children.map((c) => c.key);
    expect(new Set(keys).size).toBe(3);
    expect(keys[2]).toMatch(/#1$/);
    expect(allKeys(nodes)).toEqual([nodes[0]!.key]);
  });

  it("finds the innermost symbol around a position", () => {
    const path = symbolPathAt(nodes, { line: 9, col: 3 });
    expect(path).toEqual([nodes[0]!.key, nodes[0]!.children[1]!.key]);
    expect(symbolPathAt(nodes, { line: 21, col: 0 })).toEqual([]);
  });

  it("sorts alphabetically, recursively", () => {
    const sorted = sortOutline(nodes, true);
    expect(sorted.map((n) => n.item.name)).toEqual(["helper", "OrderController"]);
    expect(sorted[1]!.children.map((n) => n.item.name)).toEqual(["create", "list", "list"]);
    expect(sortOutline(nodes, false)).toBe(nodes);
  });

  it("narrows to matches and their ancestors", () => {
    const f = filterOutline(nodes, "creat", true);
    expect(f.nodes.map((n) => [n.item.name, n.children.map((c) => c.item.name)])).toEqual([
      ["OrderController", ["create"]],
    ]);
    expect(f.best).toBe(nodes[0]!.children[1]!.key);
    expect(f.matches.has(nodes[0]!.key)).toBe(false);
    expect(filterOutline(nodes, "", true).nodes).toBe(nodes);
  });

  it("matches word and camel-hump starts, not scattered letters", () => {
    const loose = keyOutline([item("items.reduce() callback", "function", 0, 1), item("subtotal", "method", 2, 3)]);
    expect(filterOutline(loose, "sub", true).nodes.map((n) => n.item.name)).toEqual(["subtotal"]);
    expect(filterOutline(nodes, "OC", true).nodes.map((n) => n.item.name)).toEqual(["OrderController"]);
  });

  it("matches multi-token and keyboard-layout queries like matchText", () => {
    const multi = keyOutline([item("Optimize Imports", "function", 0, 1), item("Import Export", "function", 2, 3)]);
    const f = filterOutline(multi, "imp opt", true);
    expect(f.nodes.map((n) => n.item.name)).toEqual(["Optimize Imports"]);
    expect(f.matches.get(multi[0]!.key)).toEqual([0, 1, 2, 9, 10, 11]);
    resetKeyboardLayout();
    try {
      for (const [key, code] of [
        ["з", "KeyP"],
        ["к", "KeyR"],
        ["щ", "KeyO"],
        ["в", "KeyD"],
      ] as const)
        window.dispatchEvent(new KeyboardEvent("keydown", { key, code }));
      const typed = filterOutline(keyOutline([item("prod", "function", 0, 1)]), "зкщв", true);
      expect(typed.best).toBe(typed.nodes[0]!.key);
      expect(typed.matches.get(typed.nodes[0]!.key)).toEqual([0, 1, 2, 3]);
    } finally {
      resetKeyboardLayout();
    }
  });

  it("only highlights matches when not narrowing down", () => {
    const f = filterOutline(nodes, "list", false);
    expect(f.nodes).toBe(nodes);
    expect(f.order).toEqual([nodes[0]!.children[0]!.key, nodes[0]!.children[2]!.key]);
  });

  it("counts visible rows and maps parents", () => {
    expect(visibleCount(nodes, new Set())).toBe(5);
    expect(visibleCount(nodes, new Set([nodes[0]!.key]))).toBe(2);
    expect(parentKeys(nodes).get(nodes[0]!.children[1]!.key)).toBe(nodes[0]!.key);
  });
});

describe("Methods by Defining Type", () => {
  const member = (
    name: string,
    kind: OutlineItem["kind"],
    line: number,
    owner: string,
    path: string,
  ): InheritedMember => ({
    item: item(name, kind, line, line + 1),
    path,
    owner,
    ownerKind: "class",
    ownerSelection: { line: 0, col: 6 },
  });
  const dog = item("Dog", "class", 0, 20, [item("bark", "method", 2, 6), item("eat()", "method", 3, 7)]);
  const nodes = groupByDefiningType(
    withInherited(
      keyOutline([dog]),
      new Map([
        [
          "0:4",
          [
            member("eat(String)", "method", 40, "Animal", "/p/Animal.java"),
            member("sleep()", "method", 41, "Animal", "/p/Animal.java"),
            member("age", "field", 42, "Living", "/p/Living.java"),
          ],
        ],
      ]),
    ),
  );

  it("groups inherited members under the supertype declaring them", () => {
    const children = nodes[0]!.children;
    expect(children.map((n) => n.item.name)).toEqual(["bark", "eat()", "Animal", "Living"]);
    const animal = children[2]!;
    expect(animal.group).toEqual({
      owner: "Animal",
      path: "/p/Animal.java",
      selection: { line: 0, col: 6 },
    });
    expect(animal.item.kind).toBe("class");
    expect(animal.children.map((n) => [n.item.name, n.inherited?.owner])).toEqual([
      ["eat(String)", "Animal"],
      ["sleep()", "Animal"],
    ]);
    expect(children[3]!.children.map((n) => n.item.name)).toEqual(["age"]);
  });

  it("leaves trees without inherited members untouched", () => {
    const plain = keyOutline([dog]);
    expect(groupByDefiningType(plain)).toBe(plain);
    expect(groupByDefiningType(nodes)).toBe(nodes);
  });

  it("keeps caret paths off synthetic groups and narrows through them", () => {
    expect(symbolPathAt(nodes, { line: 0, col: 6 })).toEqual([nodes[0]!.key]);
    const group = filterOutline(nodes, "Animal", true).nodes[0]!.children;
    expect(group.map((n) => n.item.name)).toEqual(["Animal"]);
    expect(group[0]!.children).toEqual([]);
    const filtered = filterOutline(nodes, "sleep", true).nodes[0]!.children;
    expect(filtered.map((n) => n.item.name)).toEqual(["Animal"]);
    expect(filtered[0]!.children.map((n) => n.item.name)).toEqual(["sleep()"]);
  });

  it("sorts groups together with the type's own members", () => {
    expect(sortOutline(nodes, true)[0]!.children.map((n) => n.item.name)).toEqual([
      "Animal",
      "bark",
      "eat()",
      "Living",
    ]);
  });
});

describe("caret-aware File Structure matches", () => {
  const nodes = keyOutline([
    item("Container", "class", 0, 50, [
      item("current", "method", 1, 30, [
        item("hitChildLong", "method", 2, 3),
        item("branch", "method", 4, 20, [item("hitDesc", "method", 5, 6)]),
      ]),
      item("hitSibling", "method", 31, 32),
    ]),
    item("hit", "function", 34, 35),
    item("Sibling", "function", 36, 37),
    item("Desc", "function", 38, 39),
    item("Current", "function", 40, 41),
    item("Global", "function", 42, 43),
  ]);
  const container = nodes[0]!;
  const current = container.children[0]!;
  const caretPath = [container.key, current.key];

  it("prefers a direct child over stronger sibling, descendant, and global matches", () => {
    const f = filterOutline(nodes, "hit", true, caretPath);
    expect(f.best).toBe(nodes[1]!.key);
    expect(f.preferred).toBe(current.children[0]!.key);
    expect(f.order).toEqual([
      current.children[0]!.key,
      current.children[1]!.children[0]!.key,
      container.children[1]!.key,
      nodes[1]!.key,
    ]);
  });

  it("prefers a sibling of the caret symbol over a stronger global match", () => {
    const f = filterOutline(nodes, "Sibling", true, caretPath);
    expect(f.best).toBe(nodes[2]!.key);
    expect(f.preferred).toBe(container.children[1]!.key);
  });

  it("treats other top-level symbols as siblings of a top-level caret symbol", () => {
    const topLevel = keyOutline([
      item("current", "function", 0, 1),
      item("hitLonger", "function", 2, 3),
      item("Container", "class", 4, 10, [item("hit", "method", 5, 6)]),
    ]);
    const f = filterOutline(topLevel, "hit", true, [topLevel[0]!.key]);
    expect(f.best).toBe(topLevel[2]!.children[0]!.key);
    expect(f.preferred).toBe(topLevel[1]!.key);
  });

  it("includes the caret symbol itself in the sibling tier", () => {
    const f = filterOutline(nodes, "Current", true, caretPath);
    expect(f.best).toBe(nodes[4]!.key);
    expect(f.preferred).toBe(current.key);
  });

  it("prefers a descendant when no direct child or sibling matches", () => {
    const f = filterOutline(nodes, "Desc", true, caretPath);
    expect(f.best).toBe(nodes[3]!.key);
    expect(f.preferred).toBe(current.children[1]!.children[0]!.key);
  });

  it("falls back to the global best when no caret-relative symbol matches", () => {
    const f = filterOutline(nodes, "Global", true, caretPath);
    expect(f.best).toBe(nodes[5]!.key);
    expect(f.preferred).toBe(nodes[5]!.key);
  });

  it("uses the global best when there is no caret", () => {
    const f = filterOutline(nodes, "hit", true);
    expect(f.best).toBe(nodes[1]!.key);
    expect(f.preferred).toBe(nodes[1]!.key);
  });

  it("keeps score ordering within a preference tier", () => {
    const scored = keyOutline([
      item("Container", "class", 0, 10, [
        item("current", "method", 1, 8, [item("hitChild", "method", 2, 3), item("hit", "method", 4, 5)]),
      ]),
    ]);
    const scoredCurrent = scored[0]!.children[0]!;
    const preferred = filterOutline(scored, "hit", true, [scored[0]!.key, scoredCurrent.key]);
    expect(preferred.best).toBe(scoredCurrent.children[1]!.key);
    expect(preferred.preferred).toBe(scoredCurrent.children[1]!.key);
  });

  it("keeps tree-order ties within a preference tier", () => {
    const tied = keyOutline([
      item("Container", "class", 0, 10, [
        item("current", "method", 1, 8, [item("hitOne", "method", 2, 3), item("hitTwo", "method", 4, 5)]),
      ]),
      item("hit", "function", 11, 12),
    ]);
    const tiedCurrent = tied[0]!.children[0]!;
    const f = filterOutline(tied, "hit", true, [tied[0]!.key, tiedCurrent.key]);
    expect(f.best).toBe(tied[1]!.key);
    expect(f.preferred).toBe(tiedCurrent.children[0]!.key);
  });

  it.each(["", "   "])("has no initial match for an empty query %j", (query) => {
    const f = filterOutline(nodes, query, true, caretPath);
    expect(f.nodes).toBe(nodes);
    expect(f.matches.size).toBe(0);
    expect(f.order).toEqual([]);
    expect(f.best).toBeNull();
    expect(f.preferred).toBeNull();
  });
});
