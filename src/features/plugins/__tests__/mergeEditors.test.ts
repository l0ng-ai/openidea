import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginInfo } from "@/bindings";
import { useMergeEditors } from "@/workbench/contributions";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { projectMergeEditor, type MergeEditorDecl } from "../mergeEditors";

afterEach(() => setPluginsBackend(null));

const plugin = { id: "acme.merge", name: "Acme Merge" } as PluginInfo;
const project = (decl: MergeEditorDecl) =>
  projectMergeEditor({ pluginId: plugin.id, point: "mergeEditor", key: decl.command, decl }, { plugin, index: 0 });

describe("a plugin's merge editor", () => {
  it("is a choice named after its plugin while the contribution is projected", () => {
    const dispose = project({ command: "open" });
    expect(useMergeEditors.getState().editors.get("acme.merge")).toMatchObject({
      id: "acme.merge",
      label: "Acme Merge",
    });
    dispose();
    expect(useMergeEditors.getState().editors.has("acme.merge")).toBe(false);
  });

  it("runs its command with the conflicted file as the argument and the selected path", async () => {
    const runCommand = vi.fn(async () => null);
    setPluginsBackend({ ...createMemoryPluginsBackend([]), runCommand });
    const dispose = project({ command: "open" });
    await useMergeEditors.getState().editors.get("acme.merge")!.open("/p/src/a.ts");
    expect(runCommand).toHaveBeenCalledWith("acme.merge", "open", "/p/src/a.ts", null, ["/p/src/a.ts"]);
    dispose();
  });

  it("takes the files its `when` clause accepts, with the file as the resource", () => {
    const dispose = project({ command: "open", when: "resourceExtname != .lock" });
    const editor = useMergeEditors.getState().editors.get("acme.merge")!;
    expect(editor.accepts("/p/src/a.ts")).toBe(true);
    expect(editor.accepts("/p/pnpm.lock")).toBe(false);
    dispose();
    const all = project({ command: "open" });
    expect(useMergeEditors.getState().editors.get("acme.merge")!.accepts("/p/pnpm.lock")).toBe(true);
    all();
  });
});
