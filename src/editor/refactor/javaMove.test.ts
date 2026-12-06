import { describe, expect, it } from "vitest";
import type { MoveDestination, MoveInfo, RefactoringProblem, WorkspaceSymbol } from "@/bindings";
import {
  classDestinations,
  currentPackage,
  moveDestinationRows,
  packageRow,
  problemText,
  runJavaRefactoringCommand,
  stoppingProblem,
  targetTypes,
} from "./javaMove";

const dest = (d: Partial<MoveDestination>): MoveDestination =>
  ({
    kind: "",
    id: "",
    name: "",
    qualifiedName: "",
    detail: "",
    current: false,
    targetType: "",
    isField: false,
    ...d,
  }) as MoveDestination;

const info = (kind: MoveInfo["kind"], label: string, destinations: MoveDestination[] = []): MoveInfo => ({
  kind,
  label,
  destinations,
  topLevel: false,
});

const symbol = (
  name: string,
  container: string | null,
  opts: { kind?: WorkspaceSymbol["kind"]; path?: string; uri?: string } = {},
): WorkspaceSymbol => ({
  name,
  kind: opts.kind ?? "class",
  container,
  location: {
    path: opts.path ?? `/src/${name}.java`,
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
    ...(opts.uri ? { uri: opts.uri } : {}),
  },
});

describe("java move", () => {
  it("shows packages by name and marks the current one", () => {
    expect(packageRow({ displayName: "com.example", path: "/app/src/main/java/com/example" })).toEqual({
      label: "com.example",
      detail: "/app/src/main/java/com/example",
      current: false,
    });
    expect(packageRow({ displayName: "", isParentOfSelectedFile: true }).label).toBe("(default package)");
    expect(packageRow({ isParentOfSelectedFile: true }).current).toBe(true);
  });

  it("offers every source type but the member's own, sorted by name", () => {
    const types = [
      { name: "Order", containerName: "com.example.orders" },
      { name: "App", containerName: "com.example.orders" },
      { name: "Strings", containerName: "com.example.util" },
      { name: "" },
    ];
    expect(targetTypes(types, new Set(["com.example.orders.App"])).map((t) => t.name)).toEqual(["Order", "Strings"]);
  });

  it("labels only the local java-analyzer destinations", () => {
    const rows = moveDestinationRows(
      info("instanceMethod", "app.Dog.bark()", [
        dest({ kind: "field", id: "field:target", name: "target", targetType: "app.Target", isField: true }),
        dest({ kind: "parameter", id: "parameter:other", name: "other", targetType: "app.Target" }),
        dest({ kind: "class", id: "app.Target", name: "Target", qualifiedName: "app.Target" }),
        dest({ kind: "package", id: "app.text", name: "app.text" }),
        dest({ kind: "newFile", id: "newFile", name: "Inner" }),
      ]),
    );
    expect(rows.map((r) => r.label)).toEqual(["app.Target target", "app.Target other", "Move to a New File…"]);
    expect(rows[0]!.detail).toBe("Field");
    expect(rows[1]!.detail).toBe("Parameter");
    expect(rows[2]!.destination.name).toBe("Inner");
  });

  it("has no local rows for a static member's empty destinations", () => {
    expect(moveDestinationRows(info("staticMember", "app.Dog.bark()"))).toEqual([]);
  });

  it("reads the declared package, ignoring whitespace and comments before it", () => {
    expect(currentPackage("package app.order;\nclass Dog {}\n")).toBe("app.order");
    expect(currentPackage("\n  package   com.example ;\n")).toBe("com.example");
    expect(currentPackage("// package fake;\nclass Dog {}\n")).toBe("");
    expect(currentPackage("class Dog {}\n")).toBe("");
  });

  it("finds top-level and nested source classes by qualified name", () => {
    const candidates = classDestinations(
      [
        symbol("Order", "app"),
        symbol("Inner", "app.Outer"),
        symbol("Duck", null),
        symbol("Order", "app", { kind: "interface" }),
        symbol("Struct", "app", { kind: "struct" }),
      ],
      info("type", "app.Dog"),
    );
    expect(candidates).toEqual([
      { name: "Order", qualifiedName: "app.Order", container: "app" },
      { name: "Inner", qualifiedName: "app.Outer.Inner", container: "app.Outer" },
      { name: "Struct", qualifiedName: "app.Struct", container: "app" },
      { name: "Duck", qualifiedName: "Duck", container: "" },
    ]);
  });

  it("excludes the moved type, its descendants and non-class symbols", () => {
    const candidates = classDestinations(
      [
        symbol("Dog", "app"),
        symbol("Puppy", "app.Dog"),
        symbol("Helper", "app.Outer.Inner"),
        symbol("Cat", "app"),
        symbol("bark", "app.Dog", { kind: "method" }),
        symbol("target", "app.Dog", { kind: "field" }),
      ],
      info("type", "app.Dog"),
    );
    expect(candidates).toEqual([
      { name: "Cat", qualifiedName: "app.Cat", container: "app" },
      { name: "Helper", qualifiedName: "app.Outer.Inner.Helper", container: "app.Outer.Inner" },
    ]);
  });

  it("excludes a nested type, its descendants and its current outer class", () => {
    const candidates = classDestinations(
      [symbol("Outer", "app"), symbol("Inner", "app.Outer"), symbol("Helper", "app.Outer.Inner"), symbol("Cat", "app")],
      info("type", "app.Outer.Inner"),
    );
    expect(candidates).toEqual([{ name: "Cat", qualifiedName: "app.Cat", container: "app" }]);
  });

  it("excludes the declaring class of a static member", () => {
    for (const label of ["app.Dog.bark()", "app.Dog.FIELD"]) {
      expect(classDestinations([symbol("Dog", "app"), symbol("Cat", "app")], info("staticMember", label))).toEqual([
        { name: "Cat", qualifiedName: "app.Cat", container: "app" },
      ]);
    }
  });

  it("allows enums for static members but not for type moves", () => {
    const symbols = [symbol("Color", "app", { kind: "enum" }), symbol("Target", "app")];
    expect(classDestinations(symbols, info("type", "app.Dog")).map((c) => c.name)).toEqual(["Target"]);
    expect(classDestinations(symbols, info("staticMember", "app.Dog.FIELD")).map((c) => c.name)).toEqual([
      "Color",
      "Target",
    ]);
  });

  it("keeps only Java source symbols in the project", () => {
    expect(
      classDestinations(
        [
          symbol("Cat", "app", { path: "/src/app/Cat.java" }),
          symbol("Lib", "app", { uri: "jdt://contents/rt.jar/List.class", path: "jdt://contents/rt.jar/List.class" }),
          symbol("Stub", "app", { path: "/cache/Library/Stub.java" }),
          symbol("Kotlin", "app", { path: "/src/Kotlin.kt" }),
        ],
        info("type", "app.Dog"),
        (path) => path.startsWith("/src/"),
      ),
    ).toEqual([{ name: "Cat", qualifiedName: "app.Cat", container: "app" }]);
  });

  it("stops only on a fatal problem and leaves errors and warnings to confirm", () => {
    const problem = (severity: RefactoringProblem["severity"]) => ({ severity, message: severity, location: null });
    expect(stoppingProblem([problem("warning"), problem("error")])).toBeUndefined();
    expect(stoppingProblem([problem("error"), problem("fatal")])?.message).toBe("fatal");
  });

  it("appends a problem's location to its message", () => {
    expect(
      problemText({
        severity: "warning",
        message: "This call cannot be updated automatically",
        location: {
          path: "/p/Main.java",
          range: { start: { line: 4, col: 9 }, end: { line: 4, col: 13 } },
        },
      } as never),
    ).toBe("This call cannot be updated automatically (/p/Main.java:5:10)");
    expect(problemText({ severity: "warning", message: "Plain" } as never)).toBe("Plain");
  });

  it("leaves commands it doesn't know to the server", async () => {
    expect(await runJavaRefactoringCommand({} as never, ["extractInterface"])).toBe(false);
  });
});
