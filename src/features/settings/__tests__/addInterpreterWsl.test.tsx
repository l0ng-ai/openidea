import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ distros: vi.fn(), pythons: vi.fn(), detect: vi.fn(), hatchEnvs: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      wslDistros: mocks.distros,
      sdkWslPythons: mocks.pythons,
      sdkDetect: mocks.detect,
      sdkPythonHatchEnvs: mocks.hatchEnvs,
    },
  };
});

const { AddInterpreterDialog } = await import("../languages/AddInterpreterDialog");
const { targetChoices, useSdks } = await import("../languages/api");
const { DEFAULT_RUN_TARGET } = await import("@/platform/remoteSettings");

const ok = <T,>(data: T) => ({ status: "ok" as const, data });

beforeEach(() => {
  Object.assign(window, { __TAURI_INTERNALS__: { transformCallback: () => 1 } });
  mocks.detect.mockResolvedValue(ok([]));
  mocks.hatchEnvs.mockResolvedValue(ok([]));
  mocks.pythons.mockImplementation((distro: string) =>
    Promise.resolve(ok(distro === "Debian" ? [] : ["/usr/bin/python3", "/mnt/c/p/.venv/bin/python"])),
  );
  useSdks.setState({ byKind: {}, loading: {}, errors: {} });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const dialog = (onAddedTarget?: (t: unknown) => void) =>
  render(<AddInterpreterDialog root="/p" onClose={() => {}} onAdded={() => {}} onAddedTarget={onAddedTarget} />);

describe("Add Python Interpreter › WSL", () => {
  it("is offered only when WSL has distributions", async () => {
    mocks.distros.mockResolvedValue(ok([]));
    dialog(() => {});
    await waitFor(() => expect(mocks.distros).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "WSL" })).toBeNull();
  });

  it("adds a WSL run target with the Python found in the distribution", async () => {
    mocks.distros.mockResolvedValue(ok(["Ubuntu-24.04", "Debian"]));
    const added = vi.fn();
    dialog(added);
    fireEvent.click(await screen.findByRole("button", { name: "WSL" }));
    // The first one found is the default; the input stays empty so every choice is offered.
    const input = await screen.findByPlaceholderText("/usr/bin/python3");
    expect(mocks.pythons).toHaveBeenCalledWith("Ubuntu-24.04");
    fireEvent.change(input, { target: { value: "~/venv/bin/python" } });
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/absolute path/);
    for (const windows of [String.raw`C:\venv\Scripts\python.exe`, "c:/venv/python.exe", String.raw`venv\python`]) {
      fireEvent.change(input, { target: { value: windows } });
      fireEvent.click(screen.getByRole("button", { name: "OK" }));
      expect(screen.getByRole("alert")).toHaveTextContent(/absolute path/);
    }
    expect(added).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "/mnt/c/p/.venv/bin/python" } });
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(added).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "wsl",
        name: "WSL Ubuntu-24.04",
        distro: "Ubuntu-24.04",
        python: "/mnt/c/p/.venv/bin/python",
      }),
    );
  });

  it("says why it is not offered when the distributions could not be listed", async () => {
    mocks.distros.mockRejectedValue(new Error("wsl.exe did not answer in time"));
    dialog(() => {});
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "WSL distributions could not be listed: wsl.exe did not answer in time",
    );
    expect(screen.queryByRole("button", { name: "WSL" })).toBeNull();
  });

  it("says when the distribution has no Python", async () => {
    mocks.distros.mockResolvedValue(ok(["Debian"]));
    dialog(() => {});
    fireEvent.click(await screen.findByRole("button", { name: "WSL" }));
    expect(await screen.findByText(/No Python found in this distribution/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
  });

  it("tells a project's own target list from the global one by content, not field order", async () => {
    const { sameTargets } = await import("../languages/PythonInterpreterPage");
    const a = { ...DEFAULT_RUN_TARGET, kind: "wsl" as const, id: "w", name: "W", distro: "Ubuntu" };
    const reordered = Object.fromEntries(Object.entries(a).reverse()) as typeof a;
    expect(sameTargets([a], [reordered])).toBe(true);
    expect(sameTargets([a], [{ ...a, python: "/usr/bin/python3" }])).toBe(false);
    expect(sameTargets([a], [])).toBe(false);
  });

  it("lists WSL targets as interpreters", () => {
    const wsl = { ...DEFAULT_RUN_TARGET, kind: "wsl" as const, id: "w", name: "WSL Ubuntu", distro: "Ubuntu" };
    const ssh = { ...DEFAULT_RUN_TARGET, kind: "ssh" as const, id: "s", name: "Box" };
    expect(targetChoices([wsl, ssh])).toEqual([
      expect.objectContaining({ value: "target:w", label: "WSL Ubuntu", detail: "python3 in WSL Ubuntu" }),
    ]);
  });
});
