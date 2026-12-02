import { create } from "zustand";
import { call, commands } from "@/platform/ipc";
import { toBase64 } from "@/platform/base64";
import { dotnet } from "@/platform/dotnet";
import { dirname, useProject } from "@/platform/project";
import { selectedProject } from "./store";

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
  busy: boolean;
  error: string;
}
const initial: State = { sources: [], configs: [], target: "", busy: false, error: "" };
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
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, "$1***@");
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
const inside = (path: string, dir: string) =>
  norm(path)
    .toLowerCase()
    .startsWith(`${norm(dir).toLowerCase()}/`);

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

async function run(work: (signal: AbortSignal, cwd: string, root: string) => Promise<Partial<State>>) {
  const project = selectedProject();
  const root = useProject.getState().project?.root;
  if (!project || !root) return;
  controller?.abort();
  const current = ++generation;
  const abort = new AbortController();
  controller = abort;
  useSources.setState({ busy: true, error: "" });
  try {
    const patch = await work(abort.signal, dirname(project.path), root);
    if (current === generation && !abort.signal.aborted) useSources.setState(patch);
  } catch (e) {
    if (current === generation && !abort.signal.aborted) useSources.setState({ error: String(e) });
  } finally {
    if (current === generation) {
      controller = undefined;
      useSources.setState({ busy: false });
    }
  }
}

async function load(cwd: string, root: string, signal: AbortSignal, keep: string): Promise<Partial<State>> {
  const [list, paths] = await Promise.all([
    dotnet(["nuget", "list", "source", "--format", "detailed"], cwd, signal),
    dotnet(["nuget", "config", "paths"], cwd, signal),
  ]);
  const configs = configChoices(parseConfigPaths(paths), root);
  return {
    sources: parseSources(list),
    configs,
    target: configs.some((c) => c.path === keep) ? keep : (configs[0]?.path ?? ""),
  };
}

export function loadSources() {
  return run((signal, cwd, root) => load(cwd, root, signal, useSources.getState().target));
}
export function cancelSources() {
  controller?.abort();
}
export function changeSource(op: SourceOperation, name: string, url = "") {
  const target = useSources.getState().target;
  if (!target || !name.trim()) return;
  return run(async (signal, cwd, root) => {
    // `dotnet nuget add source` needs the file to exist; create an empty one rather than
    // `dotnet new nugetconfig`, whose `<clear />` would drop the user-wide sources.
    if (op === "add" && !useSources.getState().configs.some((c) => c.path === target && c.exists))
      await call(commands.fsCreateFileBytes(target, EMPTY_CONFIG)).catch(() => {});
    await dotnet(sourceArgs(op, target, name.trim(), url.trim()), cwd, signal);
    return load(cwd, root, signal, target);
  });
}
