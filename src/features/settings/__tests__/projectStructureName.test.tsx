import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Settings } from "@/platform/ipc";

const rename = vi.fn();
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      projectRename: (name: string) => rename(name),
      menuRefresh: vi.fn(async () => {}),
      sdkDetect: vi.fn(async () => ({ status: "ok", data: [] })),
      settingsSet: vi.fn(async () => ({ status: "ok", data: {} })),
      settingsGet: vi.fn(async () => ({})),
      settingsGetGlobal: vi.fn(async () => ({})),
    },
  };
});

import { useProject } from "@/platform/project";
import { DEFAULT_SETTINGS } from "../model/schema";
import { applySettings, openProjectStructure, useSettingsDialog } from "../model/staging";
import { ProjectStructureDialog } from "../languages/ProjectStructurePage";

beforeEach(() => {
  rename.mockReset();
  useProject.setState({
    settings: structuredClone(DEFAULT_SETTINGS) as Settings,
    project: { name: "backend", root: "/work/a/backend" } as never,
  });
  render(<ProjectStructureDialog />);
  act(() => openProjectStructure("project"));
});

afterEach(() => {
  act(() => useSettingsDialog.setState({ projectStructureOpen: false }));
  useProject.setState({ project: null, settings: null });
});

describe("Project Structure › Project name (#9216)", () => {
  it("renames the project when the dialog applies, as File › Rename Project does", async () => {
    const field = screen.getByLabelText("Project name") as HTMLInputElement;
    expect(field.value).toBe("backend");
    expect(field.placeholder).toBe("backend");
    fireEvent.change(field, { target: { value: "a-backend" } });
    expect(rename).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled();
    rename.mockResolvedValue({
      status: "ok",
      data: { name: "a-backend", root: "/work/a/backend", settings: DEFAULT_SETTINGS },
    });
    await act(async () => {
      await applySettings();
    });
    expect(rename).toHaveBeenCalledWith("a-backend");
    expect(useProject.getState().project?.name).toBe("a-backend");
    expect((screen.getByLabelText("Project name") as HTMLInputElement).value).toBe("a-backend");
  });
});
