import { registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { lazyComponent } from "@/ui";
import { registerMenuGroup, registerToolWindow, toolWindowService } from "@/workbench/contributions";
import {
  buildDotnet,
  cancelDotnet,
  changePackage,
  discoverTests,
  installTrx,
  listPackages,
  reloadDotnet,
  resetDotnet,
  runTests,
  searchPackages,
  selectDotnet,
  selectedProject,
} from "./store";
import { cancelAudit, resetAudit, runAudit } from "./audit";
import { cancelCentral, checkUpdates, refreshCentral, resetCentral, useCentral } from "./central";
import { cancelSources, changeSource, loadSources, resetSources, type SourceOperation } from "./sources";
import { isDotnetProjectPath, isDotnetSolutionPath } from "./target";
import { activateTree } from "./tree";

const NUGET = "nuget";

export function activate() {
  const disposers = [
    registerToolWindow({
      id: NUGET,
      title: "NuGet Packages",
      icon: "library",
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
        category: "Build",
        when: "projectOpen",
        run: async ({ arg }: { arg?: unknown }) => {
          await buildDotnet(op, arg);
          // A restore may bring in other versions: audit that project again (never on build or clean).
          if (op !== "restore") return;
          const target = typeof arg === "string" && arg ? arg : selectedProject()?.path;
          if (target && !isDotnetSolutionPath(target)) await runAudit(target);
        },
      })),
      {
        id: "dotnet.audit",
        title: "Audit NuGet Packages",
        category: "Build",
        when: "projectOpen",
        run: async () => {
          toolWindowService().show(NUGET, true);
          // Vulnerable and deprecated packages, then the outdated check: one command each, as the CLI allows one filter at a time.
          if (await runAudit()) await checkUpdates();
        },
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
          return Promise.resolve(changePackage(a.id, a.version))
            .then(() => refreshCentral())
            .then(() => (useCentral.getState().checked ? checkUpdates() : undefined));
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
        run: () => {
          toolWindowService().show(NUGET, true);
          return checkUpdates();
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
          { kind: "action", action: "dotnet.restore", arg: path },
          { kind: "action", action: "dotnet.clean", arg: path },
        ];
      },
    }),
    // #5635: discovered solutions and projects as Project view nodes.
    activateTree(),
  ];
  return () => {
    resetDotnet();
    resetSources();
    resetCentral();
    resetAudit();
    disposers.reverse().forEach((d) => d());
  };
}
