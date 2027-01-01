import { describe, expect, it } from "vitest";
import type { OutlineItem, SymbolKind } from "@/bindings";
import { bytecodeUri, gitRevisionOf, isVirtualUri, virtualContainer, virtualName } from "@/platform/virtualDocs";
import { binaryName, enclosingTypes } from "./bytecode";

const range = (l1: number, c1: number, l2: number, c2: number) => ({
  start: { line: l1, col: c1 },
  end: { line: l2, col: c2 },
});
const symbol = (
  name: string,
  kind: SymbolKind,
  r: ReturnType<typeof range>,
  children: OutlineItem[] = [],
): OutlineItem => ({ name, detail: null, kind, range: r, selection_range: r, children });

// class Orders { class Line<T> { void total() { class Sum {} } } enum Status {} }
const OUTLINE = [
  symbol("Orders", "class", range(2, 0, 20, 1), [
    symbol("Line<T>", "class", range(3, 2, 10, 3), [
      symbol("total()", "method", range(4, 4, 8, 5), [symbol("Sum", "class", range(5, 6, 5, 20))]),
    ]),
    symbol("Status", "enum", range(12, 2, 14, 3)),
    symbol("count", "field", range(16, 2, 16, 12)),
  ]),
];

describe("Show Bytecode", () => {
  it("names nested types the way javac names their class files", () => {
    expect(enclosingTypes(OUTLINE, { line: 3, col: 10 })).toEqual(["Orders", "Line"]);
    expect(enclosingTypes(OUTLINE, { line: 13, col: 4 })).toEqual(["Orders", "Status"]);
    expect(enclosingTypes(OUTLINE, { line: 16, col: 4 })).toEqual(["Orders"]);
  });

  it("shows the enclosing type for a local class, which javac numbers", () => {
    expect(enclosingTypes(OUTLINE, { line: 5, col: 10 })).toEqual(["Orders", "Line"]);
  });

  it("finds no type outside every class", () => {
    expect(enclosingTypes(OUTLINE, { line: 0, col: 0 })).toEqual([]);
  });

  it("prefixes the declared package", () => {
    expect(binaryName("// c\npackage com.acme.orders;\n\nclass Orders {}", ["Orders", "Line"])).toBe(
      "com.acme.orders.Orders$Line",
    );
    expect(binaryName("class Orders {}", ["Orders"])).toBe("Orders");
  });

  it("opens a read-only document named after the class", () => {
    const uri = bytecodeUri("app", "/p/app/target/classes/com/acme/Orders$Line.class", "com.acme.Orders$Line");
    expect(uri.startsWith("javap:")).toBe(true);
    expect(isVirtualUri(uri)).toBe(true);
    expect(gitRevisionOf(uri)).toBeNull();
    expect(virtualName(uri)).toBe("Orders$Line.javap");
    expect(virtualContainer(uri)).toBe("javap › com.acme");
    expect(virtualContainer(bytecodeUri("", "/p/out/Main.class", "Main"))).toBe("javap");
    const hex = /^javap:([0-9a-f]+)\//.exec(uri)![1]!;
    const json = new TextDecoder().decode(Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16)));
    expect(JSON.parse(json)).toEqual({
      module: "app",
      classFile: "/p/app/target/classes/com/acme/Orders$Line.class",
      binaryName: "com.acme.Orders$Line",
    });
  });
});
