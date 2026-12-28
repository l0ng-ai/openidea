import { describe, expect, it } from "vitest";
import { commandLineFolds, commandLinePlaceholder } from "./commandLineFold";

describe("command line folding", () => {
  it("shows the program, quoted or not, and ` ...`, as IDEA does", () => {
    expect(commandLinePlaceholder('"C:\\Program Files\\jdk-17\\bin\\java.exe" -cp a.jar App\n')).toBe(
      '"C:\\Program Files\\jdk-17\\bin\\java.exe" ...',
    );
    expect(commandLinePlaceholder("/usr/bin/java -cp a.jar App")).toBe("/usr/bin/java ...");
    expect(commandLinePlaceholder("java")).toBe("java ...");
  });

  it("folds the long lines the IDE printed, whole when they were cut into rows", () => {
    const cp = "x".repeat(1200);
    type L = { text: string; ide: boolean; cut?: boolean };
    const lines: L[] = [
      { text: "Starting debugger…\n", ide: true },
      { text: `java -cp ${cp.slice(0, 600)}`, ide: true, cut: true },
      { text: `${cp.slice(600)} App\n`, ide: true },
      { text: `${cp}\n`, ide: false },
      { text: `java -cp short App\n`, ide: true },
    ];
    expect([
      ...commandLineFolds(
        lines,
        (l) => l.ide,
        (l) => !!l.cut,
      ),
    ]).toEqual([[1, 2]]);
    // A line whose last row may still grow is left until it ends.
    expect(
      commandLineFolds(
        lines.slice(0, 2),
        (l) => l.ide,
        (l) => !!l.cut,
      ).size,
    ).toBe(0);
  });
});
