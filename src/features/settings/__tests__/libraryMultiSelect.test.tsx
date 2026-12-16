import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Settings } from "@/platform/ipc";

const choosePaths = vi.hoisted(() => vi.fn(async (_opts: unknown) => [] as string[]));
vi.mock("@/platform/choosePath", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/choosePath")>()),
  choosePaths,
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: unknown = null;
  },
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      settingsSet: vi.fn(async () => ({ status: "ok", data: {} })),
      settingsGet: vi.fn(async () => ({})),
      settingsGetGlobal: vi.fn(async () => ({})),
      sdkProjectLibraries: vi.fn(async () => ({ status: "ok", data: [] })),
      cancelRequest: vi.fn(async () => ({ status: "ok", data: null })),
    },
  };
});

import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { useContextMenuStore } from "@/ui/Menu";
import { DEFAULT_SETTINGS } from "../model/schema";
import { openProjectStructure, stagedValue, useSettingsDialog } from "../model/staging";
import { ProjectStructureDialog } from "../languages/ProjectStructurePage";

function menuItem(button: string, label: string) {
  fireEvent.click(screen.getByRole("button", { name: button }));
  const item = useContextMenuStore.getState().menu?.items.find((i) => "label" in i && i.label === label) as
    | { run?: () => void }
    | undefined;
  expect(item?.run).toBeDefined();
  act(() => item!.run!());
}

const libraries = () =>
  stagedValue(useSettingsDialog.getState(), "project", "projectStructure.libraries") as
    | { name: string; classes: string[] }[]
    | undefined;

beforeEach(() => {
  choosePaths.mockReset();
  useProject.setState({
    settings: structuredClone(DEFAULT_SETTINGS) as Settings,
    project: { name: "app", root: "/project" } as never,
  });
  setContext("projectOpen", true);
  render(<ProjectStructureDialog />);
  act(() => openProjectStructure("libraries"));
});

afterEach(() => {
  act(() => useSettingsDialog.setState({ projectStructureOpen: false }));
  useProject.setState({ project: null, settings: null });
  setContext("projectOpen", false);
});

it("makes one library of several chosen JARs and folders, and attaches several roots at once", async () => {
  choosePaths.mockResolvedValueOnce(["/project/lib/a.jar", "/project/lib/ext", "/opt/b.jar"]);
  menuItem("New Project Library", "JAR or Directory…");
  await waitFor(() =>
    expect(libraries()).toEqual([
      expect.objectContaining({ name: "a", classes: ["lib/a.jar", "lib/ext", "/opt/b.jar"] }),
    ]),
  );
  expect(choosePaths).toHaveBeenCalledWith(expect.objectContaining({ directory: false, allowDirectory: true }));

  choosePaths.mockResolvedValueOnce(["/project/lib/a.jar", "/project/lib/c.jar", "/project/lib/d.jar"]);
  menuItem("Attach Library Root", "JAR or Directory…");
  await waitFor(() =>
    expect(libraries()?.[0]?.classes).toEqual(["lib/a.jar", "lib/ext", "/opt/b.jar", "lib/c.jar", "lib/d.jar"]),
  );
});
