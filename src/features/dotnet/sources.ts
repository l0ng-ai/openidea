import { create } from "zustand";
import { call, commands, IpcError } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { toBase64 } from "@/platform/base64";
import { dotnet } from "@/platform/dotnet";
import { dirname, useProject } from "@/platform/project";
import { selectedProject, useDotnet } from "./store";

export interface PackageSource {
  name: string;
  url: string;
  enabled: boolean;
}
export interface ConfigFile {
  path: string;
  /** Where the file lives: next to the project, or in the user / machine-wide hierarchy. */
  scope: "workspace" | "user";
  /** False for the `NuGet.Config` offered next to the root when no file exists yet. */
  exists: boolean;
}
interface State {
  sources: PackageSource[];
  configs: ConfigFile[];
  /** The NuGet.Config the next add / enable / disable / remove writes to. */
  target: string;
  targetNames: string[];
  project: string;
  busy: boolean;
  error: string;
}
const initial: State = { sources: [], configs: [], target: "", targetNames: [], project: "", busy: false, error: "" };
export const useSources = create<State>(() => initial);
let controller: AbortController | undefined;
let generation = 0;
export function resetSources() {
  generation++;
  controller?.abort();
  useSources.setState(initial);
}

/** A password or token written into a source URL (`https://user:secret@host`) is never shown. */
export function maskUrl(url: string): string {
  return url.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1***@");
}

/** `dotnet nuget list source --format detailed`: a numbered `name [Enabled|Disabled]` line, then the URL line. */
export function parseSources(text: string): PackageSource[] {
  const result: PackageSource[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const head = /^\s*\d+\.\s+(.+?)\s+\[(Enabled|Disabled)(?:,[^\]]*)?\]\s*$/.exec(lines[i]!);
    if (!head) continue;
    result.push({ name: head[1]!, url: maskUrl((lines[i + 1] ?? "").trim()), enabled: head[2] === "Enabled" });
  }
  return result;
}

/** `dotnet nuget config paths`: one file per line, nearest first. */
export function parseConfigPaths(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(l));
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
function inside(path: string, dir: string): boolean {
  const file = norm(path);
  const root = norm(dir);
  if (/^[a-z]:$|^[a-z]:\/|^\/\//i.test(root)) return file.toLowerCase().startsWith(`${root.toLowerCase()}/`);
  return file.startsWith(`${root}/`);
}

/**
 * The files a source can be written to: those under the workspace root, nearest to the
 * root first, with `<root>/NuGet.Config` offered (and created on first write) when none
 * exists, then the user-wide ones. The default is the first workspace file.
 */
export function configChoices(paths: string[], root: string): ConfigFile[] {
  const workspace = paths.filter((p) => inside(p, root));
  const fallback = `${norm(root)}/NuGet.Config`;
  const files: ConfigFile[] = (workspace.length ? workspace : [fallback]).map((path) => ({
    path,
    scope: "workspace" as const,
    exists: workspace.length > 0,
  }));
  files.sort((a, b) => norm(a.path).length - norm(b.path).length);
  return [
    ...files,
    ...paths.filter((p) => !inside(p, root)).map((path) => ({ path, scope: "user" as const, exists: true })),
  ];
}

export type SourceOperation = "add" | "enable" | "disable" | "remove";
export function sourceArgs(op: SourceOperation, config: string, name: string, url = ""): string[] {
  return op === "add"
    ? ["nuget", "add", "source", url, "--name", name, "--configfile", config]
    : ["nuget", op, "source", name, "--configfile", config];
}

export const EMPTY_CONFIG = toBase64(
  new TextEncoder().encode('<?xml version="1.0" encoding="utf-8"?>\n<configuration>\n</configuration>\n'),
);

async function run(work: (signal: AbortSignal, cwd: string, root: string, project: string) => Promise<Partial<State>>) {
  const project = selectedProject();
  const root = useProject.getState().project?.root;
  if (!project || !root) return;
  controller?.abort();
  const current = ++generation;
  const abort = new AbortController();
  controller = abort;
  const isCurrent = () => selectedProject()?.path === project.path && useProject.getState().project?.root === root;
  const stopIfChanged = () => {
    if (!isCurrent()) abort.abort();
  };
  const stopProject = useProject.subscribe(stopIfChanged);
  const stopSelection = useDotnet.subscribe(stopIfChanged);
  useSources.setState({ busy: true, error: "" });
  try {
    const patch = await work(abort.signal, dirname(project.path), root, project.path);
    if (current === generation && !abort.signal.aborted) useSources.setState(patch);
  } catch (e) {
    if (current === generation && !abort.signal.aborted) useSources.setState({ error: maskUrl(String(e)) });
  } finally {
    stopProject();
    stopSelection();
    if (current === generation) {
      controller = undefined;
      useSources.setState({ busy: false });
    }
  }
}

async function namesInConfig(file: ConfigFile | undefined, cwd: string, signal: AbortSignal): Promise<string[]> {
  if (!file?.exists) return [];
  const list = await dotnet(
    ["nuget", "list", "source", "--format", "detailed", "--configfile", file.path],
    cwd,
    signal,
  );
  return parseSources(list).map((source) => source.name);
}

async function load(
  cwd: string,
  root: string,
  project: string,
  signal: AbortSignal,
  keep: string,
): Promise<Partial<State>> {
  const [list, paths] = await Promise.all([
    dotnet(["nuget", "list", "source", "--format", "detailed"], cwd, signal),
    dotnet(["nuget", "config", "paths"], cwd, signal),
  ]);
  const configs = configChoices(parseConfigPaths(paths), root);
  const target = configs.find((config) => config.path === keep) ?? configs[0];
  return {
    project,
    sources: parseSources(list),
    configs,
    target: target?.path ?? "",
    targetNames: await namesInConfig(target, cwd, signal),
  };
}

export function loadSources() {
  return run((signal, cwd, root, project) => {
    const current = useSources.getState();
    return load(cwd, root, project, signal, current.project === project ? current.target : "");
  });
}

export function selectSourceConfig(path: string) {
  const { configs, project } = useSources.getState();
  const config = configs.find((candidate) => candidate.path === path);
  if (!config || selectedProject()?.path !== project) return;
  useSources.setState({ target: path, targetNames: [] });
  return run(async (signal, cwd) => ({ targetNames: await namesInConfig(config, cwd, signal) }));
}

export function cancelSources() {
  controller?.abort();
}
export function changeSource(op: SourceOperation, name: string, url = "") {
  const { project, target, configs, targetNames } = useSources.getState();
  const config = configs.find((candidate) => candidate.path === target);
  if (!config || !name.trim() || selectedProject()?.path !== project) return;
  const address = url.trim();
  if (op === "add" && maskUrl(address) !== address) {
    useSources.setState({ error: tx("Remove credentials from the package source URL before adding it.") });
    return;
  }
  if (op !== "add" && !targetNames.includes(name)) {
    useSources.setState({ error: tx("Choose the NuGet.Config file that defines this source to change it.") });
    return;
  }
  return run(async (signal, cwd, root, activeProject) => {
    if (op === "add" && !config.exists) {
      // The default template adds <clear />, which hides the inherited sources.
      try {
        await call(commands.fsCreateFileBytes(target, EMPTY_CONFIG));
      } catch (e) {
        if (!(e instanceof IpcError) || e.kind !== "alreadyExists") throw e;
      }
    }
    await dotnet(sourceArgs(op, target, name.trim(), address), cwd, signal);
    return load(cwd, root, activeProject, signal, target);
  });
}
