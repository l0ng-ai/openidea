import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { UnrealTargets } from "@/bindings";
import { registerActions } from "@/platform/actions";
import { call, commands, type ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { selectUnrealTarget, toggleUnrealTargets, UnrealTargetChooser, type UnrealChoice } from "./UnrealTargetChooser";

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  const fake = {
    ...real.commands,
    unrealTargets: vi.fn((query: boolean) => ({ query })),
    settingsSet: vi.fn((...args: string[]) => ({ args })),
  };
  return { ...real, commands: fake, call: vi.fn() };
});

const win64 = { name: "Win64", configurations: ["DebugGame", "Development"] as UnrealTargets["configuration"][] };
const editor = { name: "ProbeEditor", kind: "editor" as const, platforms: [win64] };
const game = { name: "Probe", kind: "game" as const, platforms: [win64, { ...win64, name: "Android" }] };
const read: UnrealTargets = {
  targets: [editor],
  target: "ProbeEditor",
  platform: "Win64",
  configuration: "Development",
};
const project = { root: "/p", unreal: { engine: null } } as ProjectInfo;
let dispose: () => void;

beforeEach(() => {
  vi.mocked(call).mockImplementation(async (request) =>
    "args" in (request as object)
      ? {}
      : (request as unknown as { query: boolean }).query
        ? { ...read, targets: [game, editor] }
        : read,
  );
  useProject.setState({ project, settings: null });
  dispose = registerActions([
    { id: "run.unrealChooseTarget", title: "Choose", run: () => void toggleUnrealTargets() },
    { id: "run.unrealSelectTarget", title: "Use", run: ({ arg }) => selectUnrealTarget(arg as UnrealChoice) },
  ]);
});
afterEach(() => {
  cleanup();
  dispose();
  vi.clearAllMocks();
  useProject.setState({ project: null, settings: null });
});

it("shows what is built, and saves what is picked from the targets UnrealBuildTool lists", async () => {
  render(<UnrealTargetChooser />);
  const button = await screen.findByRole("button", { name: "Unreal target: ProbeEditor · Development" });
  expect(vi.mocked(commands.unrealTargets).mock.calls).toEqual([[false]]);
  fireEvent.click(button);
  const target = await screen.findByText("Probe");
  expect(commands.unrealTargets).toHaveBeenLastCalledWith(true);
  fireEvent.click(target);
  await waitFor(() => expect(commands.settingsSet).toHaveBeenCalledWith("project", "unreal.target", '"Probe"'));
});

it("names the platform when it isn't this computer's", async () => {
  vi.mocked(call).mockResolvedValue({ ...read, targets: [game], target: "Probe", platform: "Android" });
  render(<UnrealTargetChooser />);
  const button = await screen.findByRole("button", { name: "Unreal target: Probe · Development · Android" });
  expect(button.textContent).toBe("Probe · Development · Android");
});

it("shows nothing without C++ code or outside an Unreal Engine project", async () => {
  vi.mocked(call).mockResolvedValue(null);
  render(<UnrealTargetChooser />);
  await act(async () => {});
  expect(screen.queryByRole("button")).toBeNull();
  vi.clearAllMocks();
  act(() => useProject.setState({ project: { root: "/q" } as ProjectInfo }));
  expect(commands.unrealTargets).not.toHaveBeenCalled();
});
