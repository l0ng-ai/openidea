import { Channel } from "@tauri-apps/api/core";
import { parseArgs, parseWindowsArgs } from "./commandLine";
import { helperRun } from "./helperRun";
import { hostSupports } from "./hostCommands";
import {
  call,
  commands,
  ideEventsReady,
  nextRequestId,
  onIdeEvent,
  type OutputChunk,
  type RunConfig,
  type RunId,
} from "./ipc";
import { dirname, useProject } from "./project";
import { tx } from "./i18n";

export type DotnetRunner = "vstest" | "mtp" | "mtp-legacy";
export interface DotnetProject {
  path: string;
  name: string;
  frameworks: string[];
  evaluatedFramework?: string;
  configurations: string[];
  references: string[];
  /** `OutputType` is an application, which can be an EF Core startup project. */
  executable?: boolean;
  /** `<FrameworkReference Include>` names (Microsoft.AspNetCore.App, …). */
  frameworkReferences?: string[];
  /** Paths of the `Analyzer` items (SDK analyzers; package analyzers appear once restored). */
  analyzers?: string[];
  /** Names in the project folder that hold its file items: item files, and folders with items inside. */
  itemNames?: string[];
  /** File items from outside the project folder, under the name a solution shows them by (`Link`). */
  linkedItems?: Array<{ path: string; link: string }>;
  packages: Array<{ id: string; version: string }>;
  test: boolean;
  runner: DotnetRunner;
  adapter: string;
  trx: boolean;
  platformVersion?: string;
}
/** A solution folder (virtual folder): its path of folder names, its solution items and its projects. */
export interface SolutionFolder {
  path: string[];
  files: string[];
  projects: string[];
}
export interface DotnetSolution {
  path: string;
  projects: string[];
  /** Solution folders, parents before children; absent for a solution without any. */
  folders?: SolutionFolder[];
}
export interface DotnetWorkspace {
  projects: DotnetProject[];
  solutions: DotnetSolution[];
  errors?: string[];
}

export function dotnetLaunchArgs(params: Readonly<Record<string, string>>, windows: boolean): string[] {
  const override = params.programArgs?.trim() ? params.programArgs : undefined;
  const text = override ?? params.profileArgs ?? "";
  return windows ? parseWindowsArgs(text, override !== undefined) : parseArgs(text);
}

export function dotnetConfig(args: string[], cwd: string): RunConfig {
  return {
    id: `dotnet-task:${crypto.randomUUID()}`,
    name: `dotnet ${args[0]}`,
    kind: "shell",
    command: "dotnet",
    args,
    cwd,
    env: { DOTNET_CLI_UI_LANGUAGE: "en" },
    detected: true,
    isTest: false,
    debugAdapter: null,
    emulateTerminal: false,
  };
}

/** How long to wait for the rest of the output after the process has exited. */
const OUTPUT_GRACE_MS = 2000;

/** Uses the same trusted, remote-aware process host and cancellation as the Run window. */
export async function dotnet(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  await ideEventsReady();
  let id: RunId | undefined;
  let output = "";
  let overflow = false;
  const exits = new Map<RunId, number | null>();
  let finish!: (code: number | null) => void;
  const exited = new Promise<number | null>((resolve) => {
    finish = resolve;
  });
  // `runExited` can overtake the output channel; the exit message is the last chunk it delivers.
  let drained!: () => void;
  const delivered = new Promise<void>((resolve) => {
    drained = resolve;
  });
  const off = onIdeEvent("runExited", (event) => {
    if (id === undefined) exits.set(event.run, event.code);
    else if (event.run === id) finish(event.code);
  });
  const stop = () => {
    if (id !== undefined) void call(commands.runStop(id)).catch(() => {});
  };
  const channel = new Channel<OutputChunk>();
  channel.onmessage = (chunk) => {
    if (chunk.kind === "system" && /^\s*Process finished/.test(chunk.text)) drained();
    if (output.length + chunk.text.length > 8_000_000) {
      overflow = true;
      stop();
    } else output += chunk.text;
  };
  signal?.addEventListener("abort", stop);
  try {
    const info = await call(commands.runStart(helperRun(dotnetConfig(args, cwd)), channel, null));
    id = info.id;
    if (signal?.aborted || overflow) stop();
    if (exits.has(id)) finish(exits.get(id)!);
    const code = await exited;
    if (!signal?.aborted && !overflow) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([delivered, new Promise((resolve) => (timer = setTimeout(resolve, OUTPUT_GRACE_MS)))]);
      clearTimeout(timer);
    }
    signal?.throwIfAborted();
    if (overflow) throw new Error(tx(".NET output exceeded the size limit"));
    if (code !== 0) throw new Error(output.trim() || tx`dotnet exited with code ${code}`);
    return output;
  } finally {
    off();
    signal?.removeEventListener("abort", stop);
  }
}

export function jsonOutput<T = Record<string, unknown>>(text: string): T {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return JSON.parse(text.slice(start, end + 1));
}

export function dotnetAbsolutePath(base: string, relative: string): string {
  const path = relative.replace(/\\/g, "/");
  if (/^(?:[A-Za-z]:\/|\/)/.test(path)) return path;
  const parts = base.replace(/\\/g, "/").split("/");
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

/** A project of a .NET language: what MSBuild evaluates for the model, and what runs, tests and restores. */
const LANGUAGE_PROJECT = /\.(?:cs|fs|vb)proj$/i;
/**
 * Any MSBuild project a solution lists: also a JavaScript (`.esproj`), SQL (`.sqlproj`), C++
 * (`.vcxproj`) or Docker Compose (`.dcproj`) project, which the Solution node shows with its files.
 */
const SOLUTION_PROJECT = /\.\w*proj$/i;

export function solutionPaths(text: string, xml: boolean, dir: string): string[] {
  const names = xml
    ? Array.from(new DOMParser().parseFromString(text, "application/xml").getElementsByTagName("Project")).map(
        (p) => p.getAttribute("Path") || "",
      )
    : Array.from(text.matchAll(/^Project\([^\r\n]+?=\s*"[^"]*",\s*"([^"]+)"/gm), (m) => m[1]!);
  return [...new Set(names.filter((p) => SOLUTION_PROJECT.test(p)).map((p) => dotnetAbsolutePath(dir, p)))];
}

/**
 * Whether a solution lists native C++ projects only, as CMake's Visual Studio generator writes. One
 * without projects stays: a new solution is empty until a project is added.
 */
export const isNativeSolution = (projects: readonly string[]) =>
  projects.length > 0 && projects.every((p) => /\.vcx?proj$/i.test(p));

export const SOLUTION_FOLDER_TYPE = "2150E333-8FDC-42A3-9474-1A3956D46DE8";

/**
 * The solution folders of a `.sln` (folder-type projects, their `NestedProjects` parents and
 * `SolutionItems` files) or `.slnx` (`<Folder Name="/a/b/">`), with absolute paths of the files
 * and projects in each.
 */
export function solutionFolders(text: string, xml: boolean, dir: string): SolutionFolder[] {
  const isProject = (p: string) => SOLUTION_PROJECT.test(p);
  if (xml) {
    const out: SolutionFolder[] = [];
    for (const folder of new DOMParser().parseFromString(text, "application/xml").getElementsByTagName("Folder")) {
      const path = (folder.getAttribute("Name") ?? "").split("/").filter(Boolean);
      if (!path.length) continue;
      const own = (tag: string) =>
        Array.from(folder.children)
          .filter((c) => c.tagName === tag)
          .map((c) => c.getAttribute("Path") ?? "")
          .filter(Boolean);
      out.push({
        path,
        files: own("File").map((f) => dotnetAbsolutePath(dir, f)),
        projects: own("Project")
          .filter(isProject)
          .map((p) => dotnetAbsolutePath(dir, p)),
      });
    }
    return out;
  }
  interface Entry {
    type: string;
    name: string;
    path: string;
    items: string[];
  }
  const entries = new Map<string, Entry>();
  const head = /^Project\("\{([^}]+)\}"\)\s*=\s*"([^"]*)",\s*"([^"]*)",\s*"\{([^}]+)\}"/;
  let current: Entry | undefined;
  let items = false;
  const parent = new Map<string, string>();
  let nested = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const m = head.exec(line);
    if (m) {
      current = { type: m[1]!.toUpperCase(), name: m[2]!, path: m[3]!, items: [] };
      entries.set(m[4]!.toUpperCase(), current);
    } else if (line === "EndProject") current = undefined;
    else if (/^ProjectSection\(SolutionItems\)/.test(line)) items = true;
    else if (line === "EndProjectSection") items = false;
    else if (/^GlobalSection\(NestedProjects\)/.test(line)) nested = true;
    else if (line === "EndGlobalSection") nested = false;
    else if (items && current && line.includes("=")) current.items.push(line.split("=")[0]!.trim());
    else if (nested) {
      const n = /^\{([^}]+)\}\s*=\s*\{([^}]+)\}/.exec(line);
      if (n) parent.set(n[1]!.toUpperCase(), n[2]!.toUpperCase());
    }
  }
  const pathOf = (guid: string): string[] | null => {
    const names: string[] = [];
    for (let at: string | undefined = guid, hops = 0; at; at = parent.get(at), hops++) {
      const e = entries.get(at);
      if (!e || e.type !== SOLUTION_FOLDER_TYPE || hops > 64) return null;
      names.unshift(e.name);
    }
    return names;
  };
  const folders = new Map<string, SolutionFolder>();
  for (const [guid, e] of entries) {
    if (e.type !== SOLUTION_FOLDER_TYPE) continue;
    const path = pathOf(guid);
    if (!path) continue;
    const key = JSON.stringify(path);
    const folder = folders.get(key) ?? { path, files: [], projects: [] };
    folder.files.push(...e.items.map((f) => dotnetAbsolutePath(dir, f)));
    folders.set(key, folder);
  }
  for (const [guid, e] of entries) {
    const up = parent.get(guid);
    const path = e.type !== SOLUTION_FOLDER_TYPE && isProject(e.path) && up ? pathOf(up) : null;
    if (path) folders.get(JSON.stringify(path))?.projects.push(dotnetAbsolutePath(dir, e.path));
  }
  return [...folders.values()].sort((a, b) => a.path.length - b.path.length);
}

export const isXmlSolution = (path: string) => /\.slnx$/i.test(path);

export function parseSolution(path: string, text: string): DotnetSolution {
  const xml = isXmlSolution(path);
  const folders = solutionFolders(text, xml, dirname(path));
  return { path, projects: solutionPaths(text, xml, dirname(path)), ...(folders.length && { folders }) };
}

export function globalRunner(text: string): DotnetRunner {
  // Comments first: a trailing comma can have a comment between it and the closing bracket.
  const bare = text.replace(/("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (_, str?: string) => str ?? " ");
  const json = JSON.parse(bare.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, str?: string) => str ?? ""));
  return json.test?.runner === "Microsoft.Testing.Platform" ? "mtp" : "vstest";
}

export async function runnerMode(dir: string): Promise<DotnetRunner> {
  for (let current = dir; current;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- nearest global.json wins; the upward search stops at the first one
      return globalRunner(await call(commands.fsReadText(`${current}/global.json`)));
    } catch {
      /* No global.json at this level. */
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return "vstest";
}

/** The item types a solution shows as a project's files, as Rider and Visual Studio do. */
const FILE_ITEMS = [
  "Compile",
  "Content",
  "None",
  "EmbeddedResource",
  "AdditionalFiles",
  "Page",
  "Resource",
  "ApplicationDefinition",
  "Folder",
];

/** A project's file items: the names in its folder that hold them, and the ones linked from elsewhere. */
export function projectItems(
  project: string,
  items: Record<string, Array<Record<string, string>>>,
): Required<Pick<DotnetProject, "itemNames" | "linkedItems">> {
  const folder = dirname(project);
  const names = new Map<string, string>();
  const linked = new Map<string, { path: string; link: string }>();
  for (const type of FILE_ITEMS)
    for (const item of items[type] ?? []) {
      if (!item.Identity || item.Visible?.toLowerCase() === "false") continue;
      const path = dotnetAbsolutePath(folder, item.Identity).replace(/\/+$/, "");
      const link = item.Link?.replace(/\\/g, "/");
      if (link || !path.startsWith(`${folder}/`)) {
        linked.set(path, { path, link: link || path.slice(path.lastIndexOf("/") + 1) });
        continue;
      }
      const name = path.slice(folder.length + 1).split("/")[0]!;
      if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
  return { itemNames: [...names.values()], linkedItems: [...linked.values()] };
}

/**
 * The first named framework of a `TargetFrameworks` list. The list may start with a separator
 * when it is built by appending (`$(ExtraFrameworks);net8.0` evaluates to `;net8.0`).
 */
const firstFramework = (list?: string) =>
  list
    ?.split(";")
    .map((f) => f.trim())
    .find(Boolean);

export async function evaluateProject(
  path: string,
  configuration = "Debug",
  framework = "",
  signal?: AbortSignal,
): Promise<DotnetProject> {
  const data = jsonOutput<{ Properties: Record<string, string>; Items: Record<string, Array<Record<string, string>>> }>(
    await dotnet(
      [
        "msbuild",
        path,
        "-nologo",
        `-p:Configuration=${configuration}`,
        ...(framework ? [`-p:TargetFramework=${framework}`] : []),
        "-getProperty:MSBuildProjectName,TargetFramework,TargetFrameworks,Configurations,IsTestProject,IsTestingPlatformApplication,TestingPlatformDotnetTestSupport,EnableMSTestRunner,ProjectAssetsFile,OutputType",
        `-getItem:ProjectReference,PackageReference,FrameworkReference,Analyzer,${FILE_ITEMS.join(",")}`,
      ],
      dirname(path),
      signal,
    ),
  );
  const p = data.Properties ?? {};
  const first = firstFramework(p.TargetFrameworks);
  if (!framework && first) return evaluateProject(path, configuration, first, signal);
  const packages = (data.Items?.PackageReference ?? []).map((x) => ({
    id: String(x.Identity),
    version: String(x.Version ?? ""),
  }));
  const mode = await runnerMode(dirname(path));
  const mtp =
    [p.IsTestingPlatformApplication, p.TestingPlatformDotnetTestSupport, p.EnableMSTestRunner].includes("true") ||
    packages.some((x) => /xunit\.v3\.mtp/i.test(x.id));
  let trx = packages.some((x) => /^Microsoft.Testing.Extensions.TrxReport$/i.test(x.id));
  let platformVersion: string | undefined;
  if (p.ProjectAssetsFile) {
    try {
      const assets = JSON.parse(await call(commands.fsReadText(p.ProjectAssetsFile)));
      const libraries = Object.keys(assets.libraries ?? {});
      trx ||= libraries.some((key) => /^Microsoft.Testing.Extensions.TrxReport\//i.test(key));
      platformVersion = libraries.find((key) => /^Microsoft.Testing.Platform\//i.test(key))?.split("/")[1];
    } catch {
      /* Not restored yet. */
    }
  }
  return {
    path,
    name: p.MSBuildProjectName || path.split("/").at(-1) || path,
    evaluatedFramework: p.TargetFramework || framework || undefined,
    frameworks: (p.TargetFrameworks || p.TargetFramework || "").split(";").filter(Boolean),
    configurations: (p.Configurations || "Debug;Release").split(";"),
    executable: /^(?:win)?exe$/i.test(p.OutputType ?? ""),
    references: (data.Items?.ProjectReference ?? []).map((x) => dotnetAbsolutePath(dirname(path), x.Identity!)),
    frameworkReferences: (data.Items?.FrameworkReference ?? []).map((x) => String(x.Identity)),
    analyzers: [...new Set((data.Items?.Analyzer ?? []).map((x) => dotnetAbsolutePath(dirname(path), x.Identity!)))],
    ...projectItems(path, data.Items ?? {}),
    packages,
    test:
      p.IsTestProject === "true" ||
      mtp ||
      (p.IsTestProject !== "false" &&
        packages.some((x) => /^(?:Microsoft.NET.Test.Sdk|MSTest|NUnit|xunit(?:\.v3(?:\.mtp-v[12])?)?)$/i.test(x.id))),
    runner: mode === "mtp" ? mode : mtp ? "mtp-legacy" : "vstest",
    adapter: packages.some((x) => /^xunit/i.test(x.id))
      ? "xunit"
      : packages.some((x) => /^nunit/i.test(x.id))
        ? "nunit"
        : "mstest",
    trx,
    platformVersion,
  };
}

const WORKSPACE_FILE = /\.(?:(?:cs|fs|vb)proj|slnx?)$/i;
const SKIPPED_DIRS = ["bin", "obj", "node_modules", "target", "packages"];

/** The solutions and .NET language projects under `root`, nearest folders first. */
async function projectFiles(root: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  if (hostSupports("fs_find_by_extension")) {
    const request = nextRequestId();
    const cancel = () => void commands.cancelRequest(request).catch(() => {});
    signal?.addEventListener("abort", cancel);
    try {
      const extensions = ["csproj", "fsproj", "vbproj", "sln", "slnx"];
      return await call(commands.fsFindByExtension(root, extensions, SKIPPED_DIRS, request));
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }
  // An earlier version of the server: a request per folder.
  const found: string[] = [];
  const queue = [root];
  while (queue.length) {
    signal?.throwIfAborted();
    // oxlint-disable-next-line no-await-in-loop -- BFS enumeration; cancellation and the growing queue make each read sequential
    for (const entry of await call(commands.fsReadDir(queue.shift()!))) {
      if (entry.kind === "dir") {
        if (!entry.excluded && !entry.name.startsWith(".") && !SKIPPED_DIRS.includes(entry.name))
          queue.push(entry.path);
      } else if (WORKSPACE_FILE.test(entry.name)) found.push(entry.path);
    }
  }
  return found;
}

/** MSBuild evaluations run side by side: one at a time, a solution of 100 projects took half a minute. */
const EVALUATION_CONCURRENCY = 4;

/**
 * The solutions and projects under `root`, each project evaluated with MSBuild. `onSolutions` gets
 * the solutions as soon as their files are read, before any evaluation: their structure (folders,
 * project files) needs none, so the Solution pane can show it while the projects are evaluated.
 */
export async function dotnetWorkspace(
  root: string,
  signal?: AbortSignal,
  onSolutions?: (solutions: DotnetSolution[]) => void,
): Promise<DotnetWorkspace> {
  const paths = new Set<string>();
  const solutions: DotnetSolution[] = [];
  for (const path of await projectFiles(root, signal)) {
    signal?.throwIfAborted();
    if (LANGUAGE_PROJECT.test(path)) {
      paths.add(path);
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- solution projects feed the shared `paths` set in traversal order
    const solution = parseSolution(path, await call(commands.fsReadText(path)));
    const { projects } = solution;
    if (isNativeSolution(projects)) continue;
    solutions.push(solution);
    projects.filter((p) => LANGUAGE_PROJECT.test(p)).forEach((p) => paths.add(p));
  }
  if (solutions.length) onSolutions?.(solutions);
  // Results keep the discovery order of `paths`, which grows with the references found.
  const results = new Map<string, DotnetProject | string>();
  const toEvaluate = [...paths];
  let next = 0;
  // A pool: each finished evaluation may queue references, and frees its slot for them; done when
  // the queue is drained and nothing runs. An abort rejects and starts nothing more.
  await new Promise<void>((resolve, reject) => {
    let running = 0;
    let stopped = false;
    const pump = () => {
      if (stopped) return;
      if (signal?.aborted) {
        stopped = true;
        signal.removeEventListener("abort", pump);
        reject(signal.reason);
        return;
      }
      while (running < EVALUATION_CONCURRENCY && next < toEvaluate.length) {
        const path = toEvaluate[next++]!;
        running++;
        void evaluateProject(path, "Debug", "", signal)
          .then(
            (project) => {
              results.set(path, project);
              for (const reference of project.references)
                if (!paths.has(reference)) {
                  paths.add(reference);
                  toEvaluate.push(reference);
                }
            },
            (e: unknown) => {
              results.set(path, `${path}: ${String(e)}`);
            },
          )
          .finally(() => {
            running--;
            pump();
          });
      }
      if (!running) {
        stopped = true;
        signal?.removeEventListener("abort", pump);
        resolve();
      }
    };
    signal?.addEventListener("abort", pump);
    pump();
  });
  const ordered = [...paths].map((path) => results.get(path)!);
  return {
    projects: ordered.filter((r): r is DotnetProject => typeof r !== "string"),
    solutions,
    errors: ordered.filter((r): r is string => typeof r === "string"),
  };
}

export function dotnetTestArgs(
  project: DotnetProject,
  framework: string,
  extra: string[] = [],
  configuration = "Debug",
): string[] {
  return [
    "test",
    ...(project.runner === "mtp" ? ["--project", project.path] : [project.path]),
    "--configuration",
    configuration,
    ...(framework ? ["--framework", framework] : []),
    ...(project.runner === "mtp-legacy"
      ? [
          "-p:TestingPlatformCaptureOutput=false",
          "-p:TestingPlatformDotnetTestSupport=true",
          ...(extra.length ? ["--"] : []),
        ]
      : []),
    ...extra,
  ];
}

export async function prepareDotnetTest(config: RunConfig): Promise<RunConfig> {
  const root = useProject.getState().project?.root;
  if (!root || !config.params?.project) return config;
  const path = dotnetAbsolutePath(root, config.params.project);
  if (!LANGUAGE_PROJECT.test(path)) {
    const runner = await runnerMode(dirname(path));
    return { ...config, params: { ...config.params, runner } };
  }
  let project = await evaluateProject(path, config.params.configuration, config.params.framework);
  if (project.runner !== "vstest" && !project.platformVersion) {
    await dotnet(["restore", project.path], dirname(project.path));
    project = await evaluateProject(project.path, config.params.configuration, config.params.framework);
  }
  return {
    ...config,
    params: {
      ...config.params,
      ...(config.params.frameworks || !project.frameworks.length ? {} : { frameworks: project.frameworks.join(";") }),
      runner: project.runner,
      adapter: project.adapter,
      trx: String(project.trx),
    },
  };
}
