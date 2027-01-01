import { act, render, renderHook, screen, waitFor, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAction, registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { useEditorRegistry } from "@/editor/api";
import type { ProjectInfo, Sdk } from "@/bindings";

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
  extensions: vi.fn(),
  named: vi.fn(),
  files: vi.fn(),
  effective: vi.fn(),
  detect: vi.fn(),
  set: vi.fn(),
  listeners: new Map<string, Set<(event: unknown) => void>>(),
  component: null as React.ComponentType | null,
}));
vi.mock("@/platform/ipc", () => ({
  call: (p: unknown) => p,
  isTauri: () => true,
  onIdeEvent: (type: string, handler: (event: unknown) => void) => {
    let handlers = mocks.listeners.get(type);
    if (!handlers) mocks.listeners.set(type, (handlers = new Set()));
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
    };
  },
  commands: {
    indexFileExtensions: mocks.extensions,
    findFilesNamed: mocks.named,
    findFiles: mocks.files,
    sdkPythonEffective: mocks.effective,
    sdkDetect: mocks.detect,
    settingsSet: mocks.set,
  },
}));
vi.mock("@/workbench/contributions", () => ({
  notifications: () => ({ notify: mocks.notify }),
  registerStatusItem: (item: { component: React.ComponentType }) => {
    mocks.component = item.component;
    return () => {};
  },
  registerEditorBanner: () => () => {},
}));
import { isStatusWidgetAvailable } from "@/workbench/statusBarWidgets";
import {
  activatePythonStatus,
  interpreterChoices,
  isPythonPath,
  nearMember,
  usePythonInterpreterBanner,
} from "../languages/PythonStatus";
import { detectSdks, rememberSdk, useSdks } from "../languages/api";

type FsChange = { created: string[]; modified: string[]; removed: string[] };

const emit = (type: string, event: unknown) =>
  act(() => {
    for (const handler of mocks.listeners.get(type) ?? []) handler(event);
  });
const fsChanged = (change: FsChange) => emit("fsChanged", change);

let dispose: (() => void) | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.extensions.mockResolvedValue([]);
  mocks.named.mockResolvedValue([]);
  mocks.files.mockResolvedValue([]);
  mocks.effective.mockResolvedValue(null);
  mocks.detect.mockResolvedValue([]);
  mocks.set.mockResolvedValue({ languages: { python: { interpreter: "/new/python" } } });
  useProject.setState({ project: { root: "/project" } as ProjectInfo, settings: null });
  useEditorRegistry.setState({ active: null });
  setContext("projectOpen", true);
});
afterEach(() => {
  cleanup();
  dispose?.();
  dispose = undefined;
  mocks.listeners.clear();
  useSdks.setState({ byKind: {}, loading: {}, errors: {}, revisions: {} });
});

const mount = () => {
  dispose = activatePythonStatus();
  const Component = mocks.component!;
  return render(<Component />);
};

describe("Python interpreter status", () => {
  it.each([
    "src/main.py",
    "types/lib.pyi",
    "C:\\app\\main.pyw",
    "pyproject.toml",
    "requirements-dev.txt",
    "SConstruct",
  ])("recognizes %s", (path) => expect(isPythonPath(path)).toBe(true));
  it.each(["main.ts", "python.md", "pyproject.toml.bak", "copy.py.json"])("rejects %s", (path) =>
    expect(isPythonPath(path)).toBe(false),
  );
  it.each([
    [["/project", "/project/member"], "/project/src/main.py", "/project/src"],
    [["/project", "/project/member"], "/project/main.py", "/project"],
    [["C:\\project", "C:\\attached"], "C:\\attached\\src\\main.py", "C:/attached/src"],
    [["C:\\project", "C:\\project\\member"], "C:\\project\\member\\src\\main.py", "C:/project/member/src"],
    [["/project"], "/other/main.py", null],
    [["/project"], null, null],
    [undefined, "/project/main.py", null],
  ])("asks about the active file's member: nearMember(%j, %s) = %s", (projects, file, near) =>
    expect(nearMember(projects, file)).toBe(near),
  );
  it("resolves the interpreter for the active file's workspace member", async () => {
    useProject.setState({
      project: {
        root: "/project",
        workspace: { version: 1, name: "W", projects: ["/project", "/project/member"] },
      } as ProjectInfo,
    });
    useEditorRegistry.setState({ active: { ctx: { path: "/project/member/src/main.py" } } } as never);
    mocks.extensions.mockResolvedValue([{ extension: "py", files: 1 }]);
    mocks.effective.mockResolvedValue("/member/venv/python");
    mocks.detect.mockResolvedValue([{ path: "/member/venv/python", name: "Python 3.12 (member)" }]);
    mount();
    await screen.findByRole("button", { name: "Python Interpreter: Python 3.12 (member)" });
    expect(mocks.effective).toHaveBeenCalledWith("/project/member/src");
  });
  it("resolves the interpreter for an attached member outside the project root", async () => {
    useProject.setState({
      project: {
        root: "/project",
        workspace: { version: 1, name: "W", projects: ["/project", "/attached"] },
      } as ProjectInfo,
    });
    useEditorRegistry.setState({ active: { ctx: { path: "/attached/trainer.py" } } } as never);
    mocks.extensions.mockResolvedValue([{ extension: "py", files: 1 }]);
    mocks.effective.mockResolvedValue("/primary/venv/python");
    mocks.detect.mockResolvedValue([{ path: "/primary/venv/python", name: "Python 3.14 (primary)" }]);
    mount();
    await screen.findByRole("button", { name: "Python Interpreter: Python 3.14 (primary)" });
    expect(mocks.effective).toHaveBeenCalledWith("/attached");
  });
  it("keeps custom interpreters and deduplicates detected paths", () => {
    const sdk = { path: "/python", name: "Python 3.12" } as Sdk;
    expect(interpreterChoices([sdk, sdk], "/custom")).toEqual([sdk, { path: "/custom", name: "/custom" }]);
  });
  it("hides for non-Python projects without probing SDKs", async () => {
    mount();
    await waitFor(() => expect(mocks.extensions).toHaveBeenCalled());
    expect(screen.queryByRole("button")).toBeNull();
    expect(mocks.detect).not.toHaveBeenCalled();
    await waitFor(() => expect(isStatusWidgetAvailable("python.interpreter")).toBe(false));
  });
  it("shows a warning for Python files without an interpreter", async () => {
    mocks.extensions.mockResolvedValue([{ extension: "py", files: 1 }]);
    mount();
    expect(await screen.findByText("No interpreter")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Python Interpreter: No interpreter" });
    expect(button.querySelector("svg")).toBeTruthy();
  });
  it("uses one extension lookup for the menu and the mounted widget, even when changing editors", async () => {
    mocks.extensions.mockResolvedValue([{ extension: "pyi", files: 5000 }]);
    mount();
    await screen.findByText("No interpreter");
    act(() => useEditorRegistry.setState({ active: { ctx: { path: "/project/demo.py" } } } as never));
    await screen.findByText("No interpreter");
    expect(mocks.extensions).toHaveBeenCalledTimes(1);
    expect(mocks.detect).toHaveBeenCalledTimes(1);
    expect(mocks.effective).toHaveBeenCalledTimes(1);
    expect(mocks.files).not.toHaveBeenCalled();
    expect(mocks.named).not.toHaveBeenCalled();
  });
  it("recognizes a requirements variant in a project without Python source", async () => {
    mocks.extensions.mockResolvedValue([{ extension: "txt", files: 1 }]);
    mocks.files.mockResolvedValue([{ path: "/project/requirements-dev.txt" }]);
    mount();
    await screen.findByText("No interpreter");
    expect(mocks.files).toHaveBeenCalledTimes(1);
    expect(mocks.files).toHaveBeenCalledWith("requirements", 10000);
  });
  it("shows the paths of interpreters that share a name", async () => {
    mocks.extensions.mockResolvedValue([{ extension: "py", files: 1 }]);
    mocks.effective.mockResolvedValue("/usr/local/bin/python3.11");
    mocks.detect.mockResolvedValue([
      { path: "/usr/local/bin/python3.11", name: "Python 3.11" },
      { path: "/opt/homebrew/bin/python3.11", name: "Python 3.11" },
      { path: "/venv/bin/python", name: "Python 3.12 (.venv)" },
    ]);
    mount();
    await screen.findByRole("button", { name: "Python Interpreter: Python 3.11" });
    await act(() => executeAction("python.interpreterPopup"));
    expect(await screen.findByText("/opt/homebrew/bin/python3.11")).toBeTruthy();
    expect(screen.getByText("/usr/local/bin/python3.11")).toBeTruthy();
    expect(screen.queryByText("/venv/bin/python")).toBeNull();
  });
  it("shows a run target interpreter by name and offers container targets", async () => {
    mocks.extensions.mockResolvedValue([{ extension: "py", files: 1 }]);
    mocks.detect.mockResolvedValue([{ path: "/venv/python", name: "Python 3.12 (.venv)" }]);
    const runTargets = [
      { kind: "compose", id: "web", name: "Compose web", service: "web" },
      { kind: "docker", id: "img", name: "Image", image: "python:3.12" },
      { kind: "ssh", id: "box", name: "Build box" },
    ];
    useProject.setState({
      settings: { languages: { python: { interpreter: "target:web" } }, runTargets } as never,
    });
    mount();
    const button = await screen.findByRole("button", { name: "Python Interpreter: Compose web" });
    expect(button.querySelector("svg")).toBeNull();
    await act(() => executeAction("python.interpreterPopup"));
    expect(await screen.findByText("Docker Compose service web")).toBeTruthy();
    expect(screen.getByText("Image")).toBeTruthy();
    expect(screen.queryByText("Build box")).toBeNull();
    await act(async () => screen.getByText("Image").click());
    expect(mocks.set).toHaveBeenCalledWith("project", "languages.python.interpreter", JSON.stringify("target:img"));
  });
  it("shows a banner on the project's Python files while no interpreter resolves", async () => {
    mocks.extensions.mockResolvedValue([{ extension: "py", files: 1 }]);
    mount();
    await screen.findByText("No interpreter");
    const banner = (path: string) => renderHook(() => usePythonInterpreterBanner(path)).result.current;
    expect(banner("/project/src/main.py")?.text).toBe("No Python interpreter configured for the project");
    expect(banner("/project/types/lib.pyi")).not.toBeNull();
    expect(banner("/project/README.md")).toBeNull();
    expect(banner("/elsewhere/main.py")).toBeNull();
  });
  it("names a configured interpreter that does not resolve as invalid and hides the banner once one resolves", async () => {
    useProject.setState({
      project: { root: "/project" } as ProjectInfo,
      settings: { languages: { python: { interpreter: "/gone/python" } } } as never,
    });
    mount();
    await screen.findByText("Invalid interpreter");
    const { result, rerender } = renderHook(() => usePythonInterpreterBanner("/project/main.py"));
    expect(result.current?.text).toBe("Invalid Python interpreter selected for the project");
    mocks.effective.mockResolvedValue("/venv/python");
    mocks.detect.mockResolvedValue([{ path: "/venv/python", name: "Python 3.12 (.venv)" }]);
    act(() => useProject.setState({ settings: { languages: { python: { interpreter: "/venv/python" } } } as never }));
    // The backend announces a setting write so cached interpreter lists (which include the
    // configured interpreter) are re-read.
    emit("settingsChanged", { key: "languages.python.interpreter" });
    await screen.findByText("Python 3.12 (.venv)");
    rerender();
    expect(result.current).toBeNull();
  });
  it("opens the Python page when the widget is hidden", async () => {
    const run = vi.fn();
    const off = registerAction({ id: "file.settings", title: "Settings…", run });
    mount();
    await waitFor(() => expect(mocks.extensions).toHaveBeenCalled());
    await executeAction("python.interpreterPopup");
    expect(run.mock.calls.map(([ctx]) => ctx.arg)).toEqual(["python.interpreter"]);
    off();
  });
  it("shows the effective SDK name and hides old state on project change", async () => {
    mocks.extensions.mockResolvedValue([{ extension: "toml", files: 1 }]);
    mocks.named.mockImplementation(async (name) => (name === "pyproject.toml" ? ["/project/pyproject.toml"] : []));
    mocks.effective.mockResolvedValue("/venv/python");
    mocks.detect.mockResolvedValue([{ path: "/venv/python", name: "Python 3.12 (.venv)" }]);
    mount();
    expect(await screen.findByText("Python 3.12 (.venv)")).toBeTruthy();
    mocks.extensions.mockResolvedValue([]);
    act(() => useProject.setState({ project: { root: "/other" } as ProjectInfo }));
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("writes the project setting through the same backend path as Settings", async () => {
    dispose = activatePythonStatus();
    await executeAction("python.selectInterpreter", "/new/python");
    expect(mocks.set).toHaveBeenCalledWith("project", "languages.python.interpreter", '"/new/python"');
    expect(useProject.getState().settings?.languages?.python?.interpreter).toBe("/new/python");
  });
  it("reports write failures without changing the selected interpreter", async () => {
    dispose = activatePythonStatus();
    mocks.set.mockRejectedValueOnce(new Error("write failed"));
    await executeAction("python.selectInterpreter", "/new/python");
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error" }));
    expect(useProject.getState().settings).toBeNull();
  });
  it("discards discovery completing after a project switch", async () => {
    mocks.extensions.mockResolvedValue([{ extension: "py", files: 1 }]);
    let finish!: (sdks: Sdk[]) => void;
    mocks.detect.mockReturnValueOnce(
      new Promise<Sdk[]>((resolve) => {
        finish = resolve;
      }),
    );
    mocks.effective.mockResolvedValue("/old/python");
    mount();
    await waitFor(() => expect(mocks.detect).toHaveBeenCalled());
    mocks.extensions.mockResolvedValue([]);
    act(() => useProject.setState({ project: { root: "/other" } as ProjectInfo }));
    await act(async () => finish([{ path: "/old/python", name: "Python 3.12" } as Sdk]));
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("shares the cached interpreter list without detecting again", async () => {
    mocks.extensions.mockResolvedValue([{ extension: "py", files: 1 }]);
    mocks.effective.mockResolvedValue("/venv/python");
    useSdks.setState({ byKind: { python: [{ path: "/venv/python", name: "Python 3.12 (cached)" } as Sdk] } });
    mount();
    await screen.findByRole("button", { name: "Python Interpreter: Python 3.12 (cached)" });
    expect(mocks.detect).not.toHaveBeenCalled();
  });
  it("triggers detection once on mount and shares the cached list with other consumers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.extensions.mockResolvedValue([{ extension: "py", files: 1 }]);
      mocks.effective.mockResolvedValue("/venv/python");
      mocks.detect.mockResolvedValue([{ path: "/venv/python", name: "Python 3.12 (.venv)" }]);
      mount();
      await screen.findByRole("button", { name: "Python Interpreter: Python 3.12 (.venv)" });
      expect(mocks.detect).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(400));
      expect(mocks.detect).toHaveBeenCalledTimes(1);
      expect((await detectSdks("python")).map((sdk) => sdk.path)).toEqual(["/venv/python"]);
      expect(mocks.detect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not re-detect when ordinary project files are created or removed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.extensions.mockResolvedValue([{ extension: "py", files: 1 }]);
      mocks.effective.mockResolvedValue("/venv/python");
      mocks.detect.mockResolvedValue([{ path: "/venv/python", name: "Python 3.12 (.venv)" }]);
      mount();
      await screen.findByRole("button", { name: "Python Interpreter: Python 3.12 (.venv)" });
      await act(() => vi.advanceTimersByTimeAsync(400));
      const effectiveCalls = mocks.effective.mock.calls.length;
      fsChanged({ created: ["/project/src/__pycache__/a.cpython-312.pyc"], modified: [], removed: [] });
      await act(() => vi.advanceTimersByTimeAsync(400));
      fsChanged({ created: [], modified: [], removed: ["/project/pkg/mod.py"] });
      await act(() => vi.advanceTimersByTimeAsync(400));
      expect(mocks.detect).toHaveBeenCalledTimes(1);
      expect(mocks.effective).toHaveBeenCalledTimes(effectiveCalls);
    } finally {
      vi.useRealTimers();
    }
  });
  it("forces a fresh detection when an environment appears or disappears", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.extensions.mockResolvedValue([{ extension: "py", files: 1 }]);
      mocks.effective.mockResolvedValue("/usr/bin/python3");
      mocks.detect.mockResolvedValue([{ path: "/usr/bin/python3", name: "Python 3.11" }]);
      mount();
      await screen.findByRole("button", { name: "Python Interpreter: Python 3.11" });
      await act(() => vi.advanceTimersByTimeAsync(400));
      expect(mocks.detect).toHaveBeenCalledTimes(1);
      mocks.effective.mockResolvedValue("/project/.venv/bin/python");
      mocks.detect.mockResolvedValue([
        { path: "/project/.venv/bin/python", name: "Python 3.12 (.venv)" },
        { path: "/usr/bin/python3", name: "Python 3.11" },
      ]);
      fsChanged({ created: ["/project/.venv/pyvenv.cfg"], modified: [], removed: [] });
      await act(() => vi.advanceTimersByTimeAsync(400));
      expect(mocks.detect).toHaveBeenCalledTimes(2);
      expect(await screen.findByRole("button", { name: "Python Interpreter: Python 3.12 (.venv)" })).toBeTruthy();
      mocks.effective.mockResolvedValue("/usr/bin/python3");
      mocks.detect.mockResolvedValue([{ path: "/usr/bin/python3", name: "Python 3.11" }]);
      fsChanged({ created: [], modified: [], removed: ["C:\\project\\env\\python.exe"] });
      await act(() => vi.advanceTimersByTimeAsync(400));
      expect(mocks.detect).toHaveBeenCalledTimes(3);
      expect(await screen.findByRole("button", { name: "Python Interpreter: Python 3.11" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
  it("picks up an environment created outside the project", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const python = "C:\\Users\\me\\miniconda3\\envs\\demo\\python.exe";
      useProject.setState({ settings: { languages: { python: { interpreter: python } } } as never });
      mocks.extensions.mockResolvedValue([{ extension: "py", files: 1 }]);
      mount();
      await screen.findByRole("button", { name: "Python Interpreter: Invalid interpreter" });
      // conda creates the environment in its envs directory, the configured path stays the same.
      mocks.effective.mockResolvedValue(python);
      act(() => rememberSdk("python", { path: python, name: "Python 3.12 (demo)", source: "conda" } as Sdk));
      await act(() => vi.advanceTimersByTimeAsync(400));
      await screen.findByRole("button", { name: "Python Interpreter: Python 3.12 (demo)" });
      // The remembered environment is already in the shared list; no full re-scan is needed.
      expect(mocks.detect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("opens the add dialog and the Python page from the settings entries", async () => {
    dispose = activatePythonStatus();
    const run = vi.fn();
    const off = registerAction({ id: "file.settings", title: "Settings…", run });
    await executeAction("python.addInterpreter");
    await executeAction("python.interpreterSettings");
    expect(run.mock.calls.map(([ctx]) => ctx.arg)).toEqual(["python.interpreter#add", "python.interpreter"]);
    off();
  });
});
