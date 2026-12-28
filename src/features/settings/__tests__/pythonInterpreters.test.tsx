import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, Sdk } from "@/bindings";
import { useProject } from "@/platform/project";
import { SettingsPageFocusContext } from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({
  detect: vi.fn(),
  projects: vi.fn(),
  interpreter: vi.fn(),
  createVenv: vi.fn(),
  effective: vi.fn(),
  packages: vi.fn(),
  pip: vi.fn(),
  confirm: vi.fn(),
  globalSettings: vi.fn(),
  settingsSet: vi.fn(),
  sysPath: vi.fn(),
  pathProblems: vi.fn(),
  cancelRequest: vi.fn(),
  choosePath: vi.fn(),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      sdkDetect: mocks.detect,
      sdkPythonProjectInterpreters: mocks.projects,
      sdkPythonInterpreter: mocks.interpreter,
      sdkPythonCreateVenv: mocks.createVenv,
      sdkPythonEffective: mocks.effective,
      sdkPythonPackages: mocks.packages,
      sdkPythonPip: mocks.pip,
      sdkPythonHatchEnvs: vi.fn(async () => ({ status: "ok", data: [] })),
      sdkPythonSysPath: mocks.sysPath,
      sdkPythonUserPathProblems: mocks.pathProblems,
      settingsGetGlobal: mocks.globalSettings,
      settingsSet: mocks.settingsSet,
      cancelRequest: mocks.cancelRequest,
    },
  };
});
vi.mock("@/platform/choosePath", () => ({ choosePath: mocks.choosePath }));
vi.mock("@/workbench/messages", () => ({ confirm: mocks.confirm, ask: vi.fn(), showError: vi.fn() }));

const { PythonInterpretersPage } = await import("../languages/PythonInterpretersPage");
const { PythonInterpreterPage } = await import("../languages/PythonInterpreterPage");
const { useSdks } = await import("../languages/api");
const { resetCreateVenvTasks } = await import("../languages/createVenvTask");
const { PageContext } = await import("../components/context");
const { DEFAULT_SETTINGS } = await import("../model/schema");
const { openSettings, useSettingsDialog } = await import("../model/staging");

const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
const PYTHON_INTERPRETERS_CONTEXT = { pageId: "python.interpreters", scope: "global" } as const;
const PYTHON_DEPENDENCIES_CONTEXT = { pageId: "python.interpreter", scope: "project" } as const;
const ADD_FOCUS = { focus: "add", consume: vi.fn() };

const sdk = (path: string, name: string, home: string | null): Sdk => ({
  path,
  name,
  version: "3.12.0",
  source: path.includes(".venv") ? "venv" : "system",
  home,
  extra: null,
});
const SYSTEM = sdk("/usr/bin/python3", "Python 3.12", "/usr");
const OLD = sdk("/usr/bin/python3.9", "Python 3.9", "/usr");
const PROJECT = sdk("/project/.venv/bin/python", "Python 3.12 (.venv)", "/project/.venv");
const OTHER = sdk("/apps/shop/.venv/bin/python", "Python 3.11 (shop)", "/apps/shop/.venv");
const EXTRA = sdk("/envs/tools/bin/python", "Python 3.13 (tools)", "/envs/tools");

function settings(python: Record<string, unknown> = {}) {
  const base = structuredClone(DEFAULT_SETTINGS);
  Object.assign(base.languages.python, {
    interpreter: PROJECT.path,
    interpreters: [],
    hiddenInterpreters: [],
    hideOtherProjectInterpreters: false,
    showInterpreterPaths: true,
    ...python,
  });
  return base;
}

function page(python: Record<string, unknown> = {}) {
  const base = settings(python);
  mocks.globalSettings.mockResolvedValue(base);
  useProject.setState({ settings: base, project: { root: "/project", name: "backend" } as ProjectInfo });
  openSettings("python.interpreters");
  return render(
    <PageContext.Provider value={PYTHON_INTERPRETERS_CONTEXT}>
      <PythonInterpretersPage />
    </PageContext.Provider>,
  );
}

const stageOf = (key: string) => useSettingsDialog.getState().staged[key]?.value;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.detect.mockResolvedValue(ok([SYSTEM, OLD, PROJECT]));
  mocks.projects.mockResolvedValue(ok([{ project: "/apps/shop", sdk: OTHER }]));
  mocks.interpreter.mockImplementation((path: string) =>
    ok(path === PROJECT.path ? PROJECT : path === EXTRA.path ? EXTRA : null),
  );
  mocks.confirm.mockResolvedValue(true);
  mocks.effective.mockResolvedValue(ok(PROJECT.path));
  mocks.packages.mockResolvedValue(ok([]));
  mocks.sysPath.mockImplementation(() => ok(["/usr/lib/python3.12", "/usr/lib/python3.12/site-packages"]));
  mocks.pathProblems.mockImplementation((paths: string[]) =>
    ok(paths.map((path) => (path.includes("gone") ? "missing" : path.includes(":") ? "invalid" : null))),
  );
  mocks.globalSettings.mockResolvedValue(settings());
  mocks.settingsSet.mockImplementation((_scope: string, _key: string, _val: string) => ok(settings()));
  useSdks.setState({ byKind: {}, loading: {}, errors: {}, revisions: {} });
  resetCreateVenvTasks();
});
afterEach(() => {
  cleanup();
  resetCreateVenvTasks();
});

describe("Python dependencies page", () => {
  it("searches visible packages from the table without filtering or uninstalling them", async () => {
    const base = settings();
    useProject.setState({ settings: base, project: { root: "/project", name: "backend" } as ProjectInfo });
    useSettingsDialog.setState({ base, globalBase: base, staged: {}, query: "" });
    mocks.packages.mockResolvedValue(ok(["attrs", "pytest", "pytest-cov"].map((name) => ({ name, version: "1" }))));
    render(
      <PageContext.Provider value={PYTHON_DEPENDENCIES_CONTEXT}>
        <PythonInterpreterPage />
      </PageContext.Provider>,
    );
    const first = (await screen.findByText("attrs")).closest("tr")!;
    const rows = within(screen.getByRole("table", { name: "Installed packages" })).getAllByRole("row");
    first.focus();
    for (const key of "py") fireEvent.keyDown(document.activeElement!, { key });
    expect(document.activeElement).toBe(rows[2]);
    fireEvent.keyDown(rows[2]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[3]);
    fireEvent.keyDown(rows[3]!, { key: "Backspace" });
    expect(screen.getByRole("status").textContent).toBe("p");
    fireEvent.keyDown(rows[3]!, { key: "Escape" });
    expect(screen.queryByRole("status")).toBeNull();
    expect(rows[3]?.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("textbox", { name: "Search packages" })).toHaveProperty("value", "");
    expect(mocks.pip).not.toHaveBeenCalled();
  });

  it("opens the add dialog when the page is opened to add an interpreter", async () => {
    const base = settings();
    useProject.setState({ settings: base, project: { root: "/project", name: "backend" } as ProjectInfo });
    useSettingsDialog.setState({ base, globalBase: base, staged: {}, query: "" });
    render(
      <SettingsPageFocusContext.Provider value={ADD_FOCUS}>
        <PageContext.Provider value={PYTHON_DEPENDENCIES_CONTEXT}>
          <PythonInterpreterPage />
        </PageContext.Provider>
      </SettingsPageFocusContext.Provider>,
    );
    await screen.findByRole("button", { name: "Base interpreter" });
    expect(ADD_FOCUS.consume).toHaveBeenCalled();
  });
  it("closes the add dialog immediately and registers the created local environment globally when finished", async () => {
    Object.assign(window, { __TAURI_INTERNALS__: { transformCallback: () => 1 } });
    const custom = sdk("/project/.venv-alt/bin/python", "Python 3.12 (backend)", "/project/.venv-alt");
    const base = settings({ interpreters: [EXTRA.path], hiddenInterpreters: [OLD.path, custom.path] });
    mocks.globalSettings.mockResolvedValue(base);
    mocks.settingsSet.mockResolvedValue(
      ok(
        settings({ interpreter: custom.path, interpreters: [EXTRA.path, custom.path], hiddenInterpreters: [OLD.path] }),
      ),
    );
    useProject.setState({ settings: base, project: { root: "/project", name: "backend" } as ProjectInfo });
    useSettingsDialog.setState({ base, globalBase: base, staged: {}, query: "" });
    let finish!: (res: ReturnType<typeof ok<Sdk>>) => void;
    mocks.createVenv.mockReturnValue(new Promise((r) => (finish = r)));
    render(
      <PageContext.Provider value={PYTHON_DEPENDENCIES_CONTEXT}>
        <PythonInterpreterPage />
      </PageContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add Interpreter…" }));
    await screen.findByRole("button", { name: "Base interpreter" });
    fireEvent.change(screen.getByLabelText("Location:"), { target: { value: "/project/.venv-alt" } });
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    // Dialog closes right away while creation runs in the background.
    expect(screen.queryByRole("dialog", { name: "Add Python Interpreter" })).toBeNull();
    finish(ok(custom));
    await waitFor(() =>
      expect(mocks.settingsSet).toHaveBeenCalledWith(
        "project",
        "languages.python.interpreter",
        JSON.stringify(custom.path),
      ),
    );
    expect(mocks.settingsSet).toHaveBeenCalledWith(
      "global",
      "languages.python.interpreters",
      JSON.stringify([EXTRA.path, custom.path]),
    );
    expect(mocks.settingsSet).toHaveBeenCalledWith(
      "global",
      "languages.python.hiddenInterpreters",
      JSON.stringify([OLD.path]),
    );
    expect(
      mocks.settingsSet.mock.calls.some(
        ([scope, key]) => scope === "project" && key === "languages.python.interpreters",
      ),
    ).toBe(false);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Python interpreter" })).toHaveTextContent("Python 3.12 (backend)"),
    );
  });
});

describe("Python interpreters page", () => {
  it("lists detected, other-project and added interpreters, minus the removed ones", async () => {
    page({ interpreters: [EXTRA.path], hiddenInterpreters: [OLD.path] });
    expect(await screen.findByText("Python 3.12 (.venv)")).toBeInTheDocument();
    expect(screen.getByText("Python 3.11 (shop)")).toBeInTheDocument();
    expect(await screen.findByText("Python 3.13 (tools)")).toBeInTheDocument();
    expect(screen.queryByText("Python 3.9")).not.toBeInTheDocument();
    // The other project's folder labels the row; the path is shown by default.
    expect(screen.getByText("shop")).toBeInTheDocument();
    expect(screen.getByText("/apps/shop/.venv/bin/python")).toBeInTheDocument();
    // The open project's interpreter is marked, and is not filed under "other projects".
    expect(screen.getByText("Project interpreter")).toBeInTheDocument();
    expect(screen.getAllByText("Python 3.12 (.venv)")).toHaveLength(1);
  });

  it("toggles interpreter paths and hides interpreters of other projects", async () => {
    page();
    await screen.findByText("Python 3.11 (shop)");
    fireEvent.click(screen.getByRole("button", { name: "Show Interpreter Paths" }));
    expect(screen.queryByText("/apps/shop/.venv/bin/python")).not.toBeInTheDocument();
    expect(stageOf("global|languages.python.showInterpreterPaths")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Hide Interpreters from Other Projects" }));
    await waitFor(() => expect(screen.queryByText("Python 3.11 (shop)")).not.toBeInTheDocument());
    expect(screen.getByText("Python 3.12 (.venv)")).toBeInTheDocument();
    expect(stageOf("global|languages.python.hideOtherProjectInterpreters")).toBe(true);
  });

  it("removes an interpreter from the list without touching its files", async () => {
    page({ interpreters: [EXTRA.path] });
    const row = await screen.findByRole("option", { name: /Python 3\.11 \(shop\)/ });
    fireEvent.mouseDown(row);
    fireEvent.click(screen.getByRole("button", { name: "Remove Interpreter" }));
    await waitFor(() => expect(screen.queryByText("Python 3.11 (shop)")).not.toBeInTheDocument());
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Remove Interpreter", ok: "Remove" }));
    expect(stageOf("global|languages.python.hiddenInterpreters")).toEqual([OTHER.path]);
    // Not the project interpreter: the selection is untouched.
    expect(stageOf("project|languages.python.interpreter")).toBeUndefined();
  });

  it("clears the project interpreter when the removed one is in use", async () => {
    page();
    const row = await screen.findByRole("option", { name: /Python 3\.12 \(\.venv\)/ });
    fireEvent.mouseDown(row);
    fireEvent.click(screen.getByRole("button", { name: "Remove Interpreter" }));
    await waitFor(() => expect(stageOf("project|languages.python.interpreter")).toBe(""));
    expect(stageOf("global|languages.python.hiddenInterpreters")).toEqual([PROJECT.path]);
  });

  it("adds an interpreter to the list and uses it for the project", async () => {
    page({ interpreter: "" });
    await screen.findByText("Python 3.12 (.venv)");
    fireEvent.click(screen.getByRole("button", { name: "Add Interpreter…" }));
    expect(await screen.findByRole("dialog", { name: "Add Python Interpreter" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Existing environment" }));
    fireEvent.click(screen.getByRole("button", { name: "Interpreter" }));
    const choices = await screen.findByRole("listbox", { name: "Interpreter" });
    fireEvent.click(within(choices).getByRole("option", { name: /Python 3\.12 \(\.venv\)/ }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(stageOf("global|languages.python.interpreters")).toEqual([PROJECT.path]));
    expect(stageOf("project|languages.python.interpreter")).toBe(PROJECT.path);
  });

  it("sets the project interpreter from a row", async () => {
    page({ interpreter: "" });
    const row = await screen.findByRole("option", { name: /Python 3\.11 \(shop\)/ });
    fireEvent.doubleClick(row);
    expect(stageOf("project|languages.python.interpreter")).toBe(OTHER.path);
  });

  it("finds an interpreter by a path that is not shown", async () => {
    page({ showInterpreterPaths: false });
    await screen.findByText("Python 3.11 (shop)");
    fireEvent.change(screen.getByRole("textbox", { name: "Search interpreters" }), {
      target: { value: "apps/shop" },
    });
    expect(screen.getByText("Python 3.11 (shop)")).toBeInTheDocument();
    expect(screen.queryByText("Python 3.12 (.venv)")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Search interpreters" }), { target: { value: "nothing" } });
    expect(screen.getByText("No interpreters match the search")).toBeInTheDocument();
  });

  const openPaths = async (row: RegExp) => {
    fireEvent.mouseDown(await screen.findByRole("option", { name: row }));
    fireEvent.click(screen.getByRole("button", { name: "Show Paths for Selected Interpreter" }));
    const paths = await screen.findByRole("listbox", { name: "Interpreter Paths" });
    await within(paths).findByRole("option", { name: "/usr/lib/python3.12" });
    return paths;
  };

  it("shows an interpreter's sys.path and edits the folders added to it", async () => {
    page({ interpreterPaths: { [OTHER.path]: ["/shared/gone", "/data/libs:v2"], [SYSTEM.path]: ["/kept"] } });
    expect(screen.getByRole("button", { name: "Show Paths for Selected Interpreter" })).toBeDisabled();
    const paths = await openPaths(/Python 3\.11 \(shop\)/);
    const own = within(paths).getByRole("option", { name: "/usr/lib/python3.12" });
    expect(mocks.sysPath).toHaveBeenCalledWith(OTHER.path, expect.anything());
    const gone = within(paths).getByRole("option", { name: /\/shared\/gone/ });
    expect(gone).toHaveTextContent("added by user");
    await waitFor(() => expect(gone).toHaveTextContent("Missing"));
    // A folder `PYTHONPATH` cannot hold is flagged too: it would break every launch.
    expect(within(paths).getByRole("option", { name: /libs:v2/ })).toHaveTextContent("Invalid");

    // Only the folders the user added can be removed.
    fireEvent.mouseDown(own);
    expect(screen.getByRole("button", { name: "Remove Path" })).toBeDisabled();
    fireEvent.mouseDown(gone);
    fireEvent.click(screen.getByRole("button", { name: "Remove Path" }));
    expect(within(paths).queryByRole("option", { name: /\/shared\/gone/ })).not.toBeInTheDocument();

    // A folder is added once, and not when the interpreter already searches it.
    for (const picked of ["/shared/lib", "/shared/lib/", "/usr/lib/python3.12"]) {
      mocks.choosePath.mockResolvedValueOnce(picked);
      fireEvent.click(screen.getByRole("button", { name: "Add Path…" }));
      // oxlint-disable-next-line no-await-in-loop -- each pick must finish before the next; the folder is only added once
      await waitFor(() => expect(mocks.choosePath).toHaveReturnedTimes(mocks.choosePath.mock.calls.length));
      // oxlint-disable-next-line no-await-in-loop -- wait for the new row before the next pick asserts dedupe against it
      await within(paths).findByRole("option", { name: /\/shared\/lib/ });
    }
    expect(within(paths).getAllByRole("option")).toHaveLength(4);
    // The folder that was already there is shown instead.
    await waitFor(() => expect(own).toHaveAttribute("aria-selected", "true"));
    // Adding and removing folders does not start the interpreter again.
    expect(mocks.sysPath).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Reload Paths" }));
    await waitFor(() => expect(mocks.sysPath).toHaveBeenCalledTimes(2));

    // Nothing is staged before OK, and other interpreters keep their folders.
    expect(stageOf("global|languages.python.interpreterPaths")).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(stageOf("global|languages.python.interpreterPaths")).toEqual({
      [OTHER.path]: ["/data/libs:v2", "/shared/lib"],
      [SYSTEM.path]: ["/kept"],
    });
  });

  it("moves through the paths with the arrow keys and keeps the focus after Delete", async () => {
    page({ interpreterPaths: { [OTHER.path]: ["/shared/a", "/shared/b"] } });
    const paths = await openPaths(/Python 3\.11 \(shop\)/);
    const rows = () => within(paths).getAllByRole("option");
    // One tab stop for the whole list.
    expect(rows().map((row) => row.tabIndex)).toEqual([0, -1, -1, -1]);
    rows()[0]!.focus();
    fireEvent.keyDown(rows()[0]!, { key: "End" });
    await waitFor(() => expect(rows()[3]).toHaveFocus());
    fireEvent.keyDown(rows()[3]!, { key: "ArrowUp" });
    await waitFor(() => expect(rows()[2]).toHaveFocus());
    expect(rows().map((row) => row.tabIndex)).toEqual([-1, -1, 0, -1]);
    // Delete removes the folder and the next row takes the focus; an own entry stays.
    fireEvent.keyDown(rows()[2]!, { key: "Delete" });
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(rows()[2]).toHaveTextContent("/shared/b");
    await waitFor(() => expect(rows()[2]).toHaveFocus());
    fireEvent.keyDown(rows()[2]!, { key: "Home" });
    await waitFor(() => expect(rows()[0]).toHaveFocus());
    fireEvent.keyDown(rows()[0]!, { key: "Delete" });
    expect(rows()).toHaveLength(3);
  });

  it("stops a sys.path query that is still running when the dialog closes", async () => {
    mocks.sysPath.mockReturnValue(new Promise(() => {}));
    page();
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Python 3\.11 \(shop\)/ }));
    fireEvent.click(screen.getByRole("button", { name: "Show Paths for Selected Interpreter" }));
    await screen.findByRole("listbox", { name: "Interpreter Paths" });
    expect(mocks.cancelRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(mocks.cancelRequest).toHaveBeenCalledTimes(1));
  });

  it("drops the folders added to an interpreter when it is removed", async () => {
    page({ interpreterPaths: { [OTHER.path]: ["/shared/lib"], [SYSTEM.path]: ["/kept"] } });
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Python 3\.11 \(shop\)/ }));
    fireEvent.click(screen.getByRole("button", { name: "Remove Interpreter" }));
    await waitFor(() => expect(screen.queryByText("Python 3.11 (shop)")).not.toBeInTheDocument());
    expect(stageOf("global|languages.python.interpreterPaths")).toEqual({ [SYSTEM.path]: ["/kept"] });
  });
});
