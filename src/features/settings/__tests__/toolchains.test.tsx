import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
        data: [{ name: "MSYS2 ucrt64", kind: "mingw", path: "C:\\msys64\\ucrt64" }],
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

it("adds MinGW installs found on the machine, once", async () => {
  mount();
  expect(screen.getByText(/No toolchains/)).toBeInTheDocument();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Detect MinGW" })));
  expect(staged()).toEqual([{ ...DEFAULT_TOOLCHAIN, name: "MSYS2 ucrt64", kind: "mingw", path: "C:\\msys64\\ucrt64" }]);
  expect(screen.getByRole("option", { name: /MSYS2 ucrt64/ })).toHaveTextContent("default");
  expect(screen.getByLabelText("Toolset")).toHaveValue("C:\\msys64\\ucrt64");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Detect MinGW" })));
  expect(staged()).toHaveLength(1);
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
