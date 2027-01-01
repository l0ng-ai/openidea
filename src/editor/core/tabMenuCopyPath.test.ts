import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MenuItem } from "@/ui";
import { useProject } from "@/platform/project";
import type { Tab, TabsState } from "./model/tabs";

const { openCopyPathChooser, executeAction, enabled } = vi.hoisted(() => ({
  openCopyPathChooser: vi.fn(),
  executeAction: vi.fn(async () => undefined),
  enabled: { value: true },
}));
vi.mock("./copyPathChooser", () => ({ openCopyPathChooser }));
vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction,
  getAction: (id: string) => (id === "editor.copyPathReference" ? { id } : undefined),
  isActionEnabled: () => enabled.value,
}));

const { buildTabContextMenu } = await import("./contextMenus");
type TabMenuHost = Parameters<typeof buildTabContextMenu>[0];

const tab = (id: string, path: string): Tab => ({
  id,
  input: { kind: "text", key: path, path },
  preview: false,
  pinned: false,
});

function runCopyPath(active: string, clicked: Tab) {
  const tabs = [tab("a", "/p/A.java"), tab("b", "/p/B.java")];
  const state = {
    layout: { kind: "pane", id: "p1" },
    panes: { p1: { id: "p1", tabs, active, mru: [active] } },
    activePane: "p1",
    closed: [],
  } as unknown as TabsState;
  useProject.setState({ project: { root: "/p" } as never });
  const host = {
    tabsState: () => state,
    tabText: () => undefined,
    canReturnTab: () => false,
  } as unknown as TabMenuHost;
  const copy = buildTabContextMenu(host, "p1", clicked).find(
    (item): item is MenuItem & { run: () => void } => "label" in item && item.label === "Copy Path/Reference…",
  );
  expect(copy && "submenu" in copy && copy.submenu).toBeFalsy();
  copy!.run();
}

beforeEach(() => {
  openCopyPathChooser.mockClear();
  executeAction.mockClear();
  enabled.value = true;
});

describe("the tab menu's Copy Path/Reference… (#10423)", () => {
  it("opens the active editor's chooser, with its line-number rows and reference", () => {
    runCopyPath("a", tab("a", "/p/A.java"));
    expect(executeAction).toHaveBeenCalledWith("editor.copyPathReference", "center");
    expect(openCopyPathChooser).not.toHaveBeenCalled();
  });

  it("previews the file's paths for another tab, whose caret the line rows cannot read", () => {
    runCopyPath("a", tab("b", "/p/B.java"));
    expect(executeAction).not.toHaveBeenCalled();
    const [, rows, ctx] = openCopyPathChooser.mock.calls[0]!;
    expect(rows.map((r: { id: string }) => r.id)).toEqual([
      "project.copyAbsolutePath",
      "project.copyFileName",
      "project.copyRelativePath",
      "project.copySourceRootPath",
    ]);
    expect(rows[0].preview).toBe("/p/B.java");
    expect(ctx).toEqual({ paths: ["/p/B.java"] });
    rows[1].run();
    expect(executeAction).toHaveBeenCalledWith("project.copyFileName", "/p/B.java");
  });

  it("uses the file's chooser when the active tab has no text editor", () => {
    enabled.value = false;
    runCopyPath("a", tab("a", "/p/A.java"));
    expect(openCopyPathChooser).toHaveBeenCalledOnce();
  });
});
