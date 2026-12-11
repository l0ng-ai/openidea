import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { TextEdit } from "@/bindings";
import { commands } from "@/platform/ipc";
import { setInvokeRoute } from "@/platform/tauriCore";
import { optimizeSnapshotImports } from "./actions";

const ok = (data: TextEdit[]) => Promise.resolve({ status: "ok" as const, data });
const at = (line: number, col: number) => ({ line, col });
const view = (doc: string) => new EditorView({ state: EditorState.create({ doc }) });

describe("optimizeSnapshotImports", () => {
  beforeEach(() => setInvokeRoute(() => null));
  afterEach(() => {
    setInvokeRoute(null);
    vi.restoreAllMocks();
  });

  it("organizes the merge result's imports as the file it will be", async () => {
    const text = "import b.B;\nimport a.A;\nclass C {}\n";
    const source = vi
      .spyOn(commands, "lspSourceActionText")
      .mockImplementation(() =>
        ok([{ range: { start: at(0, 0), end: at(2, 0) }, new_text: "import a.A;\nimport b.B;\n" }]),
      );
    const v = view(text);
    await optimizeSnapshotImports(v, "/p/C.java");
    expect(source).toHaveBeenCalledWith("/p/C.java", text, "source.organizeImports", expect.anything());
    expect(v.state.doc.toString()).toBe("import a.A;\nimport b.B;\nclass C {}\n");
    v.destroy();
  });

  it("removes unused TypeScript imports, then sorts the rest", async () => {
    const text = 'import { b } from "b";\nimport { unused } from "u";\nimport { a } from "a";\na(b);\n';
    const kinds: string[] = [];
    vi.spyOn(commands, "lspSourceActionText").mockImplementation((_path, current, kind) => {
      kinds.push(kind);
      if (kind === "source.removeUnusedImports")
        return ok([{ range: { start: at(1, 0), end: at(2, 0) }, new_text: "" }]);
      // Asked about the text without the unused import.
      expect(current).toBe('import { b } from "b";\nimport { a } from "a";\na(b);\n');
      return ok([
        { range: { start: at(0, 0), end: at(2, 0) }, new_text: 'import { a } from "a";\nimport { b } from "b";\n' },
      ]);
    });
    const v = view(text);
    await optimizeSnapshotImports(v, "/p/c.ts");
    expect(kinds).toEqual(["source.removeUnusedImports", "source.organizeImports"]);
    expect(v.state.doc.toString()).toBe('import { a } from "a";\nimport { b } from "b";\na(b);\n');
    v.destroy();
  });

  it("drops the edits when the result changed meanwhile", async () => {
    const v = view("import b.B;\nimport a.A;\n");
    vi.spyOn(commands, "lspSourceActionText").mockImplementation(() => {
      v.dispatch({ changes: { from: 0, insert: "// typed\n" } });
      return ok([{ range: { start: at(0, 0), end: at(0, 0) }, new_text: "x" }]);
    });
    await optimizeSnapshotImports(v, "/p/C.java");
    expect(v.state.doc.toString()).toBe("// typed\nimport b.B;\nimport a.A;\n");
    v.destroy();
  });
});
