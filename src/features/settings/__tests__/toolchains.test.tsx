import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_TOOLCHAIN, type ToolchainValid } from "@/platform/cmakeSettings";
import { commands } from "@/platform/ipc";
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import { useSettingsDialog } from "../model/staging";
import { Toolchains } from "../pages/toolchains";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      toolchainCheck: vi.fn(async () => ({
        status: "ok",
        data: {
          cmake: { path: "/usr/bin/cmake", version: "cmake version 3.30.0", problem: null },
          debugger: { path: null, version: null, problem: "Not found" },
        },
      })),
      toolchainsDetect: vi.fn(async () => ({
        status: "ok",
        data: [
          { name: "MSYS2 ucrt64", kind: "mingw", path: "C:/msys64/ucrt64" },
          { name: "Visual Studio Community 2022", kind: "visualStudio", path: "C:/VS/2022", arch: "x64" },
        ],
      })),
    },
  };
});

const savedDialog = useSettingsDialog.getState();
const CONTEXT = { pageId: "build.toolchains", scope: "global" } as const;
const actions = () => within(screen.getByRole("toolbar", { name: "Toolchain actions" }));
const staged = () => useSettingsDialog.getState().staged["global|toolchains"]?.value as ToolchainValid[];
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useSettingsDialog.setState(savedDialog, true);
});

function mount(toolchains: unknown[] = []) {
  useSettingsDialog.setState({ globalBase: validateSettings({ toolchains }), base: validateSettings({}), staged: {} });
  render(
    <PageContext.Provider value={CONTEXT}>
      <Toolchains />
    </PageContext.Provider>,
  );
}

it("shows the default System toolchain until one is saved, then adds detected toolchains once", async () => {
  vi.useFakeTimers();
  mount();
  expect(screen.getByRole("option", { name: /Default/ })).toHaveTextContent("default");
  expect(screen.getByText(/Not saved yet/)).toBeInTheDocument();
  expect(actions().getByRole("button", { name: "Remove" })).toBeDisabled();
  await act(async () => vi.advanceTimersByTimeAsync(500));
  // CLion's placeholder names what an empty field resolves to.
  expect(screen.getByLabelText("CMake")).toHaveAttribute("placeholder", "Detected: cmake");
  expect(screen.getByLabelText("Debugger")).toHaveAttribute("placeholder", "Detect");
  vi.useRealTimers();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Detect toolchains" })));
  expect(staged()).toEqual([
    DEFAULT_TOOLCHAIN,
    { ...DEFAULT_TOOLCHAIN, name: "MSYS2 ucrt64", kind: "mingw", path: "C:/msys64/ucrt64" },
    {
      ...DEFAULT_TOOLCHAIN,
      name: "Visual Studio Community 2022",
      kind: "visualStudio",
      path: "C:/VS/2022",
      arch: "x64",
    },
  ]);
  expect(screen.getByLabelText("Toolset")).toHaveValue("C:/msys64/ucrt64");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Detect toolchains" })));
  expect(staged()).toHaveLength(3);
});

it("edits, copies, orders and checks toolchains", async () => {
  vi.useFakeTimers();
  mount([{ ...DEFAULT_TOOLCHAIN, name: "System" }]);
  fireEvent.change(screen.getByLabelText("CMake"), { target: { value: "/opt/cmake/bin/cmake" } });
  expect(staged()[0]!.cmake).toBe("/opt/cmake/bin/cmake");
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(commands.toolchainCheck).toHaveBeenCalledWith(expect.objectContaining({ cmake: "/opt/cmake/bin/cmake" }));
  expect(screen.getByText(/cmake version 3\.30\.0/)).toBeInTheDocument();
  expect(screen.getByText("Not found")).toBeInTheDocument();
  fireEvent.click(actions().getByRole("button", { name: "Copy" }));
  expect(staged().map((t) => t.name)).toEqual(["System", "System 2"]);
  fireEvent.click(actions().getByRole("button", { name: "Move Up" }));
  expect(staged().map((t) => t.name)).toEqual(["System 2", "System"]);
  fireEvent.click(actions().getByRole("button", { name: "Remove" }));
  expect(staged().map((t) => t.name)).toEqual(["System"]);
});

it("edits a Visual Studio installation and architecture", async () => {
  mount([{ ...DEFAULT_TOOLCHAIN, name: "VS" }]);
  await userEvent.click(screen.getByLabelText("Kind"));
  await userEvent.click(screen.getByRole("option", { name: "Visual Studio" }));
  expect(staged()[0]!.kind).toBe("visualStudio");
  fireEvent.change(screen.getByLabelText("Installation"), { target: { value: "C:/VS/2022" } });
  fireEvent.change(screen.getByLabelText("Architecture"), { target: { value: "x64_arm64" } });
  expect(staged()[0]).toMatchObject({ kind: "visualStudio", path: "C:/VS/2022", arch: "x64_arm64" });
});
