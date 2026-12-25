import { describe, expect, it } from "vitest";
import { getFileDecoration, setFileDecorations } from "./contributions";

describe("file decorations", () => {
  it("applies subtree decorations to everything below a folder", () => {
    setFileDecorations(
      "vcs",
      new Map([
        ["/p/nested", { color: "red", subtree: true, propagate: true }],
        ["/p/build", { faded: true, subtree: true }],
        ["/p/nested/own.txt", { color: "blue" }],
      ]),
    );
    expect(getFileDecoration("/p/nested/a/b.rs")?.color).toBe("red");
    expect(getFileDecoration("/p/nested/own.txt")?.color).toBe("blue");
    expect(getFileDecoration("/p/build/out/x.o")?.faded).toBe(true);
    expect(getFileDecoration("/p/src/main.rs")).toBeUndefined();
    expect(getFileDecoration("/p")?.color).toBe("red");
    setFileDecorations("vcs", new Map());
    expect(getFileDecoration("/p/nested/a/b.rs")).toBeUndefined();
  });

  it.each(["a.ts", "b.ts"])("keeps the VCS colour on ancestor folders when %s has an error", (file) => {
    const vcs = new Map([["/p/src/a.ts", { color: "blue", propagate: true }]]);
    setFileDecorations("vcs", vcs);
    setFileDecorations("problems", new Map([[`/p/src/${file}`, { error: true, propagate: true }]]));
    for (const dir of ["/p/src", "/p"]) {
      expect(getFileDecoration(dir)).toMatchObject({ color: "blue", error: true });
    }

    setFileDecorations("vcs", new Map());
    expect(getFileDecoration("/p/src")).toEqual({ error: true });
    setFileDecorations("vcs", vcs);
    setFileDecorations("problems", new Map());
    expect(getFileDecoration("/p/src")).toEqual({ color: "blue" });
    setFileDecorations("vcs", new Map());
  });

  it("keeps a plugin note next to the IDE's suffix instead of letting one replace the other", () => {
    setFileDecorations(
      "vcs-root-sync",
      new Map([["/p/core", { suffix: [{ text: "dev" }], suffixColor: "var(--git-local-branch)" }]]),
    );
    setFileDecorations(
      "plugin:shida.git-submodules",
      new Map([["/p/core", { suffix: [{ text: "↑1 ↓2 ✎3" }], tooltip: "/p/core" }]]),
    );
    const merged = getFileDecoration("/p/core");
    expect(merged?.suffix?.map((s) => s.text)).toEqual(["dev", "↑1 ↓2 ✎3"]);
    expect(merged?.suffixColor).toBe("var(--git-local-branch)");
    expect(merged?.tooltip).toBe("/p/core");
    // The same inputs give the same array: a fresh one per call would make a shallow subscriber re-render forever.
    expect(getFileDecoration("/p/core")?.suffix).toBe(merged?.suffix);
    setFileDecorations("vcs-root-sync", new Map());
    setFileDecorations("plugin:shida.git-submodules", new Map());
  });

  it("puts the plugin note after the IDE's part whichever provider arrives first", () => {
    setFileDecorations("plugin:shida.git-submodules", new Map([["/p/core", { suffix: [{ text: "note" }] }]]));
    setFileDecorations("vcs", new Map([["/p/core", { suffix: [{ text: "main" }] }]]));
    expect(getFileDecoration("/p/core")?.suffix?.map((s) => s.text)).toEqual(["main", "note"]);
    // A plugin note with no IDE part is unchanged.
    setFileDecorations("plugin:shida.git-submodules", new Map([["/p/only", { suffix: [{ text: "note" }] }]]));
    expect(getFileDecoration("/p/only")?.suffix?.map((s) => s.text)).toEqual(["note"]);
    setFileDecorations("vcs", new Map());
    setFileDecorations("plugin:shida.git-submodules", new Map());
  });
});
