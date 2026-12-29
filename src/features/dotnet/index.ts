import { lazyEditorExtension, registerEditorContribution } from "@/editor/api";
import { executeAction, registerActions } from "@/platform/actions";
import { basename, useProject } from "@/platform/project";
import { fileIconName, lazyComponent } from "@/ui";
import { call, commands } from "@/platform/ipc";
import type { MenuItem } from "@/ui/Menu";
import {
  maybeEditorService,
  registerEditorKind,
  registerFileEditorProvider,
  registerMenuGroup,
  registerOverlay,
  registerToolWindow,
  toolWindowService,
} from "@/workbench/contributions";
import {
  useDotnet,
  buildDotnet,
  cancelDotnet,
  changePackage,
  contextTarget,
  discoverTests,
  installTrx,
  listPackages,
  reloadDotnet,
  ensureDotnetModel,
  resetDotnet,
  runTests,
  searchPackages,
  selectDotnet,
  selectedProject,
} from "./store";
import { cancelAudit, resetAudit, runAudit } from "./audit";
import { cancelCentral, checkUpdates, refreshCentral, resetCentral, useCentral } from "./central";
import { cancelSources, changeSource, loadSources, resetSources, type SourceOperation } from "./sources";
import {
  addProjectReference,
  addProjectsToSolution,
  cancelDotnetEdit,
  editItems,
  newSolutionFolder,
  newSolutionProject,
  removeProjectFromSolution,
  removeProjectReference,
  removeSolutionFolderAt,
  renameSolutionFolderAt,
} from "./edit";
import { isDotnetFormatPath, isDotnetProjectPath, isDotnetSolutionPath } from "./target";
import { closePublish, openPublish } from "./publish";
import { cancelEf, type EfCommand } from "./ef";
import { openEfDialog } from "./efDialogState";
import { manageUserSecrets } from "./userSecrets";
import { T4_RUN, isT4Template, runT4 } from "./t4";
import { isVirtualUri } from "@/platform/virtualDocs";
import { activateTree } from "./tree";
import { registerDotnetSolutionScope } from "./solutionScope";
import { assemblyActions } from "./assembly/actions";
import { ASSEMBLY_KIND, assemblyInput, isAssemblyCandidate } from "./assembly/model";

const NUGET = "nuget";

/** The title in Find Action, and the shorter one under the project menu's "Entity Framework Core". */
const EF_ACTIONS: Array<[EfCommand, title: string, menu: string]> = [
  ["add", "Add EF Core Migration…", "Add Migration…"],
  ["remove", "Remove Last EF Core Migration…", "Remove Last Migration…"],
  ["list", "List EF Core Migrations", "List Migrations"],
  ["update", "Update Database (EF Core)…", "Update Database…"],
];

/** Rider's Manage NuGet Packages: the NuGet window, switched to the given (or context) project. */
async function managePackages(arg: unknown) {
  toolWindowService().show(NUGET, true);
  const path = await contextTarget(arg);
  if (!path || !isDotnetProjectPath(path)) return;
  // Joins the window's first scan instead of aborting it; a running install or build is not aborted either.
  await ensureDotnetModel();
  if (useDotnet.getState().busy) return;
  if (useDotnet.getState().selected !== path) await selectDotnet(path);
  if (useDotnet.getState().selected === path) await listPackages();
}

function projectToolItems(path: string): MenuItem[] {
  return [
    { kind: "action", action: "dotnet.managePackages", arg: path },
    { kind: "action", action: "dotnet.publish", arg: path },
    {
      label: "Entity Framework Core",
      submenu: EF_ACTIONS.map(([command, , label]): MenuItem => ({
        kind: "action",
        action: `dotnet.ef.${command}`,
        arg: path,
        label,
      })),
    },
    { kind: "action", action: "dotnet.userSecrets", arg: path },
  ];
}

export function activate() {
  const disposers = [
    // Rider's unused types: a C# class no code outside itself uses is greyed out.
    registerEditorContribution({
      id: "dotnet.unusedTypes",
      order: 60,
      extensions: lazyEditorExtension(
        (ctx) => ctx.language === "csharp" && !ctx.virtual,
        () => import("./unusedTypes").then((m) => m.unusedTypesExtension),
      ),
    }),
    registerToolWindow({
      id: NUGET,
      title: "NuGet Packages",
      icon: "toolwindow-nuget",
      anchor: "bottom",
      // Listed under the stripe's "…" until first opened: most projects are not .NET ones.
      stripe: "onUse",
      order: 29,
      component: lazyComponent(() => import("./NugetView").then((m) => m.NugetView)),
    }),
    registerActions([
      {
        id: "dotnet.reload",
        title: "Reload .NET Workspace",
        category: "Build",
        when: "projectOpen",
        run: () => reloadDotnet(),
      },
      {
        id: "dotnet.cancel",
        title: "Cancel .NET Operation",
        category: "Build",
        run: () => {
          cancelDotnet();
          cancelSources();
          cancelCentral();
          cancelAudit();
          cancelDotnetEdit();
          cancelEf();
        },
      },
      // #7421: solution and project-reference edits; the Project view menu passes the paths.
      {
        id: "dotnet.solution.newProject",
        title: "Add New Project to Solution",
        category: "Build",
        hidden: true,
        run: ({ arg }) => {
          const a = arg as { solution: string; folder?: string[] };
          return newSolutionProject(a.solution, a.folder);
        },
      },
      {
        id: "dotnet.solution.addProject",
        title: "Add Existing Project to Solution",
        category: "Build",
        hidden: true,
        run: ({ arg }) => {
          const a = arg as { solution: string; projects?: string[] };
          return addProjectsToSolution(a.solution, a.projects);
        },
      },
      {
        id: "dotnet.solution.removeProject",
        title: "Remove Project from Solution",
        category: "Build",
        hidden: true,
        run: ({ arg }) => {
          const a = arg as { solution: string; project: string };
          return removeProjectFromSolution(a.solution, a.project);
        },
      },
      {
        id: "dotnet.solution.newFolder",
        title: "New Solution Folder",
        category: "Build",
        hidden: true,
        run: ({ arg }) => {
          const a = arg as { solution: string; folder?: string[] };
          return newSolutionFolder(a.solution, a.folder);
        },
      },
      {
        id: "dotnet.solution.renameFolder",
        title: "Rename Solution Folder",
        category: "Build",
        hidden: true,
        run: ({ arg }) => {
          const a = arg as { solution: string; folder: string[] };
          return renameSolutionFolderAt(a.solution, a.folder);
        },
      },
      {
        id: "dotnet.solution.removeFolder",
        title: "Remove Solution Folder",
        category: "Build",
        hidden: true,
        run: ({ arg }) => {
          const a = arg as { solution: string; folder: string[] };
          return removeSolutionFolderAt(a.solution, a.folder);
        },
      },
      {
        id: "dotnet.project.editFile",
        title: "Edit Project File",
        category: "File",
        hidden: true,
        run: async ({ arg }) => {
          if (typeof arg === "string") await maybeEditorService()?.openFile(arg, { focus: true });
        },
      },
      {
        id: "dotnet.project.addReference",
        title: "Add Project Reference",
        category: "Build",
        hidden: true,
        run: ({ arg }) => {
          const a = arg as { project: string; reference?: string };
          return addProjectReference(a.project, a.reference);
        },
      },
      {
        id: "dotnet.project.removeReference",
        title: "Remove Project Reference",
        category: "Build",
        hidden: true,
        run: ({ arg }) => {
          const a = arg as { project: string; reference: string };
          return removeProjectReference(a.project, a.reference);
        },
      },
      {
        id: "dotnet.select",
        title: "Select .NET Project",
        category: "Build",
        hidden: true,
        run: ({ arg }) => {
          const a = arg as { path: string; configuration?: string; framework?: string };
          return selectDotnet(a.path, a.configuration, a.framework);
        },
      },
      ...(["build", "restore", "clean"] as const).map((op) => ({
        id: `dotnet.${op}`,
        title: op === "build" ? "Build .NET Project" : op === "restore" ? "Restore .NET Project" : "Clean .NET Project",
        ...(op === "restore" ? { icon: "project-dotnet" } : {}),
        category: "Build",
        when: "projectOpen",
        run: ({ arg }: { arg?: unknown }) => buildDotnet(op, arg, runAudit),
      })),
      ...[false, true].map((verify) => ({
        id: verify ? "dotnet.formatVerify" : "dotnet.format",
        title: verify ? "Verify dotnet format (No Changes)" : "Run dotnet format",
        category: "Build",
        when: "projectOpen",
        run: async ({ arg }: { arg?: unknown }) => {
          const file = await contextTarget(arg);
          if (file && isDotnetFormatPath(file)) await executeAction("build.dotnetFormat", { file, verify });
        },
      })),
      {
        id: "dotnet.publish",
        title: "Publish .NET Project…",
        category: "Build",
        when: "projectOpen",
        run: ({ arg }) => openPublish(arg),
      },
      ...EF_ACTIONS.map(([command, title]) => ({
        id: `dotnet.ef.${command}`,
        title,
        category: "Build",
        when: "projectOpen && !build.running",
        run: ({ arg }: { arg?: unknown }) => openEfDialog(command, arg),
      })),
      {
        id: T4_RUN,
        title: "Run T4 Template",
        category: "Build",
        keywords: ["tt", "text template", "generate"],
        when: "projectOpen && !build.running",
        enabled: ({ arg }) => isT4Template(typeof arg === "string" ? arg : (maybeEditorService()?.activePath() ?? "")),
        run: ({ arg }) => runT4(arg),
      },
      {
        id: "dotnet.userSecrets",
        title: "Manage User Secrets",
        category: "Build",
        when: "projectOpen",
        run: ({ arg }) => manageUserSecrets(arg),
      },
      {
        id: "dotnet.audit",
        title: "Audit NuGet Packages",
        category: "Build",
        when: "projectOpen",
        run: async () => {
          toolWindowService().show(NUGET, true);
          const project = selectedProject()?.path;
          if (project && (await runAudit(project)) && selectedProject()?.path === project) await checkUpdates();
        },
      },
      {
        id: "dotnet.managePackages",
        title: "Manage NuGet Packages",
        category: "Build",
        when: "projectOpen",
        run: ({ arg }) => managePackages(arg),
      },
      {
        id: "dotnet.packages",
        title: "Refresh NuGet Packages",
        category: "Build",
        when: "projectOpen",
        run: () => {
          toolWindowService().show(NUGET, true);
          return listPackages();
        },
      },
      {
        id: "dotnet.search",
        title: "Search NuGet Packages",
        category: "Build",
        hidden: true,
        run: ({ arg }) => {
          const a = arg as { query: string; exact?: boolean };
          return searchPackages(a.query, a.exact);
        },
      },
      {
        id: "dotnet.packageChange",
        title: "Change NuGet Package",
        category: "Build",
        hidden: true,
        run: ({ arg }) => {
          const a = arg as { id: string; version: string | null };
          // A change can write Directory.Packages.props or the project: re-read where versions live.
          const project = useDotnet.getState().selected;
          const checked = useCentral.getState().project === project && useCentral.getState().checked;
          return Promise.resolve(changePackage(a.id, a.version))
            .then(() => (useDotnet.getState().selected === project ? refreshCentral() : undefined))
            .then(() => (checked && useDotnet.getState().selected === project ? checkUpdates() : undefined));
        },
      },
      {
        id: "dotnet.centralRefresh",
        title: "Refresh Central Package Management",
        category: "Build",
        hidden: true,
        run: () => refreshCentral(),
      },
      {
        id: "dotnet.checkUpdates",
        title: "Check NuGet Package Updates",
        category: "Build",
        when: "projectOpen",
        run: async () => {
          toolWindowService().show(NUGET, true);
          const root = useProject.getState().project?.root;
          await ensureDotnetModel();
          if (useProject.getState().project?.root === root) return checkUpdates();
        },
      },
      {
        id: "dotnet.sources",
        title: "Refresh NuGet Package Sources",
        category: "Build",
        hidden: true,
        run: () => loadSources(),
      },
      {
        id: "dotnet.sourceChange",
        title: "Change NuGet Package Source",
        category: "Build",
        hidden: true,
        run: ({ arg }) => {
          const a = arg as { op: SourceOperation; name: string; url?: string };
          return changeSource(a.op, a.name, a.url);
        },
      },
      {
        id: "dotnet.discover",
        title: "Discover .NET Tests",
        category: "Run",
        when: "projectOpen",
        run: () => discoverTests(),
      },
      {
        id: "dotnet.test",
        title: "Run .NET Tests",
        category: "Run",
        when: "projectOpen",
        run: async ({ arg }) => {
          await runTests(typeof arg === "string" ? arg : undefined);
        },
      },
      {
        id: "dotnet.installTrx",
        title: "Install TRX reporting",
        category: "Build",
        when: "projectOpen",
        run: () => installTrx(),
      },
    ]),
    useProject.subscribe((s, old) => {
      if (s.project?.root !== old.project?.root) {
        resetDotnet();
        resetSources();
        resetCentral();
        resetAudit();
        closePublish();
      }
    }),
    // #5635: build / restore / clean act on the right-clicked solution or project.
    registerMenuGroup({
      id: "dotnet.project",
      menus: ["projectView"],
      order: 45,
      items: (_menu, { paths, dirs }) => {
        const path = paths.length === 1 && !dirs?.[0] ? paths[0]! : null;
        if (!path || !(isDotnetProjectPath(path) || isDotnetSolutionPath(path))) return [];
        return [
          { kind: "action", action: "dotnet.build", arg: path },
          // Restore is the shared install item (`run.installDependencies`).
          { kind: "action", action: "dotnet.clean", arg: path },
          ...(isDotnetFormatPath(path)
            ? (["dotnet.format", "dotnet.formatVerify"] as const).map((action): MenuItem => ({
                kind: "action",
                action,
                arg: path,
              }))
            : []),
          ...(isDotnetProjectPath(path) ? projectToolItems(path) : []),
          ...editItems(path),
        ];
      },
    }),
    registerOverlay({
      id: "dotnet.publish",
      component: lazyComponent(() => import("./PublishDialog").then((m) => m.PublishDialogHost)),
    }),
    registerOverlay({
      id: "dotnet.ef",
      component: lazyComponent(() => import("./EfDialog").then((m) => m.EfDialogHost)),
    }),
    // A `.tt` template in the editor, its tab or the project view runs with `t4`.
    registerMenuGroup({
      id: "dotnet.t4",
      menus: ["editor", "editorTab", "projectView"],
      order: 46,
      items: (_menu, { paths, dirs }) => {
        const path = paths.length === 1 && !dirs?.[0] ? paths[0]! : null;
        return path && !isVirtualUri(path) && isT4Template(path) && useProject.getState().project
          ? [{ kind: "action", action: T4_RUN, arg: path }]
          : [];
      },
    }),
    // #5635: discovered solutions and projects as Project view nodes.
    activateTree(),
    registerDotnetSolutionScope(),
    // A .NET assembly opens as its type tree (#8836); native binaries keep the hex view.
    registerEditorKind({
      kind: ASSEMBLY_KIND,
      component: lazyComponent(() => import("./assembly/AssemblyView").then((m) => m.AssemblyView)),
      title: (input) => basename(input.path ?? input.key),
      icon: (input) => fileIconName(basename(input.path ?? input.key)),
      restorable: true,
      // Switching back keeps the expanded tree instead of listing the types again.
      keepAlive: true,
    }),
    registerFileEditorProvider({
      id: "dotnet.assembly",
      order: 40,
      resolve: async (path) =>
        isAssemblyCandidate(path) && (await call(commands.assemblyProbe(path)).catch(() => false))
          ? assemblyInput(path)
          : null,
    }),
    registerActions(assemblyActions()),
  ];
  return () => {
    resetDotnet();
    resetSources();
    resetCentral();
    resetAudit();
    disposers.reverse().forEach((d) => d());
  };
}
