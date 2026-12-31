import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Settings } from "@/platform/ipc";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    commands: {
      ...real.commands,
      sdkDetect: vi.fn(async () => ({ status: "ok", data: [] })),
      settingsSet: vi.fn(async () => ({ status: "ok", data: {} })),
      settingsGet: vi.fn(async () => ({})),
      settingsGetGlobal: vi.fn(async () => ({})),
      buildModel: vi.fn(async () => ({ status: "ok", data: { maven: null, gradle: [], sbt: [] } })),
      runTomcatArtifacts: vi.fn(async () => ({ status: "ok", data: [] })),
    },
  };
});

import { useProject } from "@/platform/project";
import { DEFAULT_SETTINGS } from "../model/schema";
import { applySettings, openProjectStructure, useSettingsDialog } from "../model/staging";
import { ProjectStructureDialog } from "../languages/ProjectStructurePage";

beforeEach(() => {
  useProject.setState({
    settings: structuredClone(DEFAULT_SETTINGS) as Settings,
    project: { name: "app", root: "/work/app" } as never,
  });
  render(<ProjectStructureDialog />);
  act(() => openProjectStructure("artifacts"));
});

afterEach(() => {
  act(() => useSettingsDialog.setState({ projectStructureOpen: false }));
  useProject.setState({ project: null, settings: null });
});

describe("Project Structure › Artifacts JAR library mode (#14648)", () => {
  it("toggles extractLibraries for JAR artifacts and hides the option for WAR artifacts", async () => {
    fireEvent.click(screen.getByRole("button", { name: "JAR" }));

    const modeTrigger = screen.getByRole("button", { name: "JAR files from libraries" });
    expect(modeTrigger).toHaveTextContent("Copy to the output directory and link via manifest");

    fireEvent.click(modeTrigger);
    fireEvent.click(screen.getByRole("option", { name: "Extract to the target JAR" }));
    expect(modeTrigger).toHaveTextContent("Extract to the target JAR");
    expect(
      screen.getByText("Library classes and resources are unpacked into the target JAR (self-contained)."),
    ).toBeInTheDocument();

    const set = vi.fn(async (_scope: string, key: string, value: string) => {
      const next = structuredClone(DEFAULT_SETTINGS) as Settings;
      if (key === "projectStructure.artifacts") {
        next.projectStructure = { ...next.projectStructure, artifacts: JSON.parse(value) };
      }
      return next;
    });
    await act(async () => {
      expect(await applySettings({ backend: true, set, setSecret: async () => {}, reload: async () => {} })).toBe(true);
    });
    const savedCall = set.mock.calls.find(([, key]) => key === "projectStructure.artifacts");
    expect(savedCall).toBeDefined();
    const savedArtifacts = JSON.parse(savedCall![2]) as Array<{ extractLibraries?: boolean }>;
    expect(savedArtifacts[0]?.extractLibraries).toBe(true);

    // Switching to WAR hides the JAR-only library packaging option.
    const typeTrigger = screen.getByRole("button", { name: "Artifact type" });
    fireEvent.click(typeTrigger);
    fireEvent.click(screen.getByRole("option", { name: "WAR Archive" }));
    expect(screen.queryByRole("button", { name: "JAR files from libraries" })).toBeNull();
  });
});
