import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const ipc = vi.hoisted(() => ({
  runSaveConfigs: vi.fn(),
  runConfigs: vi.fn(),
  runTemplates: vi.fn(async () => ({ status: "ok", data: [] })),
  runImportSources: vi.fn(),
  runImportConfigs: vi.fn(),
}));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: ipc,
}));

import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import type { RunConfig, RunImport } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideNotificationService, registerRunConfigType, type NotificationService } from "@/workbench/contributions";
import { EditConfigsOverlay } from "./EditConfigsDialog";
import { importConfigs, importSummary } from "./importConfigs";
import { resetRuns, useRun } from "./store";
import { registerBuiltinTypes } from "./types";

const cfg = (over: Partial<RunConfig>): RunConfig => ({
  id: "user:django",
  name: "Django",
  kind: "python",
  command: ".venv/bin/python",
  args: ["manage.py", "runserver"],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: "debugpy",
  ...over,
});

const result = (over: Partial<RunImport> = {}): RunImport => ({
  source: "vscode",
  file: ".vscode/launch.json",
  imported: [{ config: cfg({}), ignored: ["justMyCode"] }],
  skipped: [
    { name: "Current file", reason: { kind: "variable", variable: "${file}" } },
    { name: "Chrome", reason: { kind: "unsupportedType", type: "chrome" } },
    { name: "", reason: { kind: "invalid" } },
  ],
  ...over,
});

const ok = <T,>(data: T) => ({ status: "ok", data });
type Note = Parameters<NotificationService["notify"]>[0];
let notes: Note[];
let expired: string[];

describe("import summary", () => {
  afterEach(() => _resetI18nForTests());

  it("counts the imported configurations and says why the others were left out", () => {
    const s = importSummary(result());
    expect(s.title).toBe("Imported 1 run configuration from .vscode/launch.json");
    expect(s.level).toBe("info");
    expect(s.sticky).toBe(true);
    render(<>{s.body}</>);
    expect(
      screen.getByText("Skipped 'Current file': Uses ${file}, which is known only when VS Code starts it"),
    ).toBeInTheDocument();
    expect(screen.getByText("Skipped 'Chrome': Type 'chrome' has no equivalent here")).toBeInTheDocument();
    expect(screen.getByText("Skipped 'Unnamed': Not a configuration with a name")).toBeInTheDocument();
    cleanup();
    const files = importSummary(
      result({
        imported: [],
        skipped: [
          { name: "Server", reason: { kind: "missingFile", file: "manage.py" } },
          { name: ".run/Broken.run.xml", reason: { kind: "invalidFile", detail: "unclosed element" } },
          { name: "Repo", reason: { kind: "pathVariable", variable: "$MAVEN_REPOSITORY$" } },
          { name: "Job", reason: { kind: "severalModules", variable: "$MODULE_DIR$" } },
        ],
      }),
    );
    render(<>{files.body}</>);
    expect(screen.getByText("Skipped 'Server': manage.py isn't in the project")).toBeInTheDocument();
    expect(
      screen.getByText("Skipped '.run/Broken.run.xml': The file can't be read: unclosed element"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Skipped 'Repo': Uses $MAVEN_REPOSITORY$, a path variable with no value here"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Skipped 'Job': Uses $MODULE_DIR$, and the project has several modules"),
    ).toBeInTheDocument();
    cleanup();
    render(<>{s.body}</>);
    expect(screen.getByText("Left out of 'Django': justMyCode")).toBeInTheDocument();
    expect(screen.getByText("Click OK or Apply to save them.")).toBeInTheDocument();
    cleanup();
  });

  it("reassures when already imported, and translates counts and reasons", async () => {
    const already = importSummary(
      result({ imported: [], skipped: [{ name: "Django", reason: { kind: "nameTaken" } }] }),
    );
    expect(already).toMatchObject({
      level: "info",
      toastLevel: "success",
      title: "All configurations from .vscode/launch.json are already imported",
      sticky: false,
    });
    expect(importSummary(result({ imported: [{ config: cfg({}), ignored: [] }], skipped: [] }))).toMatchObject({
      sticky: false,
      toastLevel: "success",
    });
    const two = result({
      imported: [
        { config: cfg({}), ignored: [] },
        { config: cfg({ id: "b", name: "B" }), ignored: [] },
      ],
    });
    expect(importSummary(two).title).toBe("Imported 2 run configurations from .vscode/launch.json");
    await setLocale("zh");
    expect(importSummary(two).title).toBe("已从 .vscode/launch.json 导入 2 个运行配置");
    render(<>{importSummary(result({ imported: [] })).body}</>);
    expect(screen.getByText("已跳过 'Chrome'：此处没有与类型 'chrome' 对应的配置")).toBeInTheDocument();
    cleanup();
  });
});

describe("Run/Debug Configurations › Import from .vscode/launch.json", () => {
  let dispose: () => void;
  const detected = cfg({
    id: "django:runserver",
    kind: "django",
    name: "manage.py runserver",
    command: "python3",
    detected: true,
  });

  beforeEach(() => {
    resetRuns();
    localStorage.clear();
    dispose = registerBuiltinTypes();
    notes = [];
    expired = [];
    provideNotificationService({
      notify: (n) => void notes.push(n),
      expire: (k) => void expired.push(k),
    });
    useProject.setState({ project: { root: "/test-import" } as never });
    ipc.runImportSources.mockImplementation(async () => ok(["vscode"]));
    ipc.runImportConfigs.mockReset();
    ipc.runImportConfigs.mockImplementation(async () => ok(result()));
    ipc.runSaveConfigs.mockReset();
    ipc.runSaveConfigs.mockImplementation(async () => ok(null));
    useRun.setState({ configs: [detected], loaded: true, selectedId: detected.id, editorOpen: true });
  });
  afterEach(() => {
    cleanup();
    dispose();
    useProject.setState({ project: null });
  });

  it("adds the imported configurations to the dialog, saved on Apply", async () => {
    render(<EditConfigsOverlay />);
    fireEvent.click(await screen.findByRole("button", { name: "Import from .vscode/launch.json" }));
    // The backend matches names against everything in the dialog, detected configurations included.
    await waitFor(() => expect(ipc.runImportConfigs).toHaveBeenCalledWith("vscode", [detected]));
    // The row's name is the configuration name followed by its scope span, with no space between.
    expect(await screen.findByRole("treeitem", { name: /^Djangouser$/ })).toHaveAttribute("aria-selected", "true");
    expect(notes.at(-1)).toMatchObject({ title: "Imported 1 run configuration from .vscode/launch.json" });
    expect(ipc.runSaveConfigs).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(ipc.runSaveConfigs).toHaveBeenCalledWith([cfg({})], []));
  });

  it("replaces a detected configuration an imported one overrides", async () => {
    const override = cfg({
      id: detected.id,
      name: detected.name,
      command: "python3",
      args: ["manage.py", "runserver", "--noreload"],
    });
    ipc.runImportConfigs.mockImplementation(async () =>
      ok(result({ imported: [{ config: override, ignored: [] }], skipped: [] })),
    );
    render(<EditConfigsOverlay />);
    fireEvent.click(await screen.findByRole("button", { name: "Import from .vscode/launch.json" }));
    expect(await screen.findByRole("treeitem", { name: /^manage\.py runserveruser$/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getAllByRole("treeitem", { name: /^manage\.py runserver/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(ipc.runSaveConfigs).toHaveBeenCalledWith([override], []));
  });

  it("offers no import without the file, and reports a file it can't read", async () => {
    ipc.runImportSources.mockImplementation(async () => ok([]));
    render(<EditConfigsOverlay />);
    await waitFor(() => expect(ipc.runImportSources).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Import from .vscode/launch.json" })).not.toBeInTheDocument();
    cleanup();

    ipc.runImportSources.mockImplementation(async () => ok(["vscode"]));
    ipc.runImportConfigs.mockImplementation(async () => ({
      status: "error",
      error: { kind: "invalid", message: ".vscode/launch.json: EOF while parsing", data: null },
    }));
    render(<EditConfigsOverlay />);
    fireEvent.click(await screen.findByRole("button", { name: "Import from .vscode/launch.json" }));
    await waitFor(() =>
      expect(notes.at(-1)).toMatchObject({
        level: "error",
        title: "Cannot import run configurations",
        body: ".vscode/launch.json: EOF while parsing",
      }),
    );
    expect(screen.queryByRole("treeitem", { name: /^Djangouser$/ })).not.toBeInTheDocument();
  });

  it("offers one link per source with files", async () => {
    ipc.runImportSources.mockImplementation(async () => ok(["vscode", "jetbrains"]));
    render(<EditConfigsOverlay />);
    expect(await screen.findByRole("button", { name: "Import from .vscode/launch.json" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Import from JetBrains run configurations" }));
    await waitFor(() => expect(ipc.runImportConfigs).toHaveBeenCalledWith("jetbrains", [detected]));
  });

  it("imports again when asked while the dialog is open", async () => {
    render(<EditConfigsOverlay />);
    await screen.findByRole("button", { name: "Import from .vscode/launch.json" });
    act(() => useRun.setState({ editImport: "vscode" }));
    expect(await screen.findByRole("treeitem", { name: /^Djangouser$/ })).toBeInTheDocument();
    expect(useRun.getState().editImport).toBeNull();
    expect(ipc.runImportConfigs).toHaveBeenCalledTimes(1);
  });

  it("keeps a configuration with this machine's values local, and says so", async () => {
    const local = cfg({ id: "user:token", name: "Token", local: true });
    ipc.runImportConfigs.mockImplementation(async () =>
      ok(result({ imported: [{ config: local, ignored: [] }], skipped: [] })),
    );
    render(<EditConfigsOverlay />);
    fireEvent.click(await screen.findByRole("button", { name: "Import from .vscode/launch.json" }));
    await screen.findByRole("treeitem", { name: /^Token/ });
    expect(
      screen.getByText("'Token' is saved in run.local.toml because it uses values from this machine"),
    ).toBeInTheDocument();
    expect(notes.at(-1)?.body).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(ipc.runSaveConfigs).toHaveBeenCalledWith([local], []));
  });

  it("shows a comforting floating toast inside the dialog when re-importing existing configurations", async () => {
    ipc.runImportConfigs
      .mockResolvedValueOnce(ok(result({ imported: [{ config: cfg({}), ignored: [] }], skipped: [] })))
      .mockResolvedValueOnce(
        ok(result({ imported: [], skipped: [{ name: "Django", reason: { kind: "nameTaken" } }] })),
      );
    render(<EditConfigsOverlay />);
    const btn = await screen.findByRole("button", { name: "Import from .vscode/launch.json" });
    fireEvent.click(btn);
    expect(await screen.findByRole("treeitem", { name: /^Djangouser$/ })).toBeInTheDocument();

    fireEvent.click(btn);
    const toast = await screen.findByRole("status");
    expect(toast).toHaveAttribute("data-level", "success");
    expect(toast).toHaveTextContent("All configurations from .vscode/launch.json are already imported");
    expect(toast).toHaveTextContent("1 configuration is already in this list.");
    expect(expired).toContain("run-import");
  });
});

describe("importConfigs", () => {
  it("lets the configuration's type complete it, reporting what it couldn't carry over", async () => {
    notes = [];
    provideNotificationService({ notify: (n) => void notes.push(n) });
    const prepareImport = vi.fn(async (c: RunConfig) => ({
      config: { ...c, command: "prepared", local: true },
      unmapped: ["server-name (Remote)"],
    }));
    const dispose = registerRunConfigType({
      id: "imported-kind",
      label: "Imported",
      icon: "run",
      fields: [],
      commandLine: () => null,
      prepareImport,
    });
    const other = cfg({ id: "user:other", name: "Other" });
    ipc.runImportConfigs.mockResolvedValue(
      ok(
        result({
          imported: [
            { config: cfg({ kind: "imported-kind" }), ignored: [] },
            { config: other, ignored: [] },
          ],
          skipped: [],
        }),
      ),
    );
    try {
      const configs = await importConfigs("jetbrains", []);
      expect(configs?.map((c) => c.command)).toEqual(["prepared", other.command]);
      expect(prepareImport).toHaveBeenCalledTimes(1);
      render(<>{notes.at(-1)!.body}</>);
      expect(screen.getByText(/server-name \(Remote\)/)).toBeInTheDocument();
    } finally {
      dispose();
      cleanup();
    }
  });
});
