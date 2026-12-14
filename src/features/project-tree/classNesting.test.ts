import { describe, expect, it } from "vitest";
import type { FileEntry, OutlineItem } from "@/bindings";
import { applyOutline, findNestedSymbol, findOuterSymbol, nestedClasses, nestedClassTree } from "./classNesting";

const OUTER = "/m2/csv.jar!/com/acme/CSV.class";
const file = (name: string): FileEntry => ({
  name,
  path: `/m2/csv.jar!/com/acme/${name}`,
  kind: "file",
  size: 0,
  mtimeMs: 0,
  ignored: false,
  excluded: false,
  hidden: false,
});
const outlineItem = (name: string, line: number, children: OutlineItem[] = []): OutlineItem => ({
  name,
  detail: null,
  kind: "class",
  range: { start: { line, col: 0 }, end: { line, col: 0 } },
  selection_range: { start: { line, col: 0 }, end: { line, col: 0 } },
  children,
});

describe("nested classes of a library class file", () => {
  it("groups outer$inner names recursively", () => {
    const roots = nestedClasses(OUTER, [
      file("CSV.class"),
      file("CSV$Builder.class"),
      file("CSV$Builder$Field.class"),
      file("Other.class"),
      file("Other$Inner.class"),
    ]);
    expect(roots.map((r) => r.label)).toEqual(["Builder"]);
    expect(roots[0]!.path).toBe("/m2/csv.jar!/com/acme/CSV$Builder.class");
    expect(roots[0]!.children.map((c) => c.label)).toEqual(["Field"]);
    expect(roots[0]!.children[0]!.path).toBe("/m2/csv.jar!/com/acme/CSV$Builder$Field.class");
  });

  it("hides anonymous and local classes at every depth", () => {
    const roots = nestedClasses(OUTER, [
      file("CSV$1.class"),
      file("CSV$1State.class"),
      file("CSV$Builder.class"),
      file("CSV$Builder$1.class"),
      file("CSV$Builder$2Helper.class"),
    ]);
    expect(roots.map((r) => r.label)).toEqual(["Builder"]);
    expect(roots[0]!.children).toEqual([]);
  });

  it("uses an outline declaration when present, and the class file otherwise", () => {
    const roots = nestedClasses(OUTER, [file("CSV$Builder.class"), file("CSV$Builder$Field.class")]);
    applyOutline(roots, [outlineItem("CSV", 0, [outlineItem("Builder", 17, [outlineItem("Field", 42)])])], OUTER);
    expect(roots[0]!.navPath).toBe(OUTER);
    expect(roots[0]!.selection).toEqual({ line: 17, col: 0 });
    expect(roots[0]!.children[0]!.selection).toEqual({ line: 42, col: 0 });

    const [fallback] = nestedClasses(OUTER, [file("CSV$Builder.class")]);
    applyOutline([fallback!], [], OUTER);
    expect(fallback!.navPath).toBe("/m2/csv.jar!/com/acme/CSV$Builder.class");
    expect(fallback!.selection).toEqual({ line: 0, col: 0 });
  });

  it("takes the nested type from the outline symbol kind", () => {
    const roots = nestedClasses(OUTER, [file("CSV$Builder.class"), file("CSV$Callback.class")]);
    const iface = outlineItem("Callback", 5);
    iface.kind = "interface";
    applyOutline(roots, [outlineItem("CSV", 0, [outlineItem("Builder", 17), iface])], OUTER);
    expect(roots[0]!.kind).toBe("class");
    expect(roots[1]!.kind).toBe("interface");

    const map = nestedClassTree(roots, "lib-key");
    expect(map.get("lib-key")?.map((n) => n.classKind)).toEqual(["class", "interface"]);
  });

  it("creates read-only rows keyed by the outer class", () => {
    const roots = nestedClasses(OUTER, [file("CSV$Builder.class"), file("CSV$Builder$Field.class")]);
    const map = nestedClassTree(roots, "lib-key");
    expect(map.get("lib-key")?.map((n) => n.label)).toEqual(["Builder.class"]);
    const builder = map.get("lib-key")![0]!;
    expect(builder.readOnly).toBe(true);
    expect(builder.classChild).toBe(true);
    expect(builder.member?.kind).toBe("class");
    expect(builder.member?.name).toBe("Builder");
    expect(map.get(builder.key)?.map((n) => n.label)).toEqual(["Field.class"]);
  });

  it("carries the outer class and type chain for source navigation", () => {
    const roots = nestedClasses(OUTER, [file("CSV$Builder.class"), file("CSV$Builder$Field.class")]);
    const tree = nestedClassTree(roots, "lib-key");
    const [builder] = tree.get("lib-key")!;
    expect(builder!.classOuterPath).toBe(OUTER);
    expect(builder!.classChain).toEqual(["CSV", "Builder"]);
    expect(tree.get(builder!.key)?.[0]!.classChain).toEqual(["CSV", "Builder", "Field"]);
  });
});

describe("finding a nested type in the resolved source outline", () => {
  it("descends from the outer type through every nested segment", () => {
    const outline = [outlineItem("CSV", 0, [outlineItem("Builder", 17, [outlineItem("Field", 42)])])];
    expect(findNestedSymbol(outline, ["CSV", "Builder", "Field"])?.selection_range.start.line).toBe(42);
    expect(findNestedSymbol(outline, ["CSV", "Builder"])?.selection_range.start.line).toBe(17);
    expect(findNestedSymbol(outline, ["CSV", "Missing"])).toBeNull();
  });

  it("also accepts outlines that list the nested type at the top level", () => {
    const outline = [outlineItem("Builder", 9, [outlineItem("Field", 23)])];
    expect(findNestedSymbol(outline, ["CSV", "Builder", "Field"])?.selection_range.start.line).toBe(23);
  });

  it("finds the outer declaration so opening the class resets the caret", () => {
    const outline = [outlineItem("Builder", 17), outlineItem("CSV", 5, [outlineItem("Builder", 17)])];
    expect(findOuterSymbol(outline, "CSV")?.selection_range.start.line).toBe(5);
    // Without a name, the type that owns children is the outer declaration.
    expect(findOuterSymbol(outline)?.selection_range.start.line).toBe(5);
    expect(findOuterSymbol([])).toBeNull();
  });

  it("prefers a type-kind symbol over a same-named method or field", () => {
    const builder = outlineItem("Builder", 12);
    const call = outlineItem("Builder", 3);
    call.kind = "method";
    expect(
      findNestedSymbol([outlineItem("CSV", 0, [call, builder])], ["CSV", "Builder"])?.selection_range.start.line,
    ).toBe(12);
  });
});
