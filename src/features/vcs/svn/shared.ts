/** Shared Subversion UI constants, branch-layout persistence, URL helpers, and console logging. */
import { Channel } from "@tauri-apps/api/core";
import type { SvnBranchEntry, SvnBranchLayout, SvnDepth } from "@/bindings";
import { activeEditor } from "@/editor/api";
import { getContext } from "@/platform/context";
import { workflowSettings, type SvnBranchConfigValid } from "@/platform/workflowSettings";
import { projectViewContextLead } from "@/workbench/contributions";
import { logConsole } from "../ops";
import { saveVcsSetting } from "../settingsUi";
import { currentRepoRoot, repoKind, repoOf, svnRoots, useVcs } from "../store";

export const DEPTH_OPTIONS: { value: SvnDepth | ""; label: string }[] = [
  { value: "", label: "Working copy" },
  { value: "infinity", label: "Fully recursive (infinity)" },
  { value: "immediates", label: "Immediate children (immediates)" },
  { value: "files", label: "File children only (files)" },
  { value: "empty", label: "Only this item (empty)" },
];

export const EXPLICIT_DEPTH_OPTIONS: { value: SvnDepth; label: string }[] = [
  { value: "infinity", label: "Fully recursive (infinity)" },
  { value: "immediates", label: "Immediate children (immediates)" },
  { value: "files", label: "File children only (files)" },
  { value: "empty", label: "Only this item (empty)" },
];

export const PROPERTY_PRESETS = [
  "svn:ignore",
  "svn:eol-style",
  "svn:executable",
  "svn:externals",
  "svn:mime-type",
  "svn:keywords",
  "svn:needs-lock",
  "svn:global-ignores",
  "svn:auto-props",
];

export const SVN_EOL_VALUES = ["native", "LF", "CRLF", "CR"];

const SAVED_REPO_URLS_KEY = "openidea.vcs.svn.repoUrls";

export function activeSvnRepo(explicit?: string | null): string | null {
  if (explicit) {
    if (repoKind(explicit) === "svn") return explicit;
    const owner = repoOf(explicit);
    if (owner && repoKind(owner) === "svn") return owner;
  }
  const cur = currentRepoRoot();
  if (cur && repoKind(cur) === "svn") return cur;
  return svnRoots()[0] ?? null;
}

export function activeTargetPath(arg?: unknown): string | null {
  if (typeof arg === "string" && arg) return arg;
  const ctxEditor = getContext().editorPath;
  return (
    projectViewContextLead()?.path ??
    activeEditor()?.ctx.path ??
    (typeof ctxEditor === "string" && ctxEditor ? ctxEditor : null) ??
    activeSvnRepo()
  );
}

export function urlName(entry: SvnBranchEntry, prefix: string): string {
  return entry.name || entry.url.split("/").filter(Boolean).pop() || prefix;
}

export function branchChoiceOptions(layout: SvnBranchLayout | null): { value: string; label: string }[] {
  if (!layout) return [];
  const items: { value: string; label: string }[] = [];
  if (layout.trunkUrl) items.push({ value: layout.trunkUrl, label: "trunk" });
  for (const b of layout.branches) {
    items.push({ value: b.url, label: ["branches", urlName(b, "branch")].join("/") });
  }
  for (const t of layout.tags) {
    items.push({ value: t.url, label: ["tags", urlName(t, "tag")].join("/") });
  }
  return items;
}

export function normalizeSvnUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function joinSvnUrl(base: string, segment: string): string {
  const b = normalizeSvnUrl(base);
  const s = segment.trim().replace(/^\/+/, "");
  return s ? `${b}/${s}` : b;
}

/**
 * Computes the equivalent URL in `targetBranchUrl` for a working copy item whose WC URL is
 * `wcItemUrl`, given the repository's branch layout (or falling back to `targetBranchUrl` for roots).
 */
export function resolveUrlInBranch(
  wcItemUrl: string,
  wcRootUrl: string,
  targetBranchUrl: string,
  layout: SvnBranchLayout | null,
): string {
  const cleanItem = normalizeSvnUrl(wcItemUrl);
  const cleanRoot = normalizeSvnUrl(wcRootUrl);
  const cleanTarget = normalizeSvnUrl(targetBranchUrl);
  const branchBases = [
    layout?.trunkUrl ? normalizeSvnUrl(layout.trunkUrl) : "",
    ...(layout?.branches.map((b) => normalizeSvnUrl(b.url)) ?? []),
    ...(layout?.tags.map((t) => normalizeSvnUrl(t.url)) ?? []),
    cleanRoot,
  ].filter(Boolean);
  // Longest matching branch base wins so nested branch paths stay accurate.
  branchBases.sort((a, b) => b.length - a.length);
  for (const base of branchBases) {
    if (cleanItem === base) return cleanTarget;
    if (cleanItem.startsWith(`${base}/`)) {
      return `${cleanTarget}${cleanItem.slice(base.length)}`;
    }
  }
  if (cleanItem.startsWith(`${cleanRoot}/`)) {
    return `${cleanTarget}${cleanItem.slice(cleanRoot.length)}`;
  }
  return cleanTarget;
}

export function savedRepoUrls(): string[] {
  const out = new Set<string>();
  try {
    const raw = JSON.parse(localStorage.getItem(SAVED_REPO_URLS_KEY) ?? "[]") as unknown;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" && item.trim()) out.add(normalizeSvnUrl(item));
      }
    }
  } catch {
    // Ignore malformed localStorage entries.
  }
  const infos = useVcs.getState().svnInfos;
  for (const info of Object.values(infos)) {
    if (info?.url) out.add(normalizeSvnUrl(info.url));
  }
  return [...out];
}

function writeSavedRepoUrls(urls: readonly string[]) {
  try {
    localStorage.setItem(SAVED_REPO_URLS_KEY, JSON.stringify([...new Set(urls.map(normalizeSvnUrl).filter(Boolean))]));
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
}

export function addSavedRepoUrl(url: string): string[] {
  const clean = normalizeSvnUrl(url);
  if (!clean) return savedRepoUrls();
  const next = [...new Set([clean, ...savedRepoUrls()])];
  writeSavedRepoUrls(next);
  return next;
}

export function removeSavedRepoUrl(url: string): string[] {
  const clean = normalizeSvnUrl(url);
  const next = savedRepoUrls().filter((u) => u !== clean);
  writeSavedRepoUrls(next);
  return next;
}

export function normalizeSvnConfigKey(urlOrRoot: string): string {
  return normalizeSvnUrl(urlOrRoot);
}

export function svnConfigKeyForRepo(repo: string, repoRootUrl?: string | null): string {
  const info = useVcs.getState().svnInfos[repo];
  const candidate = repoRootUrl ?? info?.url ?? repo;
  return normalizeSvnConfigKey(candidate);
}

export function getSvnBranchConfig(repo: string, repoRootUrl?: string | null): SvnBranchConfigValid | null {
  const cfgs = workflowSettings().vcs.svn.branchConfigurations;
  const keys = [
    svnConfigKeyForRepo(repo, repoRootUrl),
    normalizeSvnConfigKey(useVcs.getState().svnInfos[repo]?.url ?? ""),
    normalizeSvnConfigKey(repo),
  ].filter(Boolean);
  for (const k of keys) {
    if (cfgs[k]) return cfgs[k]!;
  }
  return null;
}

export async function saveSvnBranchConfig(key: string, config: SvnBranchConfigValid | null): Promise<void> {
  const norm = normalizeSvnConfigKey(key);
  if (!norm) return;
  const current = { ...workflowSettings().vcs.svn.branchConfigurations };
  if (config) {
    current[norm] = {
      trunkUrl: normalizeSvnUrl(config.trunkUrl),
      branchLocations: [...new Set(config.branchLocations.map(normalizeSvnUrl).filter(Boolean))],
    };
  } else {
    delete current[norm];
  }
  await saveVcsSetting("vcs.svn.branchConfigurations", current);
}

export function logSvnCommand(cmd: string) {
  logConsole("cmd", `svn ${cmd}`);
}

export function svnChannel(onLine?: (line: string) => void): Channel<string> {
  const handle = (line: string) => {
    const trimmed = line.trimEnd();
    if (trimmed) logConsole("out", trimmed);
    onLine?.(line);
  };
  try {
    return new Channel<string>(handle);
  } catch {
    return { id: 0, onmessage: handle, toJSON: () => "__CHANNEL__:0" } as unknown as Channel<string>;
  }
}

export function formatSvnSize(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
