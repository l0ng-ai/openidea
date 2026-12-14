import { describe, expect, it } from "vitest";
import type { FileEntry, OutlineItem } from "@/bindings";
import { applyOutline, nestedClasses, nestedClassTree } from "./classNesting";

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
});
