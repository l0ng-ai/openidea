import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EditorView } from "@codemirror/view";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { runGutter } from "./runGutter";
import { useRun } from "./store";

const ROOT = "/work/app";

describe("runGutter", () => {
  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [] });
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [] });
  });

  it("rescans when the run configurations load after the editor opened", async () => {
    const path = `${ROOT}/src/bin/tool/main.rs`;
    const view = new EditorView({
      doc: "fn main() {}\n",
      parent: document.body,
      extensions: [iconAreaExtension, runGutter({ doc: 1, path, language: "rust", uiMode: null, readOnly: false })],
    });
    const run = () => view.dom.querySelector('[role="button"][aria-label^="Run"]');
    try {
      await new Promise((r) => setTimeout(r, 20));
      expect(run()).toBeNull();
      const tool: RunConfig = {
        id: "cargo:run:tool",
        name: "cargo run tool",
        kind: "cargo",
        command: "cargo",
        args: ["run", "--bin", "tool"],
        cwd: null,
        env: {},
        detected: true,
        isTest: false,
        debugAdapter: "codelldb",
      };
      useRun.setState({ configs: [tool] });
      await expect.poll(run).not.toBeNull();
    } finally {
      view.destroy();
    }
  });
});
