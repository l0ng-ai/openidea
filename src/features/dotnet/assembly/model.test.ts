import { describe, expect, it } from "vitest";
import type { AssemblyType } from "@/bindings";
import { buildTree, memberNodes, namespaceOf, nodeIcon, typeLabel, type AssemblyNode } from "./model";

const type = (name: string, kind: AssemblyType["kind"] = "class", forwardedTo: string | null = null): AssemblyType => ({
  name,
  kind,
  forwardedTo,
});

const shape = (nodes: AssemblyNode[]): unknown =>
  nodes.map((n) =>
    n.kind === "namespace"
      ? [n.name, shape(n.children)]
      : n.kind === "type"
        ? n.nested.length
          ? [n.label, shape(n.nested)]
          : n.label
        : n.label,
  );

describe("assembly tree", () => {
  it("labels generic types by arity", () => {
    expect(typeLabel("Box`1")).toBe("Box<T>");
    expect(typeLabel("Pair`2")).toBe("Pair<T1, T2>");
    expect(typeLabel("Plain")).toBe("Plain");
    expect(namespaceOf("A.B.Box`1+Inner")).toBe("A.B");
    expect(namespaceOf("Global")).toBe("");
  });

  it("groups types by namespace and nests nested types under their parent", () => {
    const roots = buildTree([
      type("Ns.Box`1+Inner"),
      type("Ns.Box`1"),
      type("Ns.Color", "enum"),
      type("Global"),
      type("System.String", null, "System.Private.CoreLib"),
      type("System.Action`10", null, "System.Private.CoreLib"),
      type("System.Action`2", null, "System.Private.CoreLib"),
    ]);
    expect(shape(roots)).toEqual([
      ["-", ["Global"]],
      ["Ns", [["Box<T>", ["Inner"]], "Color"]],
      ["System", ["Action<T1, T2>", "Action<T1, T2, T3, T4, T5, T6, T7, T8, T9, T10>", "String"]],
    ]);
    expect(roots.map(nodeIcon)).toEqual(["symbol-namespace", "symbol-namespace", "symbol-namespace"]);
    const system = roots[2]!.kind === "namespace" ? roots[2]!.children : [];
    expect(system.map(nodeIcon)).toEqual(["symbol-type", "symbol-type", "symbol-type"]);
  });

  it("sorts nested types numerically without changing namespace order", () => {
    const roots = buildTree([type("Ns2.Box+Item10"), type("Ns10.Other"), type("Ns2.Box+Item2"), type("Ns2.Box")]);
    expect(shape(roots)).toEqual([
      ["Ns10", ["Other"]],
      ["Ns2", [["Box", ["Item2", "Item10"]]]],
    ]);
  });

  it("names constructors after their type", () => {
    const rows = memberNodes("Ns.Box`1+Inner", [
      { name: ".ctor", kind: "constructor" },
      { name: ".cctor", kind: "constructor" },
      { name: "Changed", kind: "event" },
    ]);
    expect(rows.map((r) => (r.kind === "member" ? r.label : null))).toEqual(["Inner", "static Inner", "Changed"]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(3);
  });
});
