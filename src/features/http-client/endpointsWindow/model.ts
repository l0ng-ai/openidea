/** Framework-neutral rows of the Endpoints tool window over the shared endpoint model. */
import type { ProjectInfo } from "@/platform/ipc";
import { projectFolder } from "@/platform/project";
import type { EndpointEntry } from "@/workbench/contributions";

export interface EndpointRow {
  /** Stable within one refresh. */
  id: string;
  entry: EndpointEntry;
  /** `GET`, `POST`, …; `*` means any method. */
  method: string;
  /** `/photos/{id}` as the framework writes it. */
  path: string;
  /** What handles it, short (`PhotosController.show`, `photos#show`). */
  target: string;
  /** The handler's class/framework as the row's right column. */
  targetClass: string;
  /** The file and 0-based line/column of the declaration. */
  file: string;
  line: number;
  col: number;
  /** Module (workspace member) the endpoint belongs to. */
  module: string;
  /** Provider's framework name, shown in the Framework filter. */
  framework: string;
  /** Endpoint type (`HTTP` for the current model), shown in the Type filter. */
  type: string;
}

export function endpointRow(e: EndpointEntry, index: number, project: ProjectInfo | null): EndpointRow {
  const target = e.handler ?? [e.controller, e.methodName].filter(Boolean).join(".");
  const module = projectFolder(project, e.path)?.name ?? project?.name ?? "";
  return {
    id: `${e.path}:${e.line}:${e.col}:${e.method}:${e.url}:${index}`,
    entry: e,
    method: e.method,
    path: e.url,
    target,
    targetClass: e.controller || e.framework || e.pluginId || "",
    file: e.path,
    line: e.line,
    col: e.col,
    module,
    // The built-in provider is Spring's; plugin and dynamic providers name their framework.
    framework: e.framework ?? (e.pluginId ? "Plugin" : "Spring"),
    type: "HTTP",
  };
}

/** Case-insensitive match of every whitespace-separated word of `query` against method, path, target and handler. */
export function filterEndpoints(endpoints: readonly EndpointRow[], query: string): EndpointRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...endpoints];
  return endpoints.filter((e) => {
    const text = `${e.method} ${e.path} ${e.target} ${e.targetClass}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

export interface EndpointGroup<K extends string = string> {
  key: K;
  endpoints: EndpointRow[];
}

/** Endpoints per `key`, in the order the keys are first used. */
export function groupBy<K extends string>(
  endpoints: readonly EndpointRow[],
  key: (e: EndpointRow) => K,
): EndpointGroup<K>[] {
  const groups = new Map<K, EndpointRow[]>();
  for (const e of endpoints) {
    const k = key(e);
    const list = groups.get(k);
    if (list) list.push(e);
    else groups.set(k, [e]);
  }
  return [...groups].map(([k, list]) => ({ key: k, endpoints: list }));
}

/** The module a source belongs to: the folder holding its `src/main/` or generated sources, else its project folder. */
export function moduleDir(path: string, project: ProjectInfo | null): string {
  const norm = path.replaceAll("\\", "/");
  const genAt = norm.search(/\/(?:target\/generated-sources|build\/generated)\//);
  if (genAt >= 0) return norm.slice(0, genAt);
  const at = norm.lastIndexOf("/src/main/");
  return at >= 0 ? norm.slice(0, at) : (projectFolder(project, path)?.root ?? "").replaceAll("\\", "/");
}

/** Where "jump to source" goes: the declaration (already 0-based in the shared model). */
export function navigationTarget(e: EndpointRow): { path: string; line: number; col: number } {
  return { path: e.file, line: Math.max(0, e.line), col: Math.max(0, e.col) };
}

export function relativeTo(root: string, path: string): string {
  const trimmed = root.replace(/[/\\]+$/, "");
  if (!trimmed) return path;
  const normRoot = trimmed.replaceAll("\\", "/");
  const normPath = path.replaceAll("\\", "/");
  return normPath.startsWith(`${normRoot}/`) ? path.slice(trimmed.length + 1) : path;
}

/** Distinct values in first-use order. */
export function distinct(values: readonly string[]): string[] {
  return [...new Set(values)];
}
