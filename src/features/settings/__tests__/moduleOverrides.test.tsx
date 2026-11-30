import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { commands, type Settings } from "@/platform/ipc";

const open = vi.fn();
const imported = vi.fn();
const fsReadDir = vi.fn(async (_path: string) => ({
  status: "ok",
  data: [] as Array<{ name: string; path: string; kind: string }>,
}));

vi.mock("@/platform/dialog", () => ({ open: (...args: unknown[]) => open(...args) }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      fsReadDir: (path: string) => fsReadDir(path),
      settingsSet: vi.fn(async () => ({ status: "ok", data: {} })),
      settingsGet: vi.fn(async () => ({})),
      settingsGetGlobal: vi.fn(async () => ({})),
      buildModel: vi.fn(async () => ({ status: "error", error: "no build model" })),
    },
  };
});

import { registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { DEFAULT_SETTINGS } from "../model/schema";
import { openModuleSettings, openProjectStructure, useSettingsDialog } from "../model/staging";
import { ProjectStructureDialog, moduleOfPath } from "../languages/ProjectStructurePage";
import { useContextMenuStore } from "@/ui/Menu";

/** The Modules toolbar's + menu, then its `label` entry. */
function addMenuItem(label: string) {
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  const item = useContextMenuStore.getState().menu?.items.find((i) => "label" in i && i.label === label) as
    | { run?: () => void }
    | undefined;
  expect(item?.run).toBeDefined();
  item!.run!();
}

let disposeAction: () => void = () => {};

beforeEach(() => {
  open.mockReset();
  imported.mockReset();
  fsReadDir.mockReset();
  fsReadDir.mockResolvedValue({ status: "ok", data: [] });
  useProject.setState({
    settings: structuredClone(DEFAULT_SETTINGS) as Settings,
    project: { name: "demo", root: "/project" } as never,
  });
  setContext("projectOpen", true);
  setContext("workspaceOpen", false);
  disposeAction = registerAction({
    id: "maven.importExternal",
    title: "Import Module from Existing Sources",
    when: "projectOpen && !workspaceOpen",
    run: () => imported(),
  });
  render(<ProjectStructureDialog />);
  act(() => openProjectStructure("modules"));
});

afterEach(() => {
  disposeAction();
  act(() => useSettingsDialog.setState({ projectStructureOpen: false }));
  useProject.setState({ project: null, settings: null });
  setContext("projectOpen", false);
});

describe("Project Structure module overrides", () => {
  it("keeps an outside directory out of module overrides and names the import action", async () => {
    open.mockResolvedValue("/sibling/B");
    await act(async () => {
      addMenuItem("Add Module Overrides…");
    });
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ directory: true, title: "Select Module Directory", defaultPath: "/project" }),
    );
    const note = screen.getByText(/Module overrides only apply to a directory inside the opened project/);
    expect(note).toHaveTextContent("Import Module from Existing Sources");
    expect(screen.queryByText("B")).not.toBeInTheDocument();
    expect(imported).not.toHaveBeenCalled();
  });

  it("still stores an in-project directory as a module override", async () => {
    open.mockResolvedValue("/project/mod");
    await act(async () => {
      addMenuItem("Add Module Overrides…");
    });
    expect(screen.queryByText(/Module overrides only apply/)).not.toBeInTheDocument();
    expect(screen.getAllByText("mod").length).toBeGreaterThan(0);
  });

  it("imports an external Maven project from this page without the directory override picker", async () => {
    await act(async () => {
      addMenuItem("Import Module from Existing Sources…");
    });
    expect(imported).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });

  it("selects the innermost module holding a path, like IDEA's Open Module Settings", () => {
    const mods = [{ key: "." }, { key: "a" }, { key: "a/b" }, { key: "ab" }];
    expect(moduleOfPath(mods, "a/b/src/X.java")).toBe("a/b");
    expect(moduleOfPath(mods, "a/c")).toBe("a");
    expect(moduleOfPath(mods, "ab")).toBe("ab");
    expect(moduleOfPath(mods, "abc/x")).toBe(".");
    expect(moduleOfPath(mods, "")).toBe(".");
  });

  it("opens Modules on the module of the given path and keeps a later manual pick", async () => {
    open.mockResolvedValue("/project/mod");
    await act(async () => {
      addMenuItem("Add Module Overrides…");
    });
    // Module list rows read "<name><build tool>".
    const row = (name: string) => screen.getByRole("button", { name: `${name}custom` });
    const isActive = (name: string) => /sideItemActive/.test(row(name).className);
    fireEvent.click(row("demo"));
    expect(isActive("demo")).toBe(true);
    act(() => openModuleSettings("/project/mod/src/A.java"));
    expect(useSettingsDialog.getState().projectStructureSection).toBe("modules");
    expect(isActive("mod")).toBe(true);
    fireEvent.click(row("demo"));
    expect(useSettingsDialog.getState().projectStructureModule).toBeNull();
    expect(isActive("demo")).toBe(true);
  });

  it("keeps Artifacts read-only when Maven or Gradle packs the project", async () => {
    act(() => useSettingsDialog.setState({ projectStructureOpen: false }));
    vi.mocked(commands.buildModel).mockResolvedValue({
      status: "ok",
      data: { maven: { projects: [] }, gradle: [] },
    } as never);
    try {
      await act(async () => openProjectStructure("artifacts"));
      expect(await screen.findByText(/built by Maven or Gradle/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "JAR" })).toBeDisabled();
    } finally {
      vi.mocked(commands.buildModel).mockResolvedValue({ status: "error", error: "no build model" } as never);
    }
  });

  it("supports Shift and Meta/Ctrl multi-select folder marking in Module Sources", async () => {
    act(() => useSettingsDialog.setState({ projectStructureOpen: false }));
    fsReadDir.mockImplementation(async (path: string) => {
      if (path === "/project") {
        return {
          status: "ok",
          data: ["aps", "bi", "cs"].map((name) => ({ name, path: `/project/${name}`, kind: "dir" })),
        };
      }
      return { status: "ok", data: [] };
    });
    await act(async () => openProjectStructure("modules"));

    const tree = screen.getByRole("tree", { name: "Content root" });
    expect(tree).toHaveAttribute("aria-multiselectable", "true");
    const aps = await within(tree).findByRole("treeitem", { name: "aps" });
    const bi = within(tree).getByRole("treeitem", { name: "bi" });
    const cs = within(tree).getByRole("treeitem", { name: "cs" });

    // Shift+click selects a range and marks all three directories as Sources at once.
    fireEvent.mouseDown(aps, { button: 0 });
    fireEvent.mouseDown(cs, { button: 0, shiftKey: true });
    expect(aps).toHaveAttribute("aria-selected", "true");
    expect(bi).toHaveAttribute("aria-selected", "true");
    expect(cs).toHaveAttribute("aria-selected", "true");

    const markBar = screen.getByRole("toolbar", { name: "Mark as" });
    const sourcesBtn = within(markBar).getByRole("button", { name: "Sources" });
    expect(sourcesBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(sourcesBtn);

    const marked = screen.getByRole("region", { name: "Marked folders" });
    expect(within(marked).getByText("Source Folders")).toBeInTheDocument();
    expect(within(marked).getByRole("button", { name: "Unmark aps" })).toBeInTheDocument();
    expect(within(marked).getByRole("button", { name: "Unmark bi" })).toBeInTheDocument();
    expect(within(marked).getByRole("button", { name: "Unmark cs" })).toBeInTheDocument();
    expect(sourcesBtn).toHaveAttribute("aria-pressed", "true");

    // Clicking Sources again unmarks the whole selection.
    fireEvent.click(sourcesBtn);
    expect(within(marked).queryByText("Source Folders")).not.toBeInTheDocument();

    // Meta/Ctrl toggle selects non-contiguous folders and marks them Excluded.
    fireEvent.mouseDown(aps, { button: 0 });
    fireEvent.mouseUp(aps, { button: 0 });
    fireEvent.mouseDown(cs, { button: 0, metaKey: true });
    fireEvent.mouseUp(cs, { button: 0, metaKey: true });
    expect(aps).toHaveAttribute("aria-selected", "true");
    expect(bi).toHaveAttribute("aria-selected", "false");
    expect(cs).toHaveAttribute("aria-selected", "true");

    fireEvent.click(within(markBar).getByRole("button", { name: "Excluded" }));
    expect(within(marked).getByText("Excluded Folders")).toBeInTheDocument();
    expect(within(marked).getByRole("button", { name: "Unmark aps" })).toBeInTheDocument();
    expect(within(marked).queryByRole("button", { name: "Unmark bi" })).not.toBeInTheDocument();
    expect(within(marked).getByRole("button", { name: "Unmark cs" })).toBeInTheDocument();

    // Selecting only the project root keeps Excluded disabled; Shift-selecting root + subfolder excludes only the subfolder.
    const rootItem = within(tree).getByRole("treeitem", { name: /demo/ });
    fireEvent.mouseDown(rootItem, { button: 0 });
    fireEvent.mouseUp(rootItem, { button: 0 });
    expect(within(markBar).getByRole("button", { name: "Excluded" })).toBeDisabled();
    fireEvent.mouseDown(bi, { button: 0, shiftKey: true });
    fireEvent.mouseUp(bi, { button: 0, shiftKey: true });
    expect(within(markBar).getByRole("button", { name: "Excluded" })).toBeEnabled();
    fireEvent.click(within(markBar).getByRole("button", { name: "Excluded" }));
    expect(within(marked).getByRole("button", { name: "Unmark bi" })).toBeInTheDocument();
    expect(within(marked).queryByRole("button", { name: "Unmark demo" })).not.toBeInTheDocument();
  });
});
