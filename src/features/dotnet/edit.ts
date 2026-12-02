/**
 * Solution and project-reference edits from the Project view (#7421): `dotnet sln add|remove`
 * and `dotnet add|remove reference` through the same trusted, cancellable process host as
 * Build / Restore / Clean. Edits run one at a time (two writers on one `.sln` would race);
 * afterwards the workspace reloads so the tree shows the new state, and a CLI failure
 * surfaces as a notification.
 */
import { dotnet } from "@/platform/dotnet";
import { tx } from "@/platform/i18n";
import { choosePaths } from "@/platform/choosePath";
import { basename, dirname } from "@/platform/project";
import type { MenuItem } from "@/ui/Menu";
import { notifications } from "@/workbench/contributions";
import { reloadDotnet, useDotnet } from "./store";
import { isDotnetSolutionPath } from "./target";

let queue: Promise<unknown> = Promise.resolve();
/** Edits that are queued or running: Cancel aborts all of them. */
const pending = new Set<AbortController>();

export const cancelDotnetEdit = () => pending.forEach((c) => c.abort());

/** The CLI arguments of an edit; `solution` and `project` are absolute paths. */
export const slnArgs = (op: "add" | "remove", solution: string, projects: string[]) => [
  "sln",
  solution,
  op,
  ...projects,
];
export const referenceArgs = (op: "add" | "remove", project: string, references: string[]) => [
  op,
  project,
  "reference",
  ...references,
];

/** Runs `args` after the edits queued before it, then reloads the model. */
function run(title: string, args: string[], cwd: string): Promise<void> {
  const abort = new AbortController();
  pending.add(abort);
  const next = queue.then(async () => {
    try {
      await dotnet(args, cwd, abort.signal);
    } catch (e) {
      if (!abort.signal.aborted)
        notifications().notify({ level: "error", title, body: String(e).trim(), group: "tools" });
      return;
    } finally {
      pending.delete(abort);
    }
    await reloadDotnet();
  });
  queue = next;
  return next;
}

const PROJECT_FILTER = [{ name: ".NET project", extensions: ["csproj", "fsproj", "vbproj"] }];

export async function addProjectsToSolution(solution: string, projects?: string[]) {
  const picked =
    projects ??
    (await choosePaths({
      directory: false,
      title: tx("Add Existing Project"),
      defaultPath: dirname(solution),
      filters: PROJECT_FILTER,
    }));
  if (!picked.length) return;
  return run(tx("Could not add the project to the solution"), slnArgs("add", solution, picked), dirname(solution));
}

export function removeProjectFromSolution(solution: string, project: string) {
  return run(
    tx("Could not remove the project from the solution"),
    slnArgs("remove", solution, [project]),
    dirname(solution),
  );
}

export async function addProjectReference(project: string, reference?: string) {
  const picked =
    reference ??
    (await choosePaths({
      directory: false,
      title: tx("Add Project Reference"),
      defaultPath: dirname(project),
      filters: PROJECT_FILTER,
    }));
  const list = typeof picked === "string" ? [picked] : picked;
  if (!list.length) return;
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

export function editItems(path: string): MenuItem[] {
  const { model } = useDotnet.getState();
  if (isDotnetSolutionPath(path))
    return [
      { kind: "separator" },
      { kind: "action", action: "dotnet.solution.addProject", arg: { solution: path }, label: "Add Existing Project…" },
    ];
  const solutions = model.solutions.filter((s) => s.projects.includes(path));
  const references = model.projects.find((p) => p.path === path)?.references ?? [];
  return [
    { kind: "separator" },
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
