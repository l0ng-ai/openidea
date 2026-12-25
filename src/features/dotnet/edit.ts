/**
 * Solution and project-reference edits from the Project view (#7421): `dotnet sln add|remove`
 * and `dotnet add|remove reference` through the same trusted, cancellable process host as
 * Build / Restore / Clean. Edits run one at a time (two writers on one `.sln` would race);
 * afterwards the workspace reloads so the tree shows the new state, and a CLI failure
 * surfaces as a notification.
 */
import { dotnet, dotnetAbsolutePath, isXmlSolution, parseSolution } from "@/platform/dotnet";
import { executeAction } from "@/platform/actions";
import { call, commands, IpcError, isCancelled } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { choosePaths } from "@/platform/choosePath";
import { basename, dirname, useProject } from "@/platform/project";
import { confirmProjectTrust } from "@/platform/projectTrust";
import type { MenuItem } from "@/ui/Menu";
import { notifications } from "@/workbench/contributions";
import { promptInput } from "@/workbench/inputDialogs";
import { confirm } from "@/workbench/messages";
import {
  addSolutionFolder,
  childFolders,
  INVALID_NAME_CHARS as characters,
  moveUpConflict,
  nameProblem,
  removeSolutionFolder,
  renameSolutionFolder,
  replacement,
  SolutionFolderMissing,
} from "./solutionFolders";
import { reloadDotnet, rereadSolution, useDotnet } from "./store";
import { isDotnetProjectPath, isDotnetSolutionPath } from "./target";

let queue: Promise<unknown> = Promise.resolve();
/** Edits that are queued or running: Cancel aborts all of them. */
const pending = new Set<AbortController>();

export const cancelDotnetEdit = () => pending.forEach((c) => c.abort());

/** The CLI arguments of an edit; `solution` and `project` are absolute paths. */
export const slnArgs = (op: "add" | "remove", solution: string, projects: string[], folder?: string[]) => [
  "sln",
  solution,
  op,
  ...placement(folder),
  ...projects,
];
/**
 * The solution folder a project goes to, `[]` being the solution's top level. Without either
 * option the CLI makes solution folders out of the project's path.
 */
const placement = (folder?: string[]) =>
  !folder ? [] : folder.length ? ["--solution-folder", folder.join("/")] : ["--in-root"];
export const referenceArgs = (op: "add" | "remove", project: string, references: string[]) => [
  op,
  project,
  "reference",
  ...references,
];

/**
 * `dotnet sln add` exits 0 without adding a project whose file name another project of the
 * solution already has ("already contains project"); the projects missing from `dotnet sln list`
 * afterwards are warned about instead of passing as added.
 */
async function warnIfNotAdded(solution: string, projects: string[], signal: AbortSignal) {
  let output: string;
  try {
    output = await dotnet(["sln", solution, "list"], dirname(solution), signal);
  } catch {
    return; // The add itself succeeded; a failing list is not worth a false alarm.
  }
  const listed = output
    .split(/\r?\n/)
    .filter((line) => /\.(?:cs|fs|vb)proj$/i.test(line.trim()))
    .map((line) => dotnetAbsolutePath(dirname(solution), line.trim()));
  const missing = projects.filter((path) => !listed.includes(dotnetAbsolutePath(dirname(solution), path)));
  const names = missing.map(basename).join(", ");
  if (missing.length)
    notifications().notify({
      level: "warning",
      title: tx("The project was not added to the solution"),
      body: tx`The solution already contains a project with the same name as ${names}.`,
      group: "tools",
    });
}

/** Runs `args` after the edits queued before it, then reloads the model. */
function run(
  title: string,
  args: string[],
  cwd: string,
  check?: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  return enqueue(
    title,
    async (signal, written) => {
      await dotnet(args, cwd, signal);
      written();
      await check?.(signal);
    },
    reloadDotnet,
  );
}

/** Runs `edit` after the edits queued before it, then `refresh` when it may have written something. */
function enqueue(
  title: string,
  edit: (signal: AbortSignal, written: () => void) => Promise<void>,
  refresh: () => Promise<void> | undefined,
): Promise<void> {
  const root = useProject.getState().project?.root;
  const stillInProject = () => useProject.getState().project?.root === root;
  const abort = new AbortController();
  const unsubscribe = useProject.subscribe(() => {
    if (!stillInProject()) abort.abort();
  });
  pending.add(abort);
  const next = queue
    .catch(() => {})
    .then(async () => {
      try {
        if (abort.signal.aborted) return;
        let changed = false;
        try {
          await edit(abort.signal, () => (changed = true));
        } catch (e) {
          // A CLI process can have written part of a multi-entry edit before failing.
          // An IPC rejection means the process could not be started.
          changed ||= !(e instanceof IpcError);
          if (!abort.signal.aborted)
            notifications().notify({ level: "error", title, body: String(e).trim(), group: "tools" });
        }
        if (changed && stillInProject()) await refresh();
      } finally {
        unsubscribe();
        pending.delete(abort);
      }
    });
  queue = next;
  return next;
}

const PROJECT_FILTER = [{ name: ".NET project", extensions: ["csproj", "fsproj", "vbproj"] }];

export async function addProjectsToSolution(solution: string, projects?: string[], folder?: string[]) {
  const root = useProject.getState().project?.root;
  const picked =
    projects ??
    (await choosePaths({
      directory: false,
      title: tx("Add Existing Project"),
      defaultPath: dirname(solution),
      filters: PROJECT_FILTER,
    }));
  if (!picked.length || useProject.getState().project?.root !== root) return;
  return run(
    tx("Could not add the project to the solution"),
    slnArgs("add", solution, picked, folder),
    dirname(solution),
    (signal) => warnIfNotAdded(solution, picked, signal),
  );
}

const BUILD_DIRS = new Set(["bin", "obj", "node_modules"]);

/** The solution and project files `dotnet new` made in `dir`, at any depth. */
async function createdFiles(dir: string): Promise<string[]> {
  const entries = await call(commands.fsReadDir(dir));
  const nested = await Promise.all(
    entries.filter((e) => e.kind === "dir" && !BUILD_DIRS.has(e.name)).map((e) => createdFiles(e.path)),
  );
  const own = entries.map((e) => e.path).filter((path) => isDotnetProjectPath(path) || isDotnetSolutionPath(path));
  return [...own, ...nested.flat()];
}

/** The SDK `global.json` selects, so the form offers its templates; empty without a pin. */
async function pinnedSdk(): Promise<string> {
  const status = await call(commands.sdkDotnetStatus()).catch(() => null);
  return status?.globalJson?.version ? (status.effective ?? "") : "";
}

/** Rider's Add › New Project: the .NET templates of New Project, beside the solution and added to it. */
export async function newSolutionProject(solution: string, folder: string[] = []) {
  const root = useProject.getState().project?.root;
  if (!root) return;
  const isCurrent = () => useProject.getState().project?.root === root;
  try {
    // `dotnet new` restores inside the solution's folder, which runs the MSBuild files there.
    await confirmProjectTrust(root, "current", true, isCurrent);
  } catch (e) {
    if (isCancelled(e)) return;
    throw e;
  }
  const sdk = await pinnedSdk();
  if (!isCurrent()) return;
  await executeAction("project.newModule", {
    directory: dirname(solution),
    preset: { title: "Add New Project", generator: "dotnet", values: { solution: "existing", sdk } },
    onCreated: async (dir: string) => {
      const files = await createdFiles(dir);
      const projects = files.filter(isDotnetProjectPath);
      if (!projects.length) throw new Error(tx("The template created no project to add to the solution"));
      // Blazor with a client project brings a solution of its own, which would show beside this one.
      await Promise.all(files.filter(isDotnetSolutionPath).map((own) => commands.fsDelete(own, true).catch(() => {})));
      // Not awaited: the dialog closes, and the edit reports its own failure.
      void addProjectsToSolution(solution, projects, folder);
    },
  });
}

export function removeProjectFromSolution(solution: string, project: string) {
  return run(
    tx("Could not remove the project from the solution"),
    slnArgs("remove", solution, [project]),
    dirname(solution),
  );
}

/** Rewrites the solution file as one undoable edit; an open editor's unsaved text is kept. */
function editSolutionFile(title: string, solution: string, change: (text: string, xml: boolean) => string) {
  return enqueue(
    title,
    async (signal, written) => {
      const text = (await call(commands.fsReadText(solution))).replace(/\r\n?/g, "\n");
      signal.throwIfAborted();
      let next: string;
      try {
        next = change(text, isXmlSolution(solution));
      } catch (e) {
        if (!(e instanceof SolutionFolderMissing)) throw e;
        throw new Error(tx("The solution folder is no longer in the solution"), { cause: e });
      }
      if (next === text) return;
      const { from, to, insert } = replacement(text, next);
      const position = (offset: number) => {
        const before = text.slice(0, offset);
        return { line: before.split("\n").length - 1, col: offset - (before.lastIndexOf("\n") + 1) };
      };
      const range = { start: position(from), end: position(to) };
      await call(
        commands.applyWorkspaceEdit({
          files: [{ kind: "edit", path: solution, edits: [{ range, new_text: insert }] }],
        }),
      );
      written();
    },
    () => rereadSolution(solution),
  );
}

async function solutionFoldersOf(solution: string) {
  return parseSolution(solution, await call(commands.fsReadText(solution))).folders ?? [];
}

async function promptFolderName(title: string, okLabel: string, siblings: string[], initial?: string) {
  const root = useProject.getState().project?.root;
  const name = await promptInput({
    title,
    label: "Name:",
    initial,
    okLabel,
    validate: (value) => {
      const typed = value.trim();
      switch (nameProblem(typed, siblings)) {
        case "empty":
          return tx("Enter a name");
        case "characters":
          return tx`The name can't contain any of these characters: ${characters}`;
        case "taken":
          return tx`A solution folder named '${typed}' already exists here`;
        default:
          return null;
      }
    },
  });
  return useProject.getState().project?.root === root ? name : null;
}

/** New Solution Folder in the solution, or in its solution folder `parent`. */
export async function newSolutionFolder(solution: string, parent: string[] = []) {
  const siblings = childFolders(await solutionFoldersOf(solution), parent);
  const name = await promptFolderName("New Solution Folder", "Create", siblings);
  if (!name) return;
  return editSolutionFile(tx("Could not create the solution folder"), solution, (text, xml) =>
    addSolutionFolder(text, xml, parent, name),
  );
}

export async function renameSolutionFolderAt(solution: string, folder: string[]) {
  const current = folder.at(-1)!;
  const siblings = childFolders(await solutionFoldersOf(solution), folder.slice(0, -1)).filter((n) => n !== current);
  const name = await promptFolderName("Rename Solution Folder", "Rename", siblings, current);
  if (!name || name === current) return;
  return editSolutionFile(tx("Could not rename the solution folder"), solution, (text, xml) =>
    renameSolutionFolder(text, xml, folder, name),
  );
}

/** Removes a solution folder, never what is in it: that moves up a level. */
export async function removeSolutionFolderAt(solution: string, folder: string[]) {
  const root = useProject.getState().project?.root;
  const title = tx("Could not remove the solution folder");
  const name = folder.at(-1)!;
  const folders = await solutionFoldersOf(solution);
  const conflict = moveUpConflict(folders, folder);
  if (conflict !== undefined) {
    const body = tx`The level above already has a solution folder named '${conflict}'. Rename one of them first.`;
    notifications().notify({ level: "error", title, body, group: "tools" });
    return;
  }
  const own = folders.filter(({ path }) => JSON.stringify(path) === JSON.stringify(folder));
  const files = own.some((f) => f.files.length);
  if (files || own.some((f) => f.projects.length) || childFolders(folders, folder).length) {
    const lost = files && folder.length === 1;
    const confirmed = await confirm({
      title: "Remove Solution Folder",
      message: lost
        ? tx`Remove '${name}' from the solution? Its projects and folders move up a level, and its solution items are removed from the solution. No files are deleted from disk.`
        : tx`Remove '${name}' from the solution? Its content moves up a level. No files are deleted from disk.`,
      ok: "Remove",
    });
    if (!confirmed || useProject.getState().project?.root !== root) return;
  }
  return editSolutionFile(title, solution, (text, xml) => removeSolutionFolder(text, xml, folder));
}

export async function addProjectReference(project: string, reference?: string) {
  const root = useProject.getState().project?.root;
  const picked =
    reference ??
    (await choosePaths({
      directory: false,
      title: tx("Add Project Reference"),
      defaultPath: dirname(project),
      filters: PROJECT_FILTER,
    }));
  const list = typeof picked === "string" ? [picked] : picked;
  if (!list.length || useProject.getState().project?.root !== root) return;
  return run(tx("Could not add the project reference"), referenceArgs("add", project, list), dirname(project));
}

export function removeProjectReference(project: string, reference: string) {
  return run(
    tx("Could not remove the project reference"),
    referenceArgs("remove", project, [reference]),
    dirname(project),
  );
}

/** #7421: the solution / reference edits of a solution or project node. */
const solutionName = (path: string) => basename(path).replace(/\.slnx?$/i, "");

/** Add New Project of a solution, or of its solution folder `folder`. */
export const newProjectItem = (solution: string, folder: string[] = []): MenuItem => ({
  kind: "action",
  action: "dotnet.solution.newProject",
  arg: { solution, folder },
  label: "Add New Project…",
});

const newFolderItem = (solution: string, folder: string[] = []): MenuItem => ({
  kind: "action",
  action: "dotnet.solution.newFolder",
  arg: { solution, folder },
  label: "New Solution Folder…",
});

/** The menu of the solution folder `folder`. */
export const solutionFolderItems = (solution: string, folder: string[]): MenuItem[] => [
  newProjectItem(solution, folder),
  newFolderItem(solution, folder),
  { kind: "separator" },
  { kind: "action", action: "dotnet.solution.renameFolder", arg: { solution, folder }, label: "Rename…" },
  { kind: "action", action: "dotnet.solution.removeFolder", arg: { solution, folder }, label: "Remove" },
];

export function editItems(path: string): MenuItem[] {
  const { model } = useDotnet.getState();
  if (isDotnetSolutionPath(path))
    return [
      { kind: "separator" },
      newProjectItem(path),
      { kind: "action", action: "dotnet.solution.addProject", arg: { solution: path }, label: "Add Existing Project…" },
      newFolderItem(path),
    ];
  const solutions = model.solutions.filter((s) => s.projects.includes(path));
  const references = model.projects.find((p) => p.path === path)?.references ?? [];
  return [
    { kind: "separator" },
    // The project node lists the project's folder: its project file opens from here.
    {
      kind: "action",
      action: "dotnet.project.editFile",
      arg: path,
      label: tx`Edit '${basename(path)}'`,
      verbatim: true,
    },
    { kind: "action", action: "dotnet.project.addReference", arg: { project: path }, label: "Add Project Reference…" },
    ...(references.length
      ? [
          {
            label: "Remove Project Reference",
            submenu: references.map((reference): MenuItem => ({
              kind: "action",
              action: "dotnet.project.removeReference",
              arg: { project: path, reference },
              label: basename(reference),
              verbatim: true,
            })),
          } satisfies MenuItem,
        ]
      : []),
    ...solutions.map((s): MenuItem => ({
      kind: "action",
      action: "dotnet.solution.removeProject",
      arg: { solution: s.path, project: path },
      label: solutions.length > 1 ? tx`Remove from Solution '${solutionName(s.path)}'` : "Remove from Solution",
      verbatim: solutions.length > 1,
    })),
  ];
}
