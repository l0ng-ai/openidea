import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/workbench/messages", () => ({
  confirm: async () => true,
  confirmChecked: async () => ({ checked: false }),
  ask: async () => ({ button: "cancel", checked: false }),
}));

const { MemoryFs, setProjectFsForTests } = await import("./fs");
const { applyFsChange, currentModel, initProjectTree, loadDir, modeShows, revealPath, setExpanded, useProjectTree } =
  await import("./store");
const { DEFAULT_FILE_NESTING_RULES, setFileNestingConfig } = await import("./fileNesting");

describe("file nesting in the Project view", () => {
  let fs: InstanceType<typeof MemoryFs>;
  beforeEach(() => {
    localStorage.clear();
    fs = new MemoryFs(
      {
        "/p/demo/Button.test.tsx": "x",
        "/p/demo/Button.tsx": "x",
        "/p/demo/handler.go": "x",
        "/p/demo/handler_test.go": "x",
        "/p/demo/orphan_test.go": "x",
        "/p/demo/theme.css": "x",
        "/p/demo/theme.css.map": "x",
        "/p/README.md": "x",
      },
      "/p",
    );
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "proj");
  });
  afterEach(() => {
    setFileNestingConfig({ enabled: false, rules: DEFAULT_FILE_NESTING_RULES });
    initProjectTree(null);
    setProjectFsForTests(null);
  });

  const loadDemo = async () => {
    await loadDir("/p");
    await loadDir("/p/demo");
  };

  const demoLabels = () =>
    currentModel()
      .children.get("/p/demo")!
      .map((n) => n.label);

  it("nests each file once under its parent and keeps orphans flat", async () => {
    await loadDemo();
    setFileNestingConfig({ enabled: true, rules: DEFAULT_FILE_NESTING_RULES });
    expect(demoLabels()).toEqual(["Button.tsx", "handler.go", "orphan_test.go", "theme.css"]);
    const model = currentModel();
    expect(model.children.get("/p/demo/handler.go")!.map((n) => n.label)).toEqual(["handler_test.go"]);
    expect(model.children.get("/p/demo/Button.tsx")!.map((n) => n.label)).toEqual(["Button.test.tsx"]);
    expect(model.children.get("/p/demo/theme.css")!.map((n) => n.label)).toEqual(["theme.css.map"]);
    expect(model.keyOfPath.get("/p/demo/handler_test.go")).toBe("/p/demo/handler_test.go");
    expect(modeShows("/p/demo/handler_test.go")).toBe(true);
  });

  it("restores the flat listing when nesting is switched off", async () => {
    await loadDemo();
    setFileNestingConfig({ enabled: true, rules: DEFAULT_FILE_NESTING_RULES });
    expect(demoLabels()).toHaveLength(4);
    setFileNestingConfig({ enabled: false, rules: DEFAULT_FILE_NESTING_RULES });
    expect(demoLabels()).toEqual([
      "Button.test.tsx",
      "Button.tsx",
      "handler_test.go",
      "handler.go",
      "orphan_test.go",
      "theme.css",
      "theme.css.map",
    ]);
    expect(currentModel().children.has("/p/demo/handler.go")).toBe(false);
  });

  it("expands the parent file when a nested child is revealed", async () => {
    await loadDemo();
    setFileNestingConfig({ enabled: true, rules: DEFAULT_FILE_NESTING_RULES });
    setExpanded(new Set(["/p"]));
    expect(revealPath("/p/demo/handler_test.go")).toBe(true);
    expect(useProjectTree.getState().expanded.has("/p/demo/handler.go")).toBe(true);
    expect(useProjectTree.getState().revealRequest?.path).toBe("/p/demo/handler_test.go");
  });

  it("re-matches after a rename removes the parent", async () => {
    await loadDemo();
    setFileNestingConfig({ enabled: true, rules: DEFAULT_FILE_NESTING_RULES });
    expect(demoLabels()).toHaveLength(4);
    void fs.rename("/p/demo/handler.go", "/p/demo/server.go");
    await applyFsChange({ created: ["/p/demo/server.go"], modified: [], removed: ["/p/demo/handler.go"] });
    expect(demoLabels().sort()).toEqual(["Button.tsx", "handler_test.go", "orphan_test.go", "server.go", "theme.css"]);
    expect(currentModel().children.has("/p/demo/server.go")).toBe(false);
    expect(demoLabels()).not.toContain("handler.go");
  });

  it("nests a new file that matches a * rule", async () => {
    await loadDemo();
    setFileNestingConfig({ enabled: true, rules: [{ parent: ".tsx", child: ".*.tsx" }] });
    fs.nodes.set("/p/demo/Button.tablet.stories.tsx", { kind: "file", size: 1 });
    await applyFsChange({ created: ["/p/demo/Button.tablet.stories.tsx"], modified: [], removed: [] });
    expect(demoLabels()).not.toContain("Button.tablet.stories.tsx");
    expect(
      currentModel()
        .children.get("/p/demo/Button.tsx")!
        .map((n) => n.label),
    ).toEqual(["Button.tablet.stories.tsx", "Button.test.tsx"]);
  });

  it("persists the switch and rules across sessions", () => {
    setFileNestingConfig({ enabled: true, rules: DEFAULT_FILE_NESTING_RULES });
    const stored = JSON.parse(localStorage.getItem("openidea.projectTree.fileNesting")!);
    expect(stored).toEqual({ enabled: true, rules: DEFAULT_FILE_NESTING_RULES });
  });
});
