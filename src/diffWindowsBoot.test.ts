import type { ComponentType } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const steps = vi.hoisted(() => [] as Array<[string, () => unknown]>);
const activateDiffLsp = vi.hoisted(() => () => () => {});

vi.mock("./windowBoot", () => ({
  activateList: (_window: string, list: Array<[string, () => unknown]>) => steps.push(...list),
}));
vi.mock("./editor/lsp", () => ({ activateDiffLsp }));
vi.mock("./platform/keymap", async (original) => ({
  ...(await original<typeof import("./platform/keymap")>()),
  installKeyboardDispatcher: () => {},
}));

// Every window without the workbench whose diff panes show a file's working copy: without the
// LSP diff add-ons those panes lose semantic colours, quick docs and ⌘-click navigation.
type Boot = (parent: string) => ComponentType;
let boots: Record<"diff" | "comparison" | "deployment" | "editor", Boot>;

let vim: () => unknown;

describe("windows showing diffs", () => {
  beforeAll(async () => {
    // One after another: loaded together on a busy machine, some got the real LSP module, not the mock.
    const diff = await import("./diffWindowBoot");
    const comparison = await import("./comparisonWindowBoot");
    const deployment = await import("./deploymentWindowBoot");
    const editor = await import("./editorWindowBoot");
    vim = (await import("./features/vim")).activate;
    boots = {
      editor: editor.bootEditorWindow,
      diff: diff.bootDiffWindow,
      comparison: comparison.bootComparisonWindow,
      deployment: deployment.bootDeploymentWindow,
    };
  }, 60_000);
  beforeEach(() => void steps.splice(0));

  it.each(["diff", "comparison", "deployment"] as const)(
    "%s window starts the diff panes' language features",
    (name) => {
      boots[name]("main");
      expect(steps.map(([, run]) => run)).toContain(activateDiffLsp);
    },
  );

  it.each(["diff", "comparison", "deployment", "editor"] as const)("%s window starts Vim mode", (name) => {
    boots[name]("main");
    expect(steps.map(([, run]) => run)).toContain(vim);
  });
});
