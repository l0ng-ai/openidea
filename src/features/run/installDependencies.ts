/**
 * One item in the context menus of a package manifest (project view, editor, editor tab) that installs its
 * dependencies, through its ecosystem's action: `package.json` the detected Node.js package
 * manager, `composer.json` Composer, Python manifests pip / uv / Poetry / PDM / Pipenv, .NET
 * projects and solutions `dotnet restore`, `go.mod` `go mod download`, `Podfile` `pod install`.
 * Those features leave the item out of their own menu groups.
 */
import { executeAction, getAction, registerActions } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { hostOs } from "@/platform/remote";
import { maybeEditorService, notifications, registerMenuGroup, type MenuGroupContext } from "@/workbench/contributions";
import type { MenuItem } from "@/ui";
import { startRun } from "./store";

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

const PYTHON_MANIFEST = /^(?:requirements[^/]*\.txt|pyproject\.toml|Pipfile)$/;

/** The install action for the manifest at `path` in the project at `root`, `null` for other files and installed packages. */
export function installAction(path: string, root = ""): string | null {
  const rel = root && path.startsWith(`${root}/`) ? path.slice(root.length) : path;
  if (/\/(?:node_modules|vendor|site-packages)\//.test(rel)) return null;
  const name = baseName(path);
  if (name === "package.json") return "npm.install";
  if (name === "composer.json") return "php.composerInstall";
  if (PYTHON_MANIFEST.test(name)) return "python.installDependencies";
  if (/\.(?:(?:cs|fs|vb)proj|slnx?)$/i.test(name)) return "dotnet.restore";
  if (name === "go.mod") return "go.mod.download";
  if (name === "Podfile") return "cocoapods.install";
  return null;
}

export function installDependenciesMenu(ctx: MenuGroupContext, root = ""): MenuItem[] {
  const path = ctx.paths.length === 1 && !ctx.dirs?.[0] ? ctx.paths[0]! : null;
  const action = path ? installAction(path, root) : null;
  return action ? [{ kind: "action", action, arg: path }] : [];
}

/** The interpreter a Python manifest installs into, and whether it has pip (else `uv pip` installs into it). */
export interface PythonTarget {
  python: string;
  pip: boolean;
}

/**
 * How the Python manifest at `path` installs: `files` are the names in its folder, `pyproject`
 * its `pyproject.toml` text. A lockfile picks the tool that wrote it; requirements files and
 * plain projects install with pip into `target`. `null` for a `pyproject.toml` with no project.
 */
export function pythonInstallConfig(
  path: string,
  files: ReadonlySet<string>,
  pyproject: string | null,
  target: PythonTarget,
): RunConfig | null {
  const name = baseName(path);
  const run = (kind: string, command: string, args: string[], label: string): RunConfig => ({
    id: `python:install:${path}`,
    name: label,
    kind,
    command,
    args,
    cwd: dirOf(path),
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: null,
  });
  // uv, Poetry and PDM keep their own environments (a `python` kind would swap them for the interpreter).
  const tool = (command: string, ...args: string[]) => run("shell", command, args, [command, ...args].join(" "));
  const pip = (...args: string[]) =>
    target.pip
      ? run("python", target.python, ["-m", "pip", "install", ...args], ["pip install", ...args].join(" "))
      : run(
          "shell",
          "uv",
          ["pip", "install", "--python", target.python, ...args],
          ["uv pip install", ...args].join(" "),
        );
  if (name === "Pipfile") return tool("pipenv", "install");
  if (name !== "pyproject.toml") return pip("-r", name);
  if (files.has("uv.lock")) return tool("uv", "sync");
  if (files.has("poetry.lock")) return tool("poetry", "install");
  if (files.has("pdm.lock")) return tool("pdm", "install");
  const table = (t: string) => new RegExp(`^\\[${t.replace(".", "\\.")}[\\].]`, "m").test(pyproject ?? "");
  if (table("tool.poetry")) return tool("poetry", "install");
  if (table("tool.pdm")) return tool("pdm", "install");
  if (table("tool.uv")) return tool("uv", "sync");
  // Installs the project and its dependencies into the interpreter; a tools-only `pyproject.toml` has none.
  return table("project") ? pip("-e", ".") : null;
}

/** The manifest the action installs: `arg`, else the nearest one above the active file, else the project's. */
async function pythonManifest(arg: unknown, root: string): Promise<string | null> {
  const path = typeof arg === "string" ? arg : (maybeEditorService()?.activePath() ?? "");
  if (installAction(path, root) === "python.installDependencies") return path;
  for (let dir = path.startsWith(`${root}/`) ? dirOf(path) : root; ; dir = dirOf(dir)) {
    // oxlint-disable-next-line no-await-in-loop -- the nearest folder with a manifest wins
    const names = new Set((await call(commands.fsReadDir(dir)).catch(() => [])).map((e) => e.name));
    const found = ["pyproject.toml", "Pipfile", "requirements.txt"].find((n) => names.has(n));
    if (found) return `${dir}/${found}`;
    if (dir.length <= root.length) return null;
  }
}

/** The interpreter Python runs use for `near`, the system one when none is configured or found. */
async function pythonTarget(near: string): Promise<PythonTarget> {
  const python = await call(commands.sdkPythonEffective(near)).catch(() => null);
  if (!python) return { python: hostOs() === "windows" ? "python" : "python3", pip: true };
  const bin = python.slice(0, Math.max(python.lastIndexOf("/"), python.lastIndexOf("\\")));
  const kinds = await Promise.all(
    ["pip", "pip3", "pip.exe"].map((n) => call(commands.fsEntryKind(`${bin}/${n}`)).catch(() => null)),
  );
  return { python, pip: kinds.includes("file") };
}

async function installPython(arg: unknown) {
  const root = useProject.getState().project?.root;
  const path = root ? await pythonManifest(arg, root) : null;
  if (!path) return;
  const [entries, pyproject, target] = await Promise.all([
    call(commands.fsReadDir(dirOf(path))).catch(() => []),
    call(commands.fsReadText(`${dirOf(path)}/pyproject.toml`)).catch(() => null),
    pythonTarget(path),
  ]);
  const config = pythonInstallConfig(path, new Set(entries.map((e) => e.name)), pyproject, target);
  if (!config) {
    const file = baseName(path);
    notifications().notify({
      group: "run",
      level: "info",
      title: "Nothing to install",
      body: tx`'${file}' declares no project or dependency tool.`,
    });
    return;
  }
  // Puts the configured interpreter's virtual environment in place.
  const [applied] = await call(commands.runApplySettings([config]));
  await startRun(applied ?? config, undefined, undefined, {
    onExit: () => {
      if (useProject.getState().project?.root === root && getAction("libraries.reload"))
        void executeAction("libraries.reload");
    },
  });
}

/** An install that cannot start (Restricted Mode, a missing tool) says so instead of failing silently. */
export function notifyInstallFailure(e: unknown) {
  notifications().notify({
    group: "run",
    level: "error",
    title: "Cannot install dependencies",
    body: e instanceof Error ? e.message : String((e as { message?: unknown })?.message ?? e),
  });
}

export function registerInstallDependencies(): () => void {
  const disposers = [
    registerActions([
      {
        id: "python.installDependencies",
        title: "Install Python Dependencies",
        icon: "project-python",
        category: "Run",
        keywords: ["pip install", "uv sync", "poetry install", "requirements"],
        when: "projectOpen",
        run: ({ arg }) => installPython(arg).catch(notifyInstallFailure),
      },
    ]),
    registerMenuGroup({
      id: "run.installDependencies",
      menus: ["projectView", "editor", "editorTab"],
      items: (_menu, ctx) => installDependenciesMenu(ctx, useProject.getState().project?.root),
    }),
  ];
  return () => disposers.forEach((d) => d());
}
