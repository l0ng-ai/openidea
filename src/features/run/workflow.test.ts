import { describe, expect, it } from "vitest";
import { ConsoleModel } from "./console";
import { foldRows } from "./ConsoleView";
import { expandMacros, toolRunConfig } from "./externalTools";
import { DEFAULT_EXTERNAL_TOOL } from "@/platform/workflowSettings";

const ctx = {
  projectRoot: "/p",
  projectName: "demo",
  filePath: "/p/src/main.rs",
  line: 3,
  column: 5,
  selectedText: "sel",
};

describe("console settings", () => {
  it("keeps the cycle buffer under the character limit", () => {
    const m = new ConsoleModel({ maxChars: 100 });
    for (let i = 0; i < 50; i++) m.append({ kind: "stdout", text: `line ${i}\n` });
    const chars = m.lines.reduce((n, l) => n + l.text.length + 1, 0);
    expect(chars).toBeLessThanOrEqual(100);
    expect(m.lines.at(-1)?.text).toBe("line 49");
    expect(m.text()).toContain("line 49");
    expect(m.dropped).toBeGreaterThan(0);
  });

  it("folds runs of matching lines onto the previous line, single lines too", () => {
    const m = new ConsoleModel();
    m.append({ kind: "stderr", text: "Error\n  at org.junit.A\n  at org.junit.B\n  at app.Main\n  at org.junit.C\n" });
    const rows = foldRows(m.lines, ["at org.junit."], new Set());
    const show = (rs: typeof rows) =>
      rs.map((r) =>
        r.kind === "fold" ? `fold${r.fold.count}` : m.lines[r.index]!.text.trim() + (r.fold ? ` +${r.fold.count}` : ""),
      );
    expect(show(rows)).toEqual(["Error +2", "at app.Main +1"]);
    const first = rows[0]!.kind === "line" ? rows[0]!.fold! : null;
    const open = foldRows(m.lines, ["at org.junit."], new Set([first!.id]));
    expect(show(open)).toEqual(["Error +2", "at org.junit.A", "at org.junit.B", "at app.Main +1"]);
    expect(open[0]!.kind === "line" && open[0]!.fold?.expanded).toBe(true);
  });

  it("folds a long command line the IDE printed into its own row, and leaves the program's output", () => {
    const m = new ConsoleModel();
    const cp = Array.from({ length: 400 }, (_, i) => `C:\\m2\\lib-${i}.jar`).join(";");
    m.append({ kind: "system", text: "Building and resolving the classpath…\n" });
    m.append({ kind: "system", text: `"C:\\jdk-17\\bin\\java.exe" -cp ${cp} com.example.App\n` });
    m.append({ kind: "stdout", text: `${"=".repeat(1500)}\nStarted\n` });
    const rows = foldRows(m.lines, [], new Set());
    const command = rows.find((r) => r.kind === "fold");
    expect(command?.kind === "fold" && command.fold.command).toMatch(/^"C:\\jdk-17\\bin\\java.exe" -cp /);
    // The cut rows of the long line fold with it; the `Building…` notice keeps its own row.
    const commandLines = m.lines.filter((l) => l.kind === "system").length - 1;
    expect(command?.kind === "fold" && command.fold.count).toBe(commandLines);
    expect(rows[0]).toEqual({ kind: "line", index: 0 });
    expect(rows.slice(2).every((r) => r.kind === "line")).toBe(true);

    const open = foldRows(m.lines, [], new Set([command!.kind === "fold" ? command!.fold.id : -1]));
    expect(open[1]).toMatchObject({ kind: "line", index: 1, fold: { expanded: true } });
    // Its last row folds it again too: the arrow before a long wrapped line scrolls out of view.
    const last = open[commandLines];
    expect(last).toMatchObject({ kind: "line", index: commandLines, foldEnd: { expanded: true } });
    expect(open.filter((r) => r.kind === "fold")).toEqual([]);
  });

  it("doesn't fold a short command line", () => {
    const m = new ConsoleModel();
    m.append({ kind: "system", text: '"C:\\jdk-17\\bin\\java.exe" @C:\\Temp\\cp.argfile com.example.App\n' });
    expect(foldRows(m.lines, [], new Set())).toEqual([{ kind: "line", index: 0 }]);
  });

  it("keeps a fold with no line before it as a row of its own", () => {
    const m = new ConsoleModel();
    m.append({ kind: "stdout", text: "  at org.junit.A\nok\n" });
    const rows = foldRows(m.lines, ["at org.junit."], new Set());
    expect(rows.map((r) => r.kind)).toEqual(["fold", "line"]);
  });

  it("exposes the open (prompt) line", () => {
    const m = new ConsoleModel();
    m.append({ kind: "stdout", text: "done\nName: " });
    expect(m.openLine?.text).toBe("Name: ");
    m.append({ kind: "stdout", text: "x\n" });
    expect(m.openLine).toBeNull();
  });
});

describe("external tools", () => {
  it("expands IDEA macros", () => {
    expect(expandMacros("$FileName$ $FileNameWithoutExtension$ $FileExt$ $FileRelativePath$", ctx)).toBe(
      "main.rs main rs src/main.rs",
    );
    expect(expandMacros("$ProjectFileDir$:$LineNumber$:$ColumnNumber$ $Unknown$ $Prompt$", ctx, "x")).toBe(
      "/p:3:5 $Unknown$ x",
    );
  });

  it("builds a run configuration with per-argument expansion", () => {
    const tool = {
      ...DEFAULT_EXTERNAL_TOOL,
      id: "t",
      name: "Fmt",
      program: "rustfmt",
      arguments: `--edition 2021 "$FilePath$"`,
    };
    expect(toolRunConfig(tool, { ...ctx, filePath: "/p/my dir/a.rs" })).toMatchObject({
      id: "external:t",
      command: "rustfmt",
      args: ["--edition", "2021", "/p/my dir/a.rs"],
      cwd: "/p",
    });
  });
});
