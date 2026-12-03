import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Settings } from "@/platform/ipc";

const readDir = vi.fn();
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const project = (dir: string, artifactId: string, projectRoot?: string) => ({
    projectRoot,
    pom: `${dir ? `${dir}/` : ""}pom.xml`,
    dir,
    artifactId,
    displayName: artifactId,
  });
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      settingsSet: vi.fn(async () => ({ status: "ok", data: {} })),
      settingsGet: vi.fn(async () => ({})),
      settingsGetGlobal: vi.fn(async () => ({})),
      fsReadDir: (path: string) => readDir(path),
      // A project attached to the window reports its modules by absolute path.
      buildModel: vi.fn(async () => ({
        status: "ok",
        data: {
          maven: {
            projects: [project("", "app"), project("/work/api", "api", "/work/api")],
            profiles: [],
          },
          gradle: [],
        },
      })),
    },
  };
});

import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { DEFAULT_SETTINGS } from "../model/schema";
import { openProjectStructure, useSettingsDialog } from "../model/staging";
import { ProjectStructureDialog } from "../languages/ProjectStructurePage";

beforeEach(() => {
  readDir.mockReset();
  readDir.mockImplementation(async (path: string) =>
    path === "/work/api"
      ? { status: "ok", data: [{ name: "src", path: "/work/api/src", kind: "dir" }] }
      : { status: "ok", data: [] },
  );
  useProject.setState({
    settings: structuredClone(DEFAULT_SETTINGS) as Settings,
    project: { name: "app", root: "/project" } as never,
  });
  setContext("projectOpen", true);
  render(<ProjectStructureDialog />);
  act(() => openProjectStructure("modules"));
});

afterEach(() => {
  act(() => useSettingsDialog.setState({ projectStructureOpen: false }));
  useProject.setState({ project: null, settings: null });
  setContext("projectOpen", false);
});

it("lists the folders of a module of an attached project", async () => {
  fireEvent.click(await screen.findByText("api"));
  expect(await screen.findByText("src")).toBeInTheDocument();
  expect(readDir).toHaveBeenCalledWith("/work/api");
  expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
});

it("shows an unreadable module folder as empty instead of loading forever", async () => {
  readDir.mockImplementation(async () => ({ status: "error", error: { kind: "notFound", message: "gone" } }));
  fireEvent.click(await screen.findByText("api"));
  await waitFor(() => expect(readDir).toHaveBeenCalledWith("/work/api"));
  await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
});
