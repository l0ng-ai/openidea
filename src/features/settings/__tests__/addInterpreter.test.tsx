import { act, fireEvent, render, screen, waitFor, cleanup, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, Sdk } from "@/bindings";
import { setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { notifications, provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { notify, useNotifications } from "@/workbench/notificationStore";
import { cancelTask, useTasks } from "@/workbench/tasks";
import { DEFAULT_SETTINGS } from "../model/schema";
import { stage, stageKey, useSettingsDialog } from "../model/staging";

const mocks = vi.hoisted(() => ({
  detect: vi.fn(),
  createVenv: vi.fn(),
  hatchEnvs: vi.fn(),
  cancel: vi.fn(async () => {}),
  interpreter: vi.fn(),
  choosePath: vi.fn(),
  settingsGetGlobal: vi.fn(),
  settingsSet: vi.fn(),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      sdkDetect: mocks.detect,
      sdkPythonCreateVenv: mocks.createVenv,
      sdkPythonHatchEnvs: mocks.hatchEnvs,
      sdkPythonInterpreter: mocks.interpreter,
      settingsGetGlobal: mocks.settingsGetGlobal,
      settingsSet: mocks.settingsSet,
      cancelRequest: mocks.cancel,
    },
  };
});
vi.mock("@/platform/dialog", () => ({ open: mocks.choosePath }));

const { AddInterpreterDialog } = await import("../languages/AddInterpreterDialog");
const { detectSdks, rememberSdk, useSdks } = await import("../languages/api");
const { formatVenvFailure, resetCreateVenvTasks, runCreateVenvTask } = await import("../languages/createVenvTask");

const SYSTEM: Sdk = {
  path: "/usr/bin/python3",
  name: "Python 3.12",
  version: "3.12.0",
  source: "system",
  home: "/usr",
  extra: null,
};
const VENV: Sdk = {
  path: "/project/.venv/bin/python",
  name: "Python 3.12 (.venv)",
  version: "3.12.0",
  source: "venv",
  home: "/project/.venv",
  extra: null,
};

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
let previousNotifications: NotificationService;

beforeEach(() => {
  Object.assign(window, { __TAURI_INTERNALS__: { transformCallback: () => 1 } });
  previousNotifications = notifications();
  provideNotificationService({ notify });
  const base = structuredClone(DEFAULT_SETTINGS);
  mocks.detect.mockResolvedValue(ok([VENV, SYSTEM]));
  mocks.createVenv.mockResolvedValue(new Promise(() => {}));
  mocks.hatchEnvs.mockResolvedValue(ok(["default", "docs"]));
  mocks.interpreter.mockResolvedValue(ok(null));
  mocks.settingsGetGlobal.mockResolvedValue(base);
  mocks.settingsSet.mockResolvedValue(ok(base));
  useProject.setState({ project: { root: "/project", name: "project" } as ProjectInfo, settings: base });
  useSettingsDialog.setState({ base, globalBase: base, staged: {} });
  useSdks.setState({ byKind: {}, loading: {}, errors: {}, revisions: {} });
  useTasks.setState({ tasks: [], indexing: null });
  useNotifications.setState({ items: [] });
  resetCreateVenvTasks();
});
afterEach(() => {
  cleanup();
  provideNotificationService(previousNotifications);
  resetCreateVenvTasks();
  useTasks.setState({ tasks: [], indexing: null });
  vi.clearAllMocks();
});

const open = (onAdded = vi.fn()) => {
  render(<AddInterpreterDialog root="/project" onClose={() => {}} onAdded={onAdded} />);
  return onAdded;
};

const pickBrowseItem = async (item: "Python Executable…" | "Virtualenv Folder…") => {
  fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
};

describe("Add Python Interpreter", () => {
  it("hides the Hatch environment type for projects without Hatch configuration", async () => {
    mocks.hatchEnvs.mockResolvedValue(ok([]));
    await act(async () => {
      open();
    });
    expect(mocks.hatchEnvs).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Hatch Environment" })).toBeNull();
    expect(screen.getByRole("button", { name: "Pipenv Environment" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Virtualenv Environment" })).toBeInTheDocument();
  });

  it("translates the Pipenv and Hatch environment types", async () => {
    await setLocale("zh");
    try {
      open();
      expect(await screen.findByRole("button", { name: "Hatch 环境" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Pipenv 环境" })).toBeInTheDocument();
    } finally {
      await act(() => setLocale("en"));
    }
  });

  it("lists the environment types PyCharm offers", async () => {
    open();
    await screen.findByRole("button", { name: "Hatch Environment" });
    for (const label of [
      "Virtualenv Environment",
      "Conda Environment",
      "uv Environment",
      "Poetry Environment",
      "Pipenv Environment",
      "Hatch Environment",
    ]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
  });

  it("closes the dialog immediately on OK, streams progress, supports Cancel, and notifies with output on failure (#13486)", async () => {
    let finish!: (res: unknown) => void;
    let channel: { onmessage?: (raw: string) => void } | undefined;
    mocks.createVenv.mockImplementation((_t, _b, _l, _i, _s, _req, ch) => {
      channel = ch as { onmessage?: (raw: string) => void };
      return new Promise((r) => (finish = r));
    });
    const onClose = vi.fn();
    render(<AddInterpreterDialog root="/project" onClose={onClose} onAdded={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(onClose).toHaveBeenCalledOnce();

    const task = useTasks.getState().tasks.find((t) => !t.done && t.title === "Creating environment");
    expect(task).toBeDefined();
    expect(task?.message).toBe("/project/.venv");

    // Streamed output updates the status bar task message.
    act(() => {
      channel?.onmessage?.("$ /usr/bin/python3 -m venv /project/.venv");
      channel?.onmessage?.("Installing pip…");
    });
    expect(useTasks.getState().tasks.find((t) => t.id === task!.id)?.message).toBe("Installing pip…");

    // Cancelling from Background Tasks cancels the backend request and does not notify an error.
    act(() => cancelTask(task!.id));
    expect(mocks.cancel).toHaveBeenCalledOnce();
    await act(async () => finish({ status: "error", error: { kind: "cancelled", message: "cancelled" } }));
    expect(useTasks.getState().tasks.find((t) => t.id === task!.id)).toBeUndefined();
    expect(useNotifications.getState().items).toHaveLength(0);

    // Failures surface an error notification carrying the command output.
    mocks.createVenv.mockImplementationOnce((_t, _b, _l, _i, _s, _req, ch) => {
      channel = ch as { onmessage?: (raw: string) => void };
      return new Promise((r) => (finish = r));
    });
    cleanup();
    render(<AddInterpreterDialog root="/project" onClose={vi.fn()} onAdded={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    act(() => {
      channel?.onmessage?.("$ /usr/bin/python3 -m venv /project/.venv");
      channel?.onmessage?.("Error: ensurepip is not available");
    });
    await act(async () =>
      finish({
        status: "error",
        error: {
          kind: "io",
          message: "/usr/bin/python3 exited with exit status: 1\nError: ensurepip is not available",
        },
      }),
    );
    expect(useTasks.getState().tasks).toHaveLength(0);
    const notice = useNotifications.getState().items.find((n) => n.level === "error");
    expect(notice?.title).toBe("Cannot create Python environment");
    expect(notice?.body).toContain("Error: ensurepip is not available");
    expect(notice?.body).toContain("$ /usr/bin/python3 -m venv /project/.venv");
    expect(formatVenvFailure(new Error("cmd exited with 1\n\x1b[31mboom\x1b[0m"), ["$ cmd", "boom"])).toBe(
      "cmd exited with 1\n$ cmd\nboom",
    );
  });

  it("creates a virtualenv with the base interpreter by default", async () => {
    let finish: (sdk: Sdk) => void = () => {};
    mocks.createVenv.mockReturnValue(new Promise((r) => (finish = (s) => r(ok(s)))));
    const onClose = vi.fn();
    render(<AddInterpreterDialog root="/project" onClose={onClose} onAdded={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(mocks.createVenv).toHaveBeenCalledWith(
      "venv",
      "/usr/bin/python3",
      "/project/.venv",
      false,
      false,
      expect.anything(),
      expect.anything(),
    );
    await act(async () => finish(VENV));
    await waitFor(() =>
      expect(mocks.settingsSet).toHaveBeenCalledWith(
        "project",
        "languages.python.interpreter",
        JSON.stringify("/project/.venv/bin/python"),
      ),
    );
    expect(mocks.settingsSet).toHaveBeenCalledWith(
      "global",
      "languages.python.interpreters",
      JSON.stringify(["/project/.venv/bin/python"]),
    );
    expect(useSdks.getState().byKind.python?.some((s) => s.path === "/project/.venv/bin/python")).toBe(true);
    expect(useNotifications.getState().items.some((n) => n.title === "Python environment created")).toBe(true);
  });

  it("shows a base interpreter picked with Browse… and creates the virtualenv with it", async () => {
    mocks.createVenv.mockReturnValue(new Promise(() => {}));
    mocks.choosePath.mockResolvedValue("C:/Python312/python.exe");
    open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    const base = screen.getByRole("button", { name: "Base interpreter" });
    fireEvent.click(within(base.parentElement!).getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(base).toHaveTextContent("C:/Python312/python.exe"));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(mocks.createVenv).toHaveBeenCalledWith(
      "venv",
      "C:/Python312/python.exe",
      "/project/.venv",
      false,
      false,
      expect.anything(),
      expect.anything(),
    );
  });

  it("inherits the base interpreter's packages for venv and uv when asked", async () => {
    let finish: (v: unknown) => void = () => {};
    mocks.createVenv.mockImplementation(() => new Promise((r) => (finish = r)));
    open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    const inherit = () => screen.queryByRole("checkbox", { name: "Inherit packages from base interpreter" });
    expect(inherit()).not.toBeChecked();
    fireEvent.click(inherit()!);
    expect(screen.getByText(/-m venv --system-site-packages/)).toBeInTheDocument();
    for (const [label, tool] of [
      ["Virtualenv Environment", "venv"],
      ["uv Environment", "uv"],
    ] as const) {
      fireEvent.click(screen.getByRole("button", { name: label }));
      fireEvent.click(screen.getByRole("button", { name: "OK" }));
      expect(mocks.createVenv).toHaveBeenLastCalledWith(
        tool,
        "/usr/bin/python3",
        "/project/.venv",
        false,
        true,
        expect.anything(),
        expect.anything(),
      );
      // oxlint-disable-next-line no-await-in-loop -- the dialog must settle from the previous tool before the next tool is clicked
      await act(async () => finish(ok(VENV)));
    }
    // Conda builds a fresh environment: the option is neither shown nor passed.
    fireEvent.click(screen.getByRole("button", { name: "Conda Environment" }));
    expect(inherit()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(mocks.createVenv).toHaveBeenLastCalledWith(
      "conda",
      "/usr/bin/python3",
      "project",
      false,
      false,
      expect.anything(),
      expect.anything(),
    );
  });

  it("offers conda Python versions that are not installed and passes them as versions", async () => {
    let finish: (v: unknown) => void = () => {};
    mocks.createVenv.mockImplementation(() => new Promise((r) => (finish = r)));
    open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Conda Environment" }));
    // The installed 3.12 stays the default and is passed as its interpreter.
    expect(screen.getByRole("button", { name: "Python version" })).toHaveTextContent("Python 3.12");
    fireEvent.click(screen.getByRole("button", { name: "Python version" }));
    const options = screen.getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["Python 3.15", "Python 3.14", "Python 3.13", "Python 3.12", "Python 3.11", "Python 3.10"]);
    fireEvent.click(screen.getByRole("option", { name: "Python 3.10" }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(mocks.createVenv).toHaveBeenLastCalledWith(
      "conda",
      "3.10",
      "project",
      false,
      false,
      expect.anything(),
      expect.anything(),
    );
    await act(async () => finish(ok(VENV)));
  });

  it("defaults conda to a well-supported version only once detection has settled", async () => {
    let detected: (v: unknown) => void = () => {};
    mocks.detect.mockReturnValue(new Promise((r) => (detected = r)));
    open();
    fireEvent.click(screen.getByRole("button", { name: "Conda Environment" }));
    // While detecting, nothing is picked and OK stays disabled.
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
    await act(async () => detected(ok([])));
    // No local Python: not the newest listed version, but one with wide package support.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Python version" })).toHaveTextContent("Python 3.13"),
    );
    expect(screen.getByRole("button", { name: "OK" })).toBeEnabled();
  });

  it("passes each tool and Poetry hides the location field", async () => {
    let finish: (v: unknown) => void = () => {};
    mocks.createVenv.mockImplementation(() => new Promise((r) => (finish = r)));
    open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    // Conda asks for a name (the project's by default) and keeps the env in its envs directory.
    for (const [label, tool, target] of [
      ["uv Environment", "uv", "/project/.venv"],
      ["Conda Environment", "conda", "project"],
    ] as const) {
      fireEvent.click(screen.getByRole("button", { name: label }));
      fireEvent.click(screen.getByRole("button", { name: "OK" }));
      expect(mocks.createVenv).toHaveBeenLastCalledWith(
        tool,
        "/usr/bin/python3",
        target,
        false,
        false,
        expect.anything(),
        expect.anything(),
      );
      // oxlint-disable-next-line no-await-in-loop -- the dialog must settle from the previous tool before the next tool is clicked
      await act(async () => finish(ok(VENV)));
    }
    fireEvent.change(screen.getByLabelText("Name:"), { target: { value: " ds " } });
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(mocks.createVenv).toHaveBeenLastCalledWith(
      "conda",
      "/usr/bin/python3",
      "ds",
      false,
      false,
      expect.anything(),
      expect.anything(),
    );
    await act(async () => finish(ok(VENV)));
    fireEvent.click(screen.getByRole("button", { name: "Poetry Environment" }));
    await waitFor(() => expect(screen.getByLabelText("Location:")).toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(mocks.createVenv).toHaveBeenLastCalledWith(
      "poetry",
      "/usr/bin/python3",
      "/project/.venv",
      false,
      false,
      expect.anything(),
      expect.anything(),
    );
    await act(async () => finish(ok(VENV)));
    // Pipenv keeps its own location too, and installs the Pipfile's packages unless told not to.
    // A location typed for another tool does not move it out of the project.
    fireEvent.click(screen.getByRole("button", { name: "Virtualenv Environment" }));
    fireEvent.change(screen.getByLabelText("Location:"), { target: { value: "/elsewhere/env" } });
    fireEvent.click(screen.getByRole("button", { name: "Pipenv Environment" }));
    await waitFor(() => expect(screen.getByLabelText("Location:")).toBeDisabled());
    expect(screen.getByLabelText("Location:")).toHaveValue("/project/.venv");
    for (const install of [true, false]) {
      fireEvent.click(screen.getByRole("button", { name: "OK" }));
      expect(mocks.createVenv).toHaveBeenLastCalledWith(
        "pipenv",
        "/usr/bin/python3",
        "/project/.venv",
        install,
        false,
        expect.anything(),
        expect.anything(),
      );
      // oxlint-disable-next-line no-await-in-loop -- the checkbox is toggled between iterations, so each confirmation must settle first
      await act(async () => finish(ok(VENV)));
      fireEvent.click(screen.getByRole("checkbox", { name: "Install packages from Pipfile" }));
    }
  });

  it("creates the Hatch environment picked from the project's own", async () => {
    let finish: (v: unknown) => void = () => {};
    mocks.createVenv.mockImplementation(() => new Promise((r) => (finish = r)));
    open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(await screen.findByRole("button", { name: "Hatch Environment" }));
    // Hatch decides where the environment goes: its name travels as `<project>/<name>`.
    await waitFor(() => expect(screen.getByRole("button", { name: "Hatch environment" })).toHaveTextContent("default"));
    expect(screen.queryByLabelText("Location:")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(mocks.createVenv).toHaveBeenLastCalledWith(
      "hatch",
      "/usr/bin/python3",
      "/project/default",
      false,
      false,
      expect.anything(),
      expect.anything(),
    );
    await act(async () => finish(ok(VENV)));
    fireEvent.click(screen.getByRole("button", { name: "Hatch environment" }));
    fireEvent.click(await screen.findByRole("option", { name: "docs" }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(mocks.createVenv).toHaveBeenLastCalledWith(
      "hatch",
      "/usr/bin/python3",
      "/project/docs",
      false,
      false,
      expect.anything(),
      expect.anything(),
    );
  });

  it("stops listing Hatch environments when the dialog closes", async () => {
    mocks.hatchEnvs.mockReturnValue(new Promise(() => {}));
    open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    await waitFor(() => expect(mocks.hatchEnvs).toHaveBeenCalled());
    const [request] = mocks.hatchEnvs.mock.calls[0] as [unknown];
    expect(mocks.cancel).not.toHaveBeenCalled();
    cleanup();
    expect(mocks.cancel).toHaveBeenCalledWith(request);
  });

  it("says that Hatch is missing instead of offering to create", async () => {
    mocks.hatchEnvs.mockResolvedValue({
      status: "error",
      error: { kind: "unavailable", message: "Hatch is not installed (install it from https://hatch.pypa.io)" },
    });
    open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(await screen.findByRole("button", { name: "Hatch Environment" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Hatch is not installed");
    expect(screen.getByRole("button", { name: "Hatch environment" })).toHaveTextContent("No environments");
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
  });

  it("adds an existing interpreter without creating anything", async () => {
    mocks.interpreter.mockResolvedValue(ok(VENV));
    const onAdded = open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("radio", { name: "Existing environment" }));
    fireEvent.click(screen.getByRole("button", { name: "Interpreter" }));
    fireEvent.click(await screen.findByRole("option", { name: /Python 3\.12 \(\.venv\)/ }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(mocks.createVenv).not.toHaveBeenCalled();
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith("/project/.venv/bin/python"));
    expect(mocks.interpreter).toHaveBeenCalledWith("/project/.venv/bin/python");
    await waitFor(() =>
      expect(useSdks.getState().byKind.python?.some((s) => s.path === "/project/.venv/bin/python")).toBe(true),
    );
  });

  it("registers a virtualenv picked from outside detection", async () => {
    const OUTSIDE: Sdk = {
      path: "/opt/pyenv/erp19py3.12/bin/python",
      name: "Python 3.12 (erp19py3.12)",
      version: "3.12.1",
      source: "venv",
      home: "/opt/pyenv/erp19py3.12",
      extra: null,
    };
    mocks.interpreter.mockResolvedValue(ok(OUTSIDE));
    mocks.choosePath.mockResolvedValue("/opt/pyenv/erp19py3.12");
    const onAdded = open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("radio", { name: "Existing environment" }));
    await pickBrowseItem("Virtualenv Folder…");
    await waitFor(() => expect(screen.getByRole("button", { name: "OK" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith("/opt/pyenv/erp19py3.12/bin/python"));
    expect(mocks.interpreter).toHaveBeenNthCalledWith(1, "/opt/pyenv/erp19py3.12");
    expect(mocks.interpreter).toHaveBeenNthCalledWith(2, OUTSIDE.path);
    await waitFor(() => expect(useSdks.getState().byKind.python?.some((s) => s.path === OUTSIDE.path)).toBe(true));
  });

  it("registers a Python executable picked from outside detection", async () => {
    const OUTSIDE: Sdk = {
      path: "/opt/python/3.12/bin/python3",
      name: "Python 3.12",
      version: "3.12.1",
      source: "system",
      home: "/opt/python/3.12",
      extra: null,
    };
    mocks.interpreter.mockResolvedValue(ok(OUTSIDE));
    mocks.choosePath.mockResolvedValue(OUTSIDE.path);
    const onAdded = open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("radio", { name: "Existing environment" }));
    await pickBrowseItem("Python Executable…");
    await waitFor(() => expect(mocks.interpreter).toHaveBeenCalledWith(OUTSIDE.path));
    expect(mocks.choosePath).toHaveBeenCalledWith({
      directory: false,
      multiple: false,
      title: "Select Python Interpreter",
      defaultPath: "/project",
      keepLinks: true,
    });
    await waitFor(() => expect(screen.getByLabelText("Interpreter:")).toHaveTextContent(OUTSIDE.path));
    await waitFor(() => expect(screen.getByRole("button", { name: "OK" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(OUTSIDE.path));
    expect(mocks.interpreter).toHaveBeenLastCalledWith(OUTSIDE.path);
    await waitFor(() => expect(useSdks.getState().byKind.python?.some((s) => s.path === OUTSIDE.path)).toBe(true));
  });

  it.each([
    ["/project/.venv", "/project/.venv/bin/python"],
    ["C:\\project\\.venv", "C:\\project\\.venv\\Scripts\\python.exe"],
  ])("waits for validation and resolves the folder %s", async (folder, executable) => {
    let finish!: (value: ReturnType<typeof ok<Sdk>>) => void;
    mocks.interpreter.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    mocks.detect.mockResolvedValue(ok([SYSTEM]));
    mocks.choosePath.mockResolvedValue(folder);
    const onAdded = open();
    fireEvent.click(screen.getByRole("radio", { name: "Existing environment" }));
    await pickBrowseItem("Virtualenv Folder…");
    await waitFor(() => expect(mocks.interpreter).toHaveBeenCalledWith(folder));
    expect(onAdded).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
    expect(mocks.choosePath).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
      title: "Select Python Environment Folder",
      defaultPath: "/project",
      keepLinks: true,
    });
    expect(screen.getByRole("status", { name: "Checking interpreter" })).toBeInTheDocument();
    await act(async () => finish(ok({ ...VENV, path: executable })));
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    const select = screen.getByLabelText("Interpreter:");
    expect(select).toHaveTextContent(`Python 3.12 (.venv) — ${executable}`);
    expect(onAdded).not.toHaveBeenCalled();
    expect(useSdks.getState().byKind.python?.some((s) => s.path === executable && s.source === "venv")).toBe(false);
    mocks.interpreter.mockResolvedValue(ok({ ...VENV, path: executable }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(executable));
  });

  it.each(["/project/.venv/bin/python", "C:\\project\\.venv\\Scripts\\python.exe"])(
    "preserves the detected interpreter path %s when validating",
    async (path) => {
      mocks.detect.mockResolvedValue(ok([{ ...VENV, path }]));
      mocks.interpreter.mockResolvedValue(ok({ ...VENV, path }));
      const onAdded = open();
      fireEvent.click(screen.getByRole("radio", { name: "Existing environment" }));
      fireEvent.click(screen.getByRole("button", { name: "Interpreter" }));
      fireEvent.click(await screen.findByRole("option", { name: /Python 3\.12 \(\.venv\)/ }));
      fireEvent.click(screen.getByRole("button", { name: "OK" }));
      await waitFor(() => expect(onAdded).toHaveBeenCalledWith(path));
      expect(mocks.interpreter).toHaveBeenCalledWith(path);
      expect(mocks.choosePath).not.toHaveBeenCalled();
    },
  );

  it("ignores a validation result after cancelling", async () => {
    let finish!: (value: ReturnType<typeof ok<Sdk>>) => void;
    mocks.interpreter.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    mocks.choosePath.mockResolvedValue(VENV.path);
    const onAdded = open();
    fireEvent.click(screen.getByRole("radio", { name: "Existing environment" }));
    await pickBrowseItem("Virtualenv Folder…");
    await waitFor(() => expect(mocks.interpreter).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => finish(ok(VENV)));
    expect(onAdded).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Interpreter" })).toHaveTextContent("Select an interpreter");
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
  });

  it("keeps the newly remembered interpreter when a pending scan finishes", async () => {
    let finish!: (value: ReturnType<typeof ok<Sdk[]>>) => void;
    mocks.detect.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    mocks.interpreter.mockResolvedValue(ok(VENV));
    mocks.choosePath.mockResolvedValue(VENV.path);
    const onAdded = open();
    fireEvent.click(screen.getByRole("radio", { name: "Existing environment" }));
    await pickBrowseItem("Virtualenv Folder…");
    await waitFor(() => expect(screen.getByRole("button", { name: "Interpreter" })).toHaveTextContent(VENV.path));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(VENV.path));
    await act(async () => finish(ok([SYSTEM])));
    expect(useSdks.getState().byKind.python?.some((s) => s.path === VENV.path)).toBe(true);
    expect(useSdks.getState().byKind.python?.some((s) => s.path === SYSTEM.path)).toBe(true);
  });

  it.each(["unusable", "failed"])("keeps an %s interpreter out of the project and shows an error", async (result) => {
    mocks.interpreter.mockImplementation(() =>
      result === "unusable" ? Promise.resolve(ok(null)) : Promise.reject(new Error("Cannot probe interpreter")),
    );
    mocks.choosePath.mockResolvedValue("/broken/bin/python");
    const onAdded = open();
    fireEvent.click(screen.getByRole("radio", { name: "Existing environment" }));
    await pickBrowseItem("Virtualenv Folder…");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      result === "unusable" ? "Cannot run this Python interpreter" : "Cannot probe interpreter",
    );
    expect(onAdded).not.toHaveBeenCalled();
    expect(useSdks.getState().byKind.python?.some((s) => s.path === "/broken/bin/python")).toBe(false);
  });

  it.each(["unusable", "failed"])(
    "shows the existing error and keeps a non-Python file picked as Python executable out (%s)",
    async (result) => {
      mocks.interpreter.mockImplementation(() =>
        result === "unusable" ? Promise.resolve(ok(null)) : Promise.reject(new Error("Cannot probe interpreter")),
      );
      mocks.choosePath.mockResolvedValue("/project/notes.txt");
      const onAdded = open();
      await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
      fireEvent.click(screen.getByRole("radio", { name: "Existing environment" }));
      await pickBrowseItem("Python Executable…");
      expect(await screen.findByRole("alert")).toHaveTextContent(
        result === "unusable" ? "Cannot run this Python interpreter" : "Cannot probe interpreter",
      );
      expect(mocks.choosePath).toHaveBeenCalledWith({
        directory: false,
        multiple: false,
        title: "Select Python Interpreter",
        defaultPath: "/project",
        keepLinks: true,
      });
      expect(mocks.interpreter).toHaveBeenCalledWith("/project/notes.txt");
      expect(onAdded).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
      expect(useSdks.getState().byKind.python?.some((s) => s.path === "/project/notes.txt")).toBe(false);
    },
  );

  it("deduplicates concurrent creations for the same location", async () => {
    let finish!: (v: unknown) => void;
    mocks.createVenv.mockImplementation(() => new Promise((r) => (finish = r)));
    open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(mocks.createVenv).toHaveBeenCalledTimes(1);
    expect(useTasks.getState().tasks).toHaveLength(1);
    await act(async () => finish(ok(VENV)));
    await waitFor(() => expect(useTasks.getState().tasks[0]?.done).toBe(true));
  });

  it("registers globally without overwriting another project opened while the environment builds", async () => {
    let finish!: (v: unknown) => void;
    mocks.createVenv.mockImplementation(() => new Promise((r) => (finish = r)));
    open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    useProject.setState({ project: { root: "/other", name: "other" } as ProjectInfo });
    await act(async () => finish(ok(VENV)));
    expect(mocks.settingsSet).toHaveBeenCalledWith(
      "global",
      "languages.python.interpreters",
      JSON.stringify([VENV.path]),
    );
    expect(mocks.settingsSet).not.toHaveBeenCalledWith("project", "languages.python.interpreter", expect.anything());
    expect(useSettingsDialog.getState().base.languages.python.interpreter).toBe("");
    expect(useSettingsDialog.getState().globalBase.languages.python.interpreters).toContain(VENV.path);
  });

  it("assigns the global interpreter when created under Global scope without overwriting a project override", async () => {
    let finish!: (v: unknown) => void;
    mocks.createVenv.mockImplementation(() => new Promise((r) => (finish = r)));
    // Backend returns effective settings still keeping the project's own override (`""`).
    mocks.settingsSet.mockImplementation(async () => ok(structuredClone(DEFAULT_SETTINGS)));
    render(<AddInterpreterDialog root="/project" assignScope="global" onClose={vi.fn()} onAdded={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await act(async () => finish(ok(VENV)));
    expect(mocks.settingsSet).toHaveBeenCalledWith("global", "languages.python.interpreter", JSON.stringify(VENV.path));
    expect(mocks.settingsSet).not.toHaveBeenCalledWith("project", "languages.python.interpreter", expect.anything());
    expect(useSettingsDialog.getState().globalBase.languages.python.interpreter).toBe(VENV.path);
    expect(useSettingsDialog.getState().base.languages.python.interpreter).toBe("");

    // When the project inherits global, backend returns `VENV.path` as effective and both bases update.
    const inherited = structuredClone(DEFAULT_SETTINGS);
    inherited.languages.python.interpreter = VENV.path;
    mocks.settingsSet.mockImplementation(async () => ok(structuredClone(inherited)));
    mocks.createVenv.mockResolvedValueOnce(ok(VENV));
    await act(async () => {
      await runCreateVenvTask({
        tool: "venv",
        base: SYSTEM.path,
        location: "/project/.venv",
        installPackages: false,
        inheritPackages: false,
        root: "/project",
        assignScope: "global",
      });
    });
    expect(useSettingsDialog.getState().base.languages.python.interpreter).toBe(VENV.path);
  });

  it("queues a replacement creation for the same location while a cancelled run is cleaning up", async () => {
    let finishFirst!: (v: unknown) => void;
    let finishSecond!: (v: unknown) => void;
    mocks.createVenv
      .mockImplementationOnce(() => new Promise((r) => (finishFirst = r)))
      .mockImplementationOnce(() => new Promise((r) => (finishSecond = r)));

    const first = runCreateVenvTask({
      tool: "venv",
      base: "/usr/bin/python3.11",
      location: "/project/.venv",
      installPackages: false,
      inheritPackages: false,
      root: "/project",
      assignScope: "project",
    });
    const firstTask = useTasks.getState().tasks[0]!;
    act(() => cancelTask(firstTask.id));

    const second = runCreateVenvTask({
      tool: "uv",
      base: "/usr/bin/python3.13",
      location: "/project/.venv",
      installPackages: false,
      inheritPackages: false,
      root: "/project",
      assignScope: "project",
    });
    // Replacement waits until the cancelled run finishes cleanup before launching.
    expect(mocks.createVenv).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishFirst({ status: "error", error: { kind: "cancelled", message: "cancelled" } });
      await first;
    });
    await waitFor(() => expect(mocks.createVenv).toHaveBeenCalledTimes(2));
    expect(mocks.createVenv).toHaveBeenLastCalledWith(
      "uv",
      "/usr/bin/python3.13",
      "/project/.venv",
      false,
      false,
      expect.anything(),
      expect.anything(),
    );
    await act(async () => {
      finishSecond(ok(VENV));
      await second;
    });
    expect(useSettingsDialog.getState().base.languages.python.interpreter).toBe(VENV.path);
    expect(useSettingsDialog.getState().projectHas["languages.python.interpreter"]).toBe(true);
  });

  it("does not persist or notify success when Cancel raced with creation resolving", async () => {
    let finish!: (v: unknown) => void;
    mocks.createVenv.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    const run = runCreateVenvTask({
      tool: "venv",
      base: SYSTEM.path,
      location: "/project/.venv",
      installPackages: false,
      inheritPackages: false,
      root: "/project",
      assignScope: "project",
    });
    act(() => cancelTask(useTasks.getState().tasks[0]!.id));
    await act(async () => {
      finish(ok(VENV));
      await run;
    });
    expect(mocks.settingsSet).not.toHaveBeenCalled();
    expect(useNotifications.getState().items).toHaveLength(0);
    expect(useTasks.getState().tasks).toHaveLength(0);
  });

  it("keeps staged interpreter removals while adding the newly created environment and drops no-op staged entries", async () => {
    let finish!: (v: unknown) => void;
    mocks.createVenv.mockImplementation(() => new Promise((r) => (finish = r)));
    stage("python.interpreters", "global", "languages.python.interpreters", ["/keep/bin/python"]);
    stage("python.interpreters", "global", "languages.python.hiddenInterpreters", [VENV.path]);
    open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Base interpreter" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await act(async () => finish(ok(VENV)));
    const staged = useSettingsDialog.getState().staged;
    expect(staged[stageKey("global", "languages.python.interpreters")]?.value).toEqual(["/keep/bin/python", VENV.path]);
    expect(staged[stageKey("global", "languages.python.hiddenInterpreters")]).toBeUndefined();
  });

  it("does not poison detectSdks when rememberSdk runs before the first scan", async () => {
    mocks.detect.mockResolvedValueOnce(ok([SYSTEM]));
    rememberSdk("python", VENV);
    expect(useSdks.getState().byKind.python).toEqual([VENV]);
    const list = await detectSdks("python");
    expect(mocks.detect).toHaveBeenCalledWith("python");
    expect(list.map((s) => s.path)).toEqual([VENV.path, SYSTEM.path]);
  });

  it("ignores trailing output channel lines after settlement", async () => {
    let finish!: (v: unknown) => void;
    let channel: { onmessage?: (raw: string) => void } | undefined;
    mocks.createVenv.mockImplementationOnce((_t, _b, _l, _i, _s, _req, ch) => {
      channel = ch as { onmessage?: (raw: string) => void };
      return new Promise((r) => (finish = r));
    });
    const run = runCreateVenvTask({
      tool: "venv",
      base: SYSTEM.path,
      location: "/project/.venv",
      installPackages: false,
      inheritPackages: false,
      root: "/project",
      assignScope: "project",
    });
    await act(async () => {
      finish({ status: "error", error: { kind: "cancelled", message: "cancelled" } });
      await run;
    });
    expect(useTasks.getState().tasks).toHaveLength(0);
    act(() => channel?.onmessage?.("late stdout line"));
    expect(useTasks.getState().tasks).toHaveLength(0);
  });

  it("warns and does not mark unsaved project settings as applied when persistence fails", async () => {
    mocks.createVenv.mockResolvedValueOnce(ok(VENV));
    mocks.settingsSet.mockImplementation(async (scope, key) => {
      if (scope === "project" && key === "languages.python.interpreter") {
        return { status: "error", error: { kind: "io", message: "read-only .openidea/settings.toml" } };
      }
      return ok(structuredClone(DEFAULT_SETTINGS));
    });
    await act(async () => {
      await runCreateVenvTask({
        tool: "venv",
        base: SYSTEM.path,
        location: "/project/.venv",
        installPackages: false,
        inheritPackages: false,
        root: "/project",
        assignScope: "project",
      });
    });
    expect(useSettingsDialog.getState().base.languages.python.interpreter).toBe("");
    expect(useSettingsDialog.getState().globalBase.languages.python.interpreters).toContain(VENV.path);
    const warning = useNotifications.getState().items.find((n) => n.level === "warning");
    expect(warning?.title).toBe("Cannot save Python environment settings");
    expect(warning?.body).toContain("read-only .openidea/settings.toml");
  });

  it("serializes concurrent global interpreter writes so neither created environment is lost", async () => {
    const VENV_A: Sdk = { ...VENV, path: "/project/.venv-a/bin/python", home: "/project/.venv-a" };
    const VENV_B: Sdk = { ...VENV, path: "/project/.venv-b/bin/python", home: "/project/.venv-b" };
    const persisted = structuredClone(DEFAULT_SETTINGS);
    mocks.settingsGetGlobal.mockImplementation(async () => structuredClone(persisted));
    mocks.settingsSet.mockImplementation(async (scope, key, value) => {
      if (scope === "global" && key === "languages.python.interpreters") {
        await Promise.resolve();
        persisted.languages.python.interpreters = JSON.parse(value as string) as string[];
      }
      return ok(structuredClone(persisted));
    });
    mocks.createVenv.mockResolvedValueOnce(ok(VENV_A)).mockResolvedValueOnce(ok(VENV_B));
    await act(async () => {
      await Promise.all([
        runCreateVenvTask({
          tool: "venv",
          base: SYSTEM.path,
          location: "/project/.venv-a",
          installPackages: false,
          inheritPackages: false,
          root: "/project",
          assignScope: "project",
        }),
        runCreateVenvTask({
          tool: "venv",
          base: SYSTEM.path,
          location: "/project/.venv-b",
          installPackages: false,
          inheritPackages: false,
          root: "/project",
          assignScope: "project",
        }),
      ]);
    });
    expect(persisted.languages.python.interpreters).toEqual([VENV_A.path, VENV_B.path]);
  });

  it("still notifies failures when the creation-success notification is muted", async () => {
    const base = structuredClone(DEFAULT_SETTINGS);
    base.notifications.muted = [{ id: "python-venv.created", title: "Python environment created", verbatim: false }];
    useProject.setState({ settings: base });
    mocks.createVenv.mockResolvedValueOnce({ status: "error", error: { kind: "io", message: "venv failed" } });
    await act(async () => {
      await runCreateVenvTask({
        tool: "venv",
        base: SYSTEM.path,
        location: "/project/.venv",
        installPackages: false,
        inheritPackages: false,
        root: "/project",
        assignScope: "project",
      });
    });
    expect(
      useNotifications
        .getState()
        .items.some((n) => n.level === "error" && n.title === "Cannot create Python environment"),
    ).toBe(true);
  });

  it("merges streamed output with ide_sdk and conda failure text without duplicating lines", () => {
    const tail = ["$ /usr/bin/python3 -m venv /project/.venv", "Error: ensurepip is not available"];
    const withEmbeddedTail = new Error(`python exited with status 1:\n${tail[1]}`);
    expect(formatVenvFailure(withEmbeddedTail, tail)).toBe(
      "python exited with status 1:\n$ /usr/bin/python3 -m venv /project/.venv\nError: ensurepip is not available",
    );
    expect(
      formatVenvFailure(
        new Error("PackagesNotFoundError: The following packages are not available:\n  - python=3.99"),
        [
          "Collecting package metadata: done",
          "PackagesNotFoundError: The following packages are not available:",
          "  - python=3.99",
          "Current channels: https://repo.anaconda.com/pkgs/main",
        ],
      ),
    ).toBe("PackagesNotFoundError: The following packages are not available:\n  - python=3.99");
    expect(formatVenvFailure(new Error("permission denied"), [])).toBe("permission denied");
  });
});
