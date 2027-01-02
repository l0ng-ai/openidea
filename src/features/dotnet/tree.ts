/**
 * Discovered .NET solutions and projects (#5635, #10693) as the logical Solution
 * view: one `Solution '<name>'` group per solution, projects/assemblies grouped
 * under it with their references and packages, and standalone projects as roots
 * of their own. Projects are logical groupings — their physical folders stay in
 * the file views. The model comes from the one shared workspace scan
 * (`ensureDotnetModel`, the scan the NuGet window and context actions share);
 * roots re-register in place on change (as External Libraries does) and nothing
 * registers while the model is empty. The scan starts only when the file index
 * shows .NET files (a cheap index lookup, retried once indexing finishes), so a
 * workspace without .NET pays nothing on open. Discovery states (#5635 item 4)
 * appear only for indexed solutions or projects directly in a content root.
 */
import type { DotnetProject, DotnetSolution, DotnetWorkspace } from "@/platform/dotnet";
import { tx } from "@/platform/i18n";
import { call, commands, onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { basename, dirname, useProject } from "@/platform/project";
import { fileIconName } from "@/ui/icons";
import {
  registerProjectViewRoot,
  type ProjectViewRootContribution,
  type ProjectViewRootEntry,
} from "@/workbench/contributions";
import { pageGate } from "@/workbench/mobile/pageGate";
import { solutionFolderItems } from "./edit";
import { ensureDotnetModel, rereadSolution, useDotnet } from "./store";
import { isDotnetProjectPath, isDotnetSolutionPath } from "./target";

const ICON = "project-dotnet";
const SOLUTION_ICON = "project-solution";
const SOLUTION_FOLDER_ICON = "project-solution-folder";

const PROJECT_ICONS: Record<string, string> = {
  csproj: "project-csharp",
  fsproj: "project-fsharp",
  vbproj: "project-vb",
};

/** A project's icon, as in Rider: the language of its project file. */
const projectIcon = (path: string) => PROJECT_ICONS[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? ICON;
const PROJECT_EXCLUDED_DIRS = ["bin", "obj"];

const solutionId = (path: string) => `dotnetSolution:${path}`;
const projectId = (path: string) => `dotnetProject:${path}`;

/** The name a solution node shows: the file's name without its extension. */
const solutionName = (path: string) => {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
};

/** File-index queries for the candidate check: exact solution and project extensions so fuzzy search doesn't match non-.NET paths (e.g. `IdeaProjects` or `repro...java`). */
const CANDIDATE_QUERIES = [".sln", ".slnx", ".csproj", ".fsproj", ".vbproj"];
const CANDIDATE_LIMIT = 10000;

/**
 * Whether the file index holds .NET files. The index's search is fuzzy (`proj`
 * matches `App.csproj`), so the hits are matched by extension exactly. Cheap:
 * index lookups, no tree walk — unlike `dotnetWorkspace`, which reads every
 * directory and evaluates every project with MSBuild.
 */
async function dotnetCandidates(): Promise<string[]> {
  const hits = await Promise.all(CANDIDATE_QUERIES.map((q) => call(commands.findFiles(q, CANDIDATE_LIMIT))));
  return [...new Set(hits.flat().map((hit) => hit.path))].filter(
    (path) => isDotnetSolutionPath(path) || isDotnetProjectPath(path),
  );
}

/** Generated solutions and projects of a Unity project, which the file index may omit as ignored. */
function unityCandidates(project: ProjectInfo | null): string[] {
  const unity = project?.unity;
  if (!project?.root || !unity) return [];
  const base = project.root.endsWith("/") ? project.root : `${project.root}/`;
  return [...unity.solutions, ...unity.projects].map((name) => `${base}${name}`);
}

/**
 * The placeholder root a discovery state (#5635 item 4) rides on: `.NET` in the
 * Solution view, the state as grey detail text — a group node, so nothing
 * context-menu or selection related fires on it.
 */
const stateRoot = (detail: string): ProjectViewRootContribution => ({
  id: "dotnetDiscovery",
  label: ".NET",
  icon: SOLUTION_ICON,
  view: "solution",
  generated: true,
  order: -200,
  detail,
});

/** Rider's count after a solution's or solution folder's name. */
const projectCount = (count: number) => (count === 1 ? tx`1 project` : tx`${count} projects`);

/**
 * The Dependencies node of a project (#7429): its direct packages, project references and framework
 * references, from the one MSBuild evaluation the workspace scan already ran (no process per
 * expansion). Empty groups are left out, and a project with none has no node. Transitive packages
 * are not in a static evaluation; they need a restore's assets file.
 */
export function dependencies(
  project: DotnetProject | undefined,
  nameOf: (path: string) => string,
): ProjectViewRootEntry[] {
  if (!project) return [];
  const rows = (
    items: readonly { id?: string; label: string; detail?: string }[],
    icon: string,
  ): ProjectViewRootEntry[] => items.map((i) => ({ ...i, icon, leaf: true }));
  const groups: ProjectViewRootEntry[] = [
    {
      id: "packages",
      label: tx`Packages`,
      icon: "package",
      children: rows(
        project.packages.map((p) => ({ label: p.id, detail: p.version })),
        "package",
      ),
    },
    {
      id: "projects",
      label: tx`Projects`,
      icon: ICON,
      children: project.references.map((reference) => ({
        id: encodeURIComponent(reference),
        label: nameOf(reference),
        icon: projectIcon(reference),
        leaf: true,
        // As in Rider, opening a reference selects the project it names.
        target: reference,
      })),
    },
    {
      id: "frameworks",
      label: tx`Frameworks`,
      icon: "library",
      children: rows(
        (project.frameworkReferences ?? []).map((f) => ({ label: f })),
        "library",
      ),
    },
    {
      id: "analyzers",
      label: tx`Analyzers`,
      icon: "library",
      children: rows(
        (project.analyzers ?? []).map((analyzer) => ({ id: encodeURIComponent(analyzer), label: basename(analyzer) })),
        "library",
      ),
    },
  ].filter((g) => g.children.length);
  return groups.length
    ? [
        {
          id: "dependencies",
          label: tx`Dependencies`,
          detail: project.frameworks.length > 1 ? (project.evaluatedFramework ?? project.frameworks[0]) : undefined,
          icon: "library",
          children: groups,
          menuItems: [{ kind: "action", action: "dotnet.managePackages", arg: project.path }],
        },
      ]
    : [];
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
/** Names as the project tree orders them: natural and case-insensitive, `App` before `app` on a tie. */
const compareNames = (a: string, b: string) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

/**
 * A solution's children (#7431): its solution folders as nested virtual folder nodes, each with
 * its projects and its solution items (files that open in the editor), then the projects that sit
 * outside every folder. A solution without folders lists its projects flat, as before. Each level
 * is sorted as in Rider's Solution Explorer, not in the solution file's order.
 */
export function solutionChildren(
  solution: DotnetSolution,
  leaf: (path: string) => ProjectViewRootEntry,
): ProjectViewRootEntry[] {
  const folders = solution.folders ?? [];
  const inFolders = new Set(folders.flatMap((f) => f.projects));
  const file = (path: string): ProjectViewRootEntry => ({
    label: basename(path),
    icon: "file",
    path,
    file: true,
  });
  const roots: ProjectViewRootEntry[] = [];
  const foldersByPath = new Map<string, ProjectViewRootEntry[]>();
  /** Per folder: its node and the projects in it and its subfolders, counted after its name as in Rider. */
  const counted = new Map<string, { node: ProjectViewRootEntry; projects: Set<string> }>();
  const pathId = (path: string[]) => path.map(encodeURIComponent).join("/");
  // SLNX can declare "/src/libs/" without a separate element for "/src/".
  for (const folder of folders) {
    let siblings = roots;
    for (const [index, name] of folder.path.entries()) {
      const id = pathId(folder.path.slice(0, index + 1));
      let children = foldersByPath.get(id);
      if (!children) {
        children = [];
        foldersByPath.set(id, children);
        const node: ProjectViewRootEntry = {
          id: `folder:${id}`,
          label: name,
          icon: SOLUTION_FOLDER_ICON,
          children,
          menuItems: solutionFolderItems(solution.path, folder.path.slice(0, index + 1)),
        };
        siblings.push(node);
        counted.set(id, { node, projects: new Set() });
      }
      const { projects } = counted.get(id)!;
      folder.projects.forEach((p) => projects.add(p));
      siblings = children;
    }
  }
  for (const folder of folders) {
    foldersByPath.get(pathId(folder.path))?.push(...folder.projects.map(leaf), ...folder.files.map(file));
  }
  for (const { node, projects } of counted.values()) if (projects.size) node.detail = projectCount(projects.size);
  // Rider's order on each level: solution folders, then projects, then solution items, each by name.
  const folderNodes = new Set([...counted.values()].map(({ node }) => node));
  const rank = (entry: ProjectViewRootEntry) => (folderNodes.has(entry) ? 0 : entry.file ? 2 : 1);
  const sorted = (entries: ProjectViewRootEntry[]) =>
    entries.sort((x, y) => rank(x) - rank(y) || compareNames(x.label, y.label));
  for (const children of foldersByPath.values()) sorted(children);
  return sorted([...roots, ...solution.projects.filter((project) => !inFolders.has(project)).map(leaf)]);
}

/**
 * One group per solution (a leaf per project), standalone projects as roots of
 * their own. With the model still empty, the one placeholder root carries the
 * discovery state (#5635 item 4) as grey detail text — scanning while the
 * shared scan runs, the failure after it failed, so it shows where the
 * discovered solutions will live. Idle and empty means no root at all: no
 * spinner (none exists in `ui/icons`), no empty-state node — the NuGet window
 * stays the explicit empty surface. A failed scan keeps the store's
 * retry-on-next-use behaviour: the next scan (a context action, the NuGet
 * window, a reopened project) replaces the placeholder.
 */
export function treeRoots(
  {
    model: scanned,
    discovered,
    busy,
    error,
  }: {
    model: DotnetWorkspace;
    /** The solutions of a scan still evaluating projects: shown without names from MSBuild or Dependencies. */
    discovered: readonly DotnetSolution[];
    busy: boolean;
    error: string;
  },
  contentRoots: readonly string[],
  candidates: readonly string[],
): ProjectViewRootContribution[] {
  const topLevel = (path: string) => contentRoots.includes(dirname(path));
  const loading = !scanned.projects.length && !scanned.solutions.length;
  if (loading && !(busy && discovered.length)) {
    if (!candidates.some(topLevel)) return [];
    if (busy) return [stateRoot(tx`Scanning…`)];
    if (error) return [stateRoot(tx`Scan failed`)];
    return [];
  }
  const model: DotnetWorkspace = loading ? { projects: [], solutions: [...discovered] } : scanned;
  // One lookup per project: a large solution's Dependencies name every referenced project.
  const projectsByPath = new Map(model.projects.map((p) => [p.path, p]));
  const projectName = (path: string) => projectsByPath.get(path)?.name ?? solutionName(path);
  const projectEntry = (path: string): ProjectViewRootEntry => {
    const project = projectsByPath.get(path);
    // As in Rider: the files MSBuild includes, not the project file or `.idea`; files linked from
    // outside the folder (a shared stylecop.json) among them by name.
    const linked = (project?.linkedItems ?? []).map(({ path: file, link }) => ({
      label: link.slice(link.lastIndexOf("/") + 1),
      icon: fileIconName(basename(file), file),
      path: file,
      file: true,
    }));
    const children = [...dependencies(project, projectName), ...linked];
    return {
      id: projectId(path),
      label: projectName(path),
      icon: projectIcon(path),
      path: dirname(path),
      menuPath: path,
      excludeNames: PROJECT_EXCLUDED_DIRS,
      ...(project?.itemNames && { includeNames: project.itemNames }),
      ...(children.length && { children }),
    };
  };
  const grouped = new Set(model.solutions.flatMap((s) => s.projects));
  const roots: ProjectViewRootContribution[] = [];
  for (const solution of model.solutions) {
    if (!(solution.projects.length || solution.folders?.length)) continue;
    roots.push({
      id: solutionId(solution.path),
      // Rider shows the solution by its name, the project count after it.
      label: solutionName(solution.path),
      detail: projectCount(
        new Set([...solution.projects, ...(solution.folders ?? []).flatMap((f) => f.projects)]).size,
      ),
      icon: SOLUTION_ICON,
      menuPath: solution.path,
      beforeProject: true,
      view: "solution",
      generated: true,
      children: solutionChildren(solution, projectEntry),
    });
  }
  for (const project of model.projects)
    // Outside every solution, a project is a root only at a content root; elsewhere it lives in the file views.
    if (!grouped.has(project.path) && topLevel(project.path))
      roots.push({
        id: projectId(project.path),
        beforeProject: true,
        view: "solution",
        generated: true,
        ...projectEntry(project.path),
      });
  // Discovered solutions nested deeper than a content root have no node: the scan state stays.
  if (loading && !roots.length) return candidates.some(topLevel) ? [stateRoot(tx`Scanning…`)] : [];
  return roots.map((root, i) => ({ ...root, order: -200 + i }));
}

/** The folders the Project view shows as content: a workspace's member projects, else the project root. */
const contentRoots = (project: ProjectInfo | null): string[] =>
  project ? (project.workspace?.projects ?? [project.root]) : [];

/** Keeps the Project view roots in step with the discovered workspace model. */
export function activateTree(): () => void {
  let disposals: (() => void)[] = [];
  let shown = "";
  let candidates: string[] = [];
  let lookup = 0;
  // A partial index can contain nested projects before it contains a top-level solution.
  let retryWhenIndexed = false;
  const clear = () => {
    const prev = disposals;
    disposals = [];
    shown = "";
    candidates = [];
    lookup++;
    retryWhenIndexed = false;
    prev.reverse().forEach((d) => d());
  };
  const sync = () => {
    const roots = treeRoots(useDotnet.getState(), contentRoots(useProject.getState().project), candidates);
    const key = JSON.stringify(roots);
    if (key === shown) return;
    shown = key;
    // The new roots register before the old ones dispose: removing them first
    // would drop the nodes from the tree until the new ones render (and collapse).
    const prev = disposals;
    disposals = roots.map((root) => registerProjectViewRoot(root));
    prev.reverse().forEach((d) => d());
  };
  /**
   * Starts the one shared scan only when the file index shows .NET files — the
   * scan itself stays behind `ensureDotnetModel`, which the NuGet window and
   * the context actions share. Without candidates (and with indexing done) the
   * workspace has no .NET and pays nothing; the model still loads on demand.
   */
  const scanIfDotnet = async () => {
    // Armed first: an index pass that settles while this check runs asks again.
    const current = ++lookup;
    retryWhenIndexed = true;
    try {
      const status = await call(commands.indexStatus());
      const hits = await dotnetCandidates();
      if (current !== lookup) return;
      const project = useProject.getState().project;
      candidates = [...new Set([...hits, ...unityCandidates(project)])];
      sync();
      // Settled before the lookup, so its answer is final. An empty index that isn't indexing
      // belongs to a project that just opened, before its first index pass started.
      if (!status.indexing && status.files > 0) retryWhenIndexed = false;
      if (candidates.length) void ensureDotnetModel();
    } catch {
      // No index to ask yet: the armed retry asks again once it settles.
    }
  };
  const gate = pageGate("project", () => void scanIfDotnet());
  const subscriptions = [
    () => gate.dispose(),
    useDotnet.subscribe(sync),
    useProject.subscribe((s, prev) => {
      if (s.project?.root === prev.project?.root) return;
      // Another project's solutions must not show while this one is scanned.
      clear();
      if (s.project) gate.request();
      else gate.cancel();
    }),
    // An undone edit, or one of another program.
    onIdeEvent("fsChanged", (event) => {
      const changed = new Set([...event.created, ...event.modified]);
      for (const { path } of useDotnet.getState().model.solutions)
        if (changed.has(path)) void rereadSolution(path).catch(() => {});
    }),
    // A fresh open raced the index: candidates may be there once indexing ends.
    onIdeEvent("indexState", (event) => {
      if (event.indexing || !retryWhenIndexed) return;
      retryWhenIndexed = false;
      gate.request();
    }),
  ];
  if (useProject.getState().project) gate.request();
  return () => {
    clear();
    subscriptions.forEach((d) => d());
  };
}
