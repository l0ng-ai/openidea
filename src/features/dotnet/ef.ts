/**
 * EF Core migrations (#8814) with `dotnet ef`: asks for what the command line needs — the startup
 * project and DbContext when there are several, the migration name or target — then runs the
 * command in the Build window, after building the startup project so compile errors have locations.
 */
import { executeAction } from "@/platform/actions";
import { dotnet, type DotnetProject } from "@/platform/dotnet";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { basename, dirname, useProject } from "@/platform/project";
import { maybeEditorService, notifications, toolWindowService } from "@/workbench/contributions";
import { pickItems, promptInput } from "@/workbench/inputDialogs";
import { confirm } from "@/workbench/messages";
import { removeTask, upsertTask } from "@/workbench/tasks";
import { contextTarget, ensureDotnetModel, useDotnet } from "./store";
import { isDotnetProjectPath } from "./target";

export type EfCommand = "add" | "remove" | "list" | "update";

/** The JSON of a `dotnet ef … --json --prefix-output` run: its `data:` lines, apart from build output. */
export function efData<T>(output: string): T {
  const lines = output.split(/\r?\n/).filter((line) => line.startsWith("data:"));
  return JSON.parse(lines.map((line) => line.slice(5)).join("\n")) as T;
}

/** What `dotnet ef --version` failing means: a local tool not restored yet, or no tool at all. */
export function efToolProblem(error: string): "restore" | "install" | null {
  if (error.includes("dotnet tool restore")) return "restore";
  return error.includes("dotnet-ef does not exist") ? "install" : null;
}

/** The projects that can run the migrations of `project`: applications that are it or reference it. */
export function startupProjects(project: string, projects: DotnetProject[]): string[] {
  const byPath = new Map(projects.map((p) => [p.path, p]));
  const reaches = (path: string, seen = new Set<string>()): boolean => {
    if (path === project) return true;
    if (seen.has(path)) return false;
    seen.add(path);
    return byPath.get(path)?.references.some((r) => reaches(r, seen)) ?? false;
  };
  // Test projects are executables too, but not what runs an application's migrations.
  return projects.filter((p) => p.executable && !p.test && reaches(p.path)).map((p) => p.path);
}

/** EF names the class after the migration, so it has to be an identifier. */
export function migrationNameError(name: string): string | null {
  return /^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(name.trim()) ? null : tx("Use letters, digits and underscores");
}

export interface EfExtraArgs {
  outputDir?: string;
  configuration?: string;
  noBuild?: boolean;
  additionalArgs?: string;
}

export function efArgs(command: EfCommand, value: string, context: string, extra?: EfExtraArgs): string[] {
  const base = {
    add: ["migrations", "add", value],
    remove: ["migrations", "remove"],
    list: ["migrations", "list"],
    update: ["database", "update", ...(value ? [value] : [])],
  }[command];
  return [
    ...base,
    ...(context ? ["--context", context] : []),
    ...(extra?.outputDir ? ["--output-dir", extra.outputDir] : []),
    ...(extra?.configuration ? ["--configuration", extra.configuration] : []),
    ...(extra?.noBuild ? ["--no-build"] : []),
    ...(extra?.additionalArgs?.trim() ? extra.additionalArgs.trim().split(/\s+/) : []),
  ];
}

/** The file `migrations add <name>` wrote: the newest `<timestamp>_<name>.cs` of the project. */
export async function newestMigration(dir: string, name: string): Promise<string | null> {
  const wanted = new RegExp(`^\\d{14}_${name}\\.(?:cs|fs|vb)$`, "iu");
  const queue = [dir];
  let found: { name: string; path: string } | null = null;
  while (queue.length) {
    // oxlint-disable-next-line no-await-in-loop -- BFS enumeration of the project folder
    for (const entry of await call(commands.fsReadDir(queue.shift()!))) {
      if (entry.kind === "dir") {
        if (!/^(?:\.|bin$|obj$|node_modules$)/.test(entry.name)) queue.push(entry.path);
      } else if (wanted.test(entry.name) && (!found || entry.name > found.name)) found = entry;
    }
  }
  return found?.path ?? null;
}

const TASK = "dotnet.ef";
let running: AbortController | undefined;
export const cancelEf = () => running?.abort();

/** A step without a window of its own, shown as a cancellable status bar task. */
async function progress<T>(title: string, abort: AbortController, work: () => Promise<T>): Promise<T> {
  upsertTask({ id: TASK, title, message: null, fraction: null, done: false, cancel: () => abort.abort() });
  try {
    return await work();
  } finally {
    removeTask(TASK);
  }
}

const fail = (title: string, error: unknown) =>
  notifications().notify({ level: "error", title, body: String(error).trim(), group: "tools" });

async function pickOne(title: string, items: Array<{ key: string; label: string }>, signal: AbortSignal) {
  return (await pickItems({ title, items, multiple: false, signal, verbatim: true }))?.[0] ?? null;
}

const fileItems = (paths: string[]) => paths.map((path) => ({ key: path, label: basename(path) }));

/** The context's project; for a solution or nothing, the only one or the one picked. */
export async function targetProject(arg: unknown, signal: AbortSignal): Promise<string | null> {
  const target = await contextTarget(arg);
  if (target && isDotnetProjectPath(target)) return target;
  await ensureDotnetModel();
  const paths = useDotnet.getState().model.projects.map((p) => p.path);
  if (paths.length < 2) return paths[0] ?? null;
  return pickOne(tx("Select Project"), fileItems(paths), signal);
}

/** Asks before installing: `dotnet ef` is a separate tool. */
function offerTool(problem: "restore" | "install", cwd: string) {
  const args = problem === "restore" ? ["tool", "restore"] : ["tool", "install", "--global", "dotnet-ef"];
  const command = `dotnet ${args.join(" ")}`;
  const install = async () => {
    const abort = new AbortController();
    try {
      await progress(command, abort, () => dotnet(args, cwd, abort.signal));
      notifications().notify({ level: "info", title: tx("dotnet-ef is ready"), group: "tools" });
    } catch (e) {
      if (!abort.signal.aborted) fail(tx("Could not install dotnet-ef"), e);
    }
  };
  notifications().notify({
    level: "warning",
    title: problem === "restore" ? tx("dotnet-ef is not restored") : tx("dotnet-ef is not installed"),
    body: tx`Run ${command} to use EF Core migrations.`,
    group: "tools",
    actions: [{ label: problem === "restore" ? "Restore Tools" : "Install", run: () => void install() }],
  });
}

async function hasTool(cwd: string, abort: AbortController): Promise<boolean> {
  try {
    await progress("dotnet ef", abort, () => dotnet(["ef", "--version"], cwd, abort.signal));
    return true;
  } catch (e) {
    if (abort.signal.aborted) return false;
    const problem = efToolProblem(String(e));
    if (problem) offerTool(problem, cwd);
    else fail(tx("Could not run dotnet ef"), e);
    return false;
  }
}

async function flow(command: EfCommand, arg: unknown, abort: AbortController) {
  const { signal } = abort;
  const project = await targetProject(arg, signal);
  if (!project || signal.aborted) return;
  const cwd = dirname(project);
  if (!(await hasTool(cwd, abort))) return;

  let value = "";
  if (command === "add") {
    const name = await promptInput({
      title: tx("Add Migration"),
      label: tx("Migration name:"),
      validate: migrationNameError,
      signal,
    });
    if (!name) return;
    value = name;
  }

  await progress(tx("Reading .NET projects"), abort, ensureDotnetModel);
  if (signal.aborted) return;
  const { projects } = useDotnet.getState().model;
  const candidates = startupProjects(project, projects);
  // Without an application referencing it, the project runs its own migrations (or says why not).
  const startup =
    candidates.length > 1
      ? await pickOne(tx("Select Startup Project"), fileItems(candidates), signal)
      : (candidates[0] ?? project);
  if (!startup) return;
  const frameworksOf = (path: string) => projects.find((p) => p.path === path)?.frameworks ?? [];
  const frameworks = frameworksOf(startup);
  let framework = "";
  // `dotnet ef` needs one named when either project targets several.
  if (frameworks.length > 1) {
    const items = frameworks.map((f) => ({ key: f, label: f }));
    const picked = await pickOne(tx("Select Target Framework"), items, signal);
    if (!picked) return;
    framework = picked;
  } else if (frameworksOf(project).length > 1) framework = frameworks[0] ?? "";

  const build = (args: string[], onDone?: (success: boolean) => unknown) =>
    executeAction("build.dotnetEf", {
      file: project,
      startup,
      framework,
      args,
      rerun: `dotnet.ef.${command}`,
      onDone,
    });
  const query = (args: string[]) =>
    dotnet(
      [
        "ef",
        ...args,
        "--project",
        project,
        "--startup-project",
        startup,
        ...(framework ? ["--framework", framework] : []),
        "--json",
        "--prefix-output",
      ],
      cwd,
      signal,
    );

  await maybeEditorService()?.saveAll();
  let contexts: Array<{ fullName: string; safeName: string }>;
  try {
    contexts = efData(
      await progress(tx("Building and looking for DbContexts"), abort, async () => {
        // `dotnet ef` cannot even read a project that was never restored.
        await dotnet(["restore", startup], cwd, signal);
        return query(["dbcontext", "list"]);
      }),
    );
  } catch {
    // The same command in the Build window shows the compile errors, or EF's own message.
    if (!signal.aborted) await build(["dbcontext", "list"]);
    return;
  }
  if (!contexts.length) {
    const name = basename(project);
    fail(tx("No DbContext found"), tx`${name} has no DbContext that dotnet ef can create.`);
    return;
  }
  let context = "";
  if (contexts.length > 1) {
    const items = contexts.map((c) => ({ key: c.fullName, label: c.safeName }));
    const picked = await pickOne(tx("Select DbContext"), items, signal);
    if (!picked) return;
    context = picked;
  }

  if (command === "update") {
    let migrations: Array<{ id: string }>;
    try {
      migrations = efData(
        await progress(tx("Listing migrations"), abort, () =>
          query([...efArgs("list", "", context), "--no-connect", "--no-build"]),
        ),
      );
    } catch (e) {
      if (!signal.aborted) fail(tx("Could not list the migrations"), e);
      return;
    }
    const picked = await pickOne(
      tx("Update Database"),
      [
        { key: "latest", label: tx("Latest migration") },
        ...migrations.map((m) => ({ key: m.id, label: m.id })).reverse(),
        { key: "0", label: tx("0 (revert all migrations)") },
      ],
      signal,
    );
    if (!picked) return;
    value = picked === "latest" ? "" : picked;
  }
  if (command === "remove") {
    const name = basename(project);
    const sure = await confirm({
      title: tx("Remove Last Migration"),
      message: tx`Delete the files of the last migration in ${name}?`,
      ok: tx("Remove"),
      signal,
    });
    if (!sure) return;
  }

  if (signal.aborted) return;
  await build(efArgs(command, value, context), async (success) => {
    if (!success) return;
    if (command === "list") toolWindowService().show("build", true);
    if (command !== "add") return;
    const file = await newestMigration(cwd, value);
    if (file) await maybeEditorService()?.openFile(file, { focus: true });
  });
}

/** Runs an EF command with settings from the dialog. */
export async function runEfFromDialog(
  request: import("./efDialogState").EfDialogRequest,
  settings: import("./efDialogState").EfSettings,
): Promise<void> {
  if (running) return;
  const abort = (running = new AbortController());
  const root = useProject.getState().project?.root;
  const unsubscribe = useProject.subscribe((s) => {
    if (s.project?.root !== root) abort.abort();
  });
  try {
    const { command, project } = request;
    const { startup, context, framework, migrationName, outputDir, configuration, noBuild, additionalArgs } = settings;
    const cwd = dirname(project);
    const extra: EfExtraArgs = {
      outputDir: command === "add" ? outputDir : undefined,
      configuration,
      noBuild,
      additionalArgs,
    };

    if (command === "update") {
      // For update, still need to pick the target migration.
      const { signal } = abort;
      const query = (args: string[]) =>
        dotnet(
          [
            "ef",
            ...args,
            "--project",
            project,
            "--startup-project",
            startup,
            ...(framework ? ["--framework", framework] : []),
            "--json",
            "--prefix-output",
          ],
          cwd,
          signal,
        );
      let migrations: Array<{ id: string }>;
      try {
        migrations = efData(
          await progress(tx("Listing migrations"), abort, () =>
            query([...efArgs("list", "", context), "--no-connect", "--no-build"]),
          ),
        );
      } catch (e) {
        if (!signal.aborted) fail(tx("Could not list the migrations"), e);
        return;
      }
      const picked = await pickOne(
        tx("Update Database"),
        [
          { key: "latest", label: tx("Latest migration") },
          ...migrations.map((m) => ({ key: m.id, label: m.id })).reverse(),
          { key: "0", label: tx("0 (revert all migrations)") },
        ],
        signal,
      );
      if (!picked) return;
      const value = picked === "latest" ? "" : picked;
      await maybeEditorService()?.saveAll();
      await executeAction("build.dotnetEf", {
        file: project,
        startup,
        framework,
        args: efArgs(command, value, context, extra),
        rerun: `dotnet.ef.${command}`,
      });
      return;
    }

    if (command === "remove") {
      const name = basename(project);
      const sure = await confirm({
        title: tx("Remove Last Migration"),
        message: tx`Delete the files of the last migration in ${name}?`,
        ok: tx("Remove"),
      });
      if (!sure) return;
    }

    await maybeEditorService()?.saveAll();
    const value = command === "add" ? migrationName : "";
    await executeAction("build.dotnetEf", {
      file: project,
      startup,
      framework,
      args: efArgs(command, value, context, extra),
      rerun: `dotnet.ef.${command}`,
      onDone: async (success: boolean) => {
        if (!success) return;
        if (command === "list") toolWindowService().show("build", true);
        if (command !== "add") return;
        const file = await newestMigration(cwd, value);
        if (file) await maybeEditorService()?.openFile(file, { focus: true });
      },
    });
  } catch (e) {
    if (!abort.signal.aborted) fail(tx("Could not run dotnet ef"), e);
  } finally {
    unsubscribe();
    running = undefined;
  }
}

/** One EF action at a time: its dialogs and the builds would otherwise interleave. */
export async function runEf(command: EfCommand, arg?: unknown): Promise<void> {
  if (running) return;
  const abort = (running = new AbortController());
  const root = useProject.getState().project?.root;
  const unsubscribe = useProject.subscribe((s) => {
    if (s.project?.root !== root) abort.abort();
  });
  try {
    await flow(command, arg, abort);
  } catch (e) {
    if (!abort.signal.aborted) fail(tx("Could not run dotnet ef"), e);
  } finally {
    unsubscribe();
    running = undefined;
  }
}
