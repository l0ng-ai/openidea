import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ProjectInfo, RunConfig } from "@/platform/ipc";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  activeCMakeProfile,
  CMakeProfileChooser,
  selectCMakeProfile,
  toggleCMakeProfiles,
  useCMakeProfiles,
} from "./CMakeProfileChooser";
import { resetRuns, useRun } from "./store";
import { ConfigForm } from "./ConfigForm";
import { upsertConfig, userConfigs } from "./configs";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      cmakeProfiles: vi.fn(async () => ({
        status: "ok",
        data: {
          profiles: [
            { name: "Debug", enabled: true },
            { name: "Off", enabled: false },
            { name: "dev", enabled: true, preset: { configure: "dev" } },
          ],
          presetsError: null,
        },
      })),
      settingsSet: vi.fn(async () => ({ status: "ok", data: { cmake: { activeProfile: "dev" } } })),
    },
  };
});

const cmake = (profile: string): RunConfig => ({
  id: "cmake:profile:build",
  name: "CMake Build",
  kind: "cmake",
  command: "cmake",
  args: ["--build", "build"],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
  params: { cmakeProfile: profile },
});

beforeEach(() => {
  resetRuns();
  useCMakeProfiles.setState({ open: false, profiles: null, problem: null });
  useProject.setState({ project: { root: "/p" } as ProjectInfo });
});
afterEach(cleanup);

it("shows the active profile only in projects whose configurations come from one", () => {
  useRun.setState({ configs: [{ ...cmake("x"), params: {} }] });
  const { container } = render(<CMakeProfileChooser />);
  expect(container).toBeEmptyDOMElement();
  act(() => useRun.setState({ configs: [cmake("Debug")] }));
  expect(screen.getByRole("button", { name: "CMake profile: Debug" })).toBeInTheDocument();
  expect(activeCMakeProfile([cmake("Release")])).toBe("Release");
});

it("lists the enabled profiles and switches the active one", async () => {
  useRun.setState({ configs: [cmake("Debug")] });
  render(<CMakeProfileChooser />);
  await act(() => toggleCMakeProfiles());
  expect(useCMakeProfiles.getState().profiles?.map((p) => p.name)).toEqual(["Debug", "dev"]);
  expect(screen.getByRole("menuitemcheckbox", { name: "Debug" })).toHaveAttribute("aria-checked", "true");
  expect(screen.queryByText("Off")).toBeNull();
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "dev" }));
  await act(() => selectCMakeProfile("dev"));
  expect(commands.settingsSet).toHaveBeenCalledWith("project", "cmake.activeProfile", JSON.stringify("dev"));
  expect(useCMakeProfiles.getState().open).toBe(false);
});

it("keeps the active profile when saving edited arguments for a detected target build", () => {
  const build = {
    ...cmake("Debug"),
    id: "cmake:profile:target:main:build",
    name: "Build main",
    args: ["--build", "build", "--target", "main", "--config", "Debug", "-j", "12"],
    params: { cmakeProfile: "Debug", cmakeTargetKind: "EXECUTABLE", cmakeToolchain: "System" },
  };
  const changed = vi.fn<(config: RunConfig) => void>();
  render(<ConfigForm config={build} all={[build]} type={undefined} errors={{}} onChange={changed} modifyRequest={0} />);
  fireEvent.change(screen.getByRole("textbox", { name: "Arguments" }), {
    target: { value: "--build build --target main --config Debug -j 6" },
  });
  const saved = userConfigs(upsertConfig([build], changed.mock.calls[0]![0]));
  expect(saved).toEqual([{ ...build, detected: false, args: [...build.args.slice(0, -1), "6"] }]);
});
