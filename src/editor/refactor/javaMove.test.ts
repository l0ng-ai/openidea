import { describe, expect, it } from "vitest";
import {
  moveDestinationRows,
  packageRow,
  problemText,
  runJavaRefactoringCommand,
  stoppingProblem,
  targetTypes,
} from "./javaMove";
import type { MoveDestination, MoveInfo, RefactoringProblem } from "@/bindings";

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

  it("labels java-analyzer destinations by kind", () => {
    const dest = (d: Partial<MoveDestination>): MoveDestination =>
      ({
        kind: "class",
        id: "",
        name: "",
        qualifiedName: "",
        detail: "",
        current: false,
        targetType: "",
        isField: false,
        ...d,
      }) as MoveDestination;
    const info: MoveInfo = {
      kind: "instanceMethod",
      label: "Dog.bark()",
      destinations: [
        dest({ kind: "field", id: "field:target", name: "target", targetType: "app.Target", isField: true }),
        dest({ kind: "parameter", id: "parameter:other", name: "other", targetType: "app.Target" }),
        dest({ kind: "class", id: "app.Target", name: "Target", qualifiedName: "app.Target" }),
        dest({ kind: "package", id: "app.text", name: "app.text" }),
        dest({ kind: "package", id: "app", name: "app", current: true }),
        dest({ kind: "newFile", id: "newFile", name: "Inner" }),
      ],
    };
    const rows = moveDestinationRows(info);
    expect(rows.map((r) => r.label)).toEqual([
      "app.Target target",
      "app.Target other",
      "Target",
      "app.text",
      "app",
      "Move Inner to a new file",
    ]);
    expect(rows[0]!.detail).toBe("Field");
    expect(rows[1]!.detail).toBe("Parameter");
    expect(rows[4]!.disabled).toBeTruthy();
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
