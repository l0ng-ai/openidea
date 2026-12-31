import { afterEach, describe, expect, it, vi } from "vitest";
import { executeAction, registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import * as contributions from "@/workbench/contributions";
import {
  installAction,
  installDependenciesMenu,
  pythonInstallConfig,
  pythonManifest,
  registerInstallDependencies,
} from "./installDependencies";

const run = vi.hoisted(() => ({ startRun: vi.fn() }));
vi.mock("./store", () => run);

const venv = { python: "/p/.venv/bin/python", pip: true };

afterEach(() => vi.restoreAllMocks());

describe("Install dependencies", () => {
  it("maps each manifest to its ecosystem's install action", () => {
    expect(installAction("/p/package.json")).toBe("npm.install");
    expect(installAction("/p/web/package.json")).toBe("npm.install");
    expect(installAction("/p/composer.json")).toBe("php.composerInstall");
    for (const name of ["requirements.txt", "requirements-dev.txt", "pyproject.toml", "Pipfile"])
      expect(installAction(`/p/${name}`)).toBe("python.installDependencies");
    for (const name of ["App.csproj", "App.fsproj", "App.vbproj", "Demo.sln", "Demo.slnx"])
      expect(installAction(`/p/${name}`)).toBe("dotnet.restore");
    expect(installAction("/p/go.mod")).toBe("go.mod.download");
    expect(installAction("/p/ios/Podfile")).toBe("cocoapods.install");
    for (const name of ["package-lock.json", "tsconfig.json", "Pipfile.lock", "setup.py", "go.sum", "Podfile.lock"])
      expect(installAction(`/p/${name}`)).toBeNull();
  });

  it("installs requirements files by any common name, not constraints", () => {
    for (const path of ["dev-requirements.txt", "requirements/base.txt", "api/requirements/dev.txt"])
      expect(installAction(`/p/${path}`, "/p"), path).toBe("python.installDependencies");
    for (const path of ["constraints.txt", "requirements/constraints.txt", "requirements/base.in", "notes.txt"])
      expect(installAction(`/p/${path}`, "/p"), path).toBeNull();
  });

  it("leaves installed packages alone, wherever the project is", () => {
    expect(installAction("/p/node_modules/react/package.json", "/p")).toBeNull();
    expect(installAction("/p/vendor/acme/lib/composer.json", "/p")).toBeNull();
    expect(installAction("/p/.venv/lib/python3.12/site-packages/x/pyproject.toml", "/p")).toBeNull();
    expect(installAction("/home/me/vendor/shop/package.json", "/home/me/vendor/shop")).toBe("npm.install");
  });

  it("offers the item for one manifest file only", () => {
    expect(installDependenciesMenu({ paths: ["/p/package.json"], dirs: [false] })).toEqual([
      { kind: "action", action: "npm.install", arg: "/p/package.json" },
    ]);
    expect(installDependenciesMenu({ paths: ["/p/package.json", "/p/composer.json"], dirs: [false, false] })).toEqual(
      [],
    );
    expect(installDependenciesMenu({ paths: ["/p/package.json"], dirs: [true] })).toEqual([]);
    expect(installDependenciesMenu({ paths: ["/p/index.ts"], dirs: [false] })).toEqual([]);
    // The editor and editor tab menus give the file's path without `dirs`.
    expect(installDependenciesMenu({ paths: ["/p/requirements.txt"] })).toEqual([
      { kind: "action", action: "python.installDependencies", arg: "/p/requirements.txt" },
    ]);
  });

  it("installs requirements files into the project's interpreter, with uv when it has no pip", () => {
    expect(pythonInstallConfig("/p/api/requirements-dev.txt", new Set(), null, venv)).toMatchObject({
      name: "pip install -r requirements-dev.txt",
      kind: "python",
      command: "/p/.venv/bin/python",
      args: ["-m", "pip", "install", "-r", "requirements-dev.txt"],
      cwd: "/p/api",
    });
    expect(pythonInstallConfig("/p/requirements.txt", new Set(), null, { ...venv, pip: false })).toMatchObject({
      name: "uv pip install -r requirements.txt",
      kind: "shell",
      command: "uv",
      args: ["pip", "install", "--python", "/p/.venv/bin/python", "-r", "requirements.txt"],
      cwd: "/p",
    });
  });

  it("installs a file known only by its requirements folder from the menu, not as the open file", async () => {
    const active = vi.spyOn(contributions, "maybeEditorService");
    vi.spyOn(commands, "fsReadDir").mockImplementation(async (dir) => ({
      status: "ok",
      data: dir === "/p" ? [{ name: "pyproject.toml" } as never] : [],
    }));
    const open = (path: string) => active.mockReturnValue({ activePath: () => path } as never);
    open("/p/requirements/login.txt");
    expect(await pythonManifest(undefined, "/p")).toBe("/p/pyproject.toml");
    expect(await pythonManifest("/p/requirements/base.txt", "/p")).toBe("/p/requirements/base.txt");
    open("/p/dev-requirements.txt");
    expect(await pythonManifest(undefined, "/p")).toBe("/p/dev-requirements.txt");
  });

  it("installs a file in a requirements folder from the folder above", () => {
    expect(pythonInstallConfig("/p/api/requirements/dev.txt", new Set(), null, venv, "/p")).toMatchObject({
      name: "pip install -r requirements/dev.txt",
      args: ["-m", "pip", "install", "-r", "requirements/dev.txt"],
      cwd: "/p/api",
    });
    // Written for the folder pip has always run in: `-e ..` is the project.
    expect(pythonInstallConfig("/p/requirements/requirements-dev.txt", new Set(), null, venv, "/p")).toMatchObject({
      args: ["-m", "pip", "install", "-r", "requirements-dev.txt"],
      cwd: "/p/requirements",
    });
    // The project's own folder has that name: nothing above it belongs to the project.
    expect(
      pythonInstallConfig("/w/requirements/dev-requirements.txt", new Set(), null, venv, "/w/requirements"),
    ).toMatchObject({ args: ["-m", "pip", "install", "-r", "dev-requirements.txt"], cwd: "/w/requirements" });
    expect(pythonInstallConfig("/p/requirements/pyproject.toml", new Set(["uv.lock"]), null, venv, "/p")).toMatchObject(
      { command: "uv", args: ["sync"], cwd: "/p/requirements" },
    );
  });

  it("runs the tool whose lockfile or table pyproject.toml has", () => {
    const tool = (files: string[], text: string | null = null) => {
      const c = pythonInstallConfig("/p/pyproject.toml", new Set(files), text, venv);
      return c && [c.kind, c.command, ...c.args].join(" ");
    };
    expect(tool(["pyproject.toml", "uv.lock"])).toBe("shell uv sync");
    expect(tool(["pyproject.toml", "poetry.lock"])).toBe("shell poetry install");
    expect(tool(["pyproject.toml", "pdm.lock"])).toBe("shell pdm install");
    expect(tool(["pyproject.toml"], '[tool.poetry]\nname = "x"')).toBe("shell poetry install");
    expect(tool(["pyproject.toml"], "[tool.uv.sources]\nx = { path = '.' }")).toBe("shell uv sync");
    expect(tool(["pyproject.toml"], '[project]\nname = "x"\n[tool.ruff]')).toBe(
      "python /p/.venv/bin/python -m pip install -e .",
    );
    expect(tool(["pyproject.toml"], "[tool.ruff]\nline-length = 100")).toBeNull();
    expect(pythonInstallConfig("/p/Pipfile", new Set(), null, venv)).toMatchObject({
      kind: "shell",
      command: "pipenv",
    });
  });

  it("reloads libraries and restarts Python checkers only after a successful install", async () => {
    useProject.setState({ project: { root: "/p", trusted: true } as never });
    setContext("projectOpen", true);
    const reloadLibraries = vi.fn();
    const unregisterLibraries = registerAction({
      id: "libraries.reload",
      title: "Reload External Libraries",
      run: reloadLibraries,
    });
    const disposeActions = registerInstallDependencies();
    vi.spyOn(commands, "fsReadDir").mockResolvedValue({ status: "ok", data: [] });
    vi.spyOn(commands, "fsReadText").mockResolvedValue({ status: "ok", data: "" });
    vi.spyOn(commands, "sdkPythonEffective").mockResolvedValue({ status: "ok", data: "/p/.venv/bin/python" });
    vi.spyOn(commands, "fsEntryKind").mockResolvedValue({ status: "ok", data: "file" });
    vi.spyOn(commands, "runApplySettings").mockResolvedValue({ status: "ok", data: [] });
    const restart = vi.spyOn(commands, "lspRestartNamed").mockResolvedValue({ status: "ok", data: null });
    run.startRun.mockReset().mockResolvedValue(null);
    try {
      await executeAction("python.installDependencies", "/p/requirements.txt");
      expect(run.startRun).toHaveBeenCalledTimes(1);
      const [config, , , options] = run.startRun.mock.calls[0]!;
      expect(config).toMatchObject({
        name: "pip install -r requirements.txt",
        kind: "python",
        command: "/p/.venv/bin/python",
        args: ["-m", "pip", "install", "-r", "requirements.txt"],
        cwd: "/p",
      });
      const onExit = options.onExit as (code: number | null, stopped: boolean) => void;
      onExit(0, false);
      await vi.waitFor(() => expect(reloadLibraries).toHaveBeenCalledTimes(1));
      expect(restart.mock.calls.map(([name]) => name).sort()).toEqual(["basedpyright", "pyrefly", "pyright", "ty"]);

      reloadLibraries.mockClear();
      restart.mockClear();
      onExit(1, false);
      onExit(null, true);
      await Promise.resolve();
      expect(reloadLibraries).not.toHaveBeenCalled();
      expect(restart).not.toHaveBeenCalled();
    } finally {
      disposeActions();
      unregisterLibraries();
      setContext("projectOpen", false);
      useProject.setState({ project: null, settings: null });
    }
  });
});
