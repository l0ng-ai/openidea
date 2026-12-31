/** Pure helpers of the deployment feature: target paths, sync defaults, reports, remote paths. */
import { tx } from "@/platform/i18n";
import type { RevisionFile } from "@/workbench/contributions";
import type {
  FsConnection,
  IrohHostInfo,
  ResolvedMapping,
  SyncAction,
  SyncEntry,
  SyncStatus,
  TransferReport,
} from "@/platform/ipc";
import {
  deploymentConnection,
  deploymentSecretKey,
  sshLabel,
  type DeploymentServerValid,
  type DeploymentSettingsValid,
  type SshAuthValid,
  type SshConfigValid,
} from "@/platform/remoteSettings";

/** Which part had focus last: the project view's selection or the editor's file is the target. */
export type FocusedPart = "project" | "editor" | null;

/** Paths passed to an action: a path, a list of paths or `{ paths }`; null when none were passed. */
export function pathsFromArg(arg: unknown): string[] | null {
  if (typeof arg === "string") return arg ? [arg] : null;
  const list = Array.isArray(arg) ? arg : (arg as { paths?: unknown } | null | undefined)?.paths;
  if (!Array.isArray(list)) return null;
  const paths = list.filter((p): p is string => typeof p === "string" && !!p);
  return paths.length ? paths : null;
}

/**
 * Files an action works on: the paths passed by a menu, else the Commit / Local
 * Changes selection while that window is focused, else the project view
 * selection when it had focus last, else the active editor's file. Paths
 * outside the project are dropped.
 */
export function targetPaths(
  arg: unknown,
  ctx: {
    part: FocusedPart;
    selection: readonly string[];
    /** Absolute paths from the Commit/Local Changes tree while it has focus. */
    changesSelection?: readonly string[];
    editorPath: string | null;
    projectRoot: string | null;
  },
): string[] {
  const passed = pathsFromArg(arg);
  const changes = ctx.changesSelection?.length ? [...ctx.changesSelection] : null;
  const picked = passed
    ? passed
    : changes
      ? changes
      : ctx.part === "project" && ctx.selection.length
        ? [...ctx.selection]
        : ctx.editorPath
          ? [ctx.editorPath]
          : ctx.selection.length && ctx.part !== "editor"
            ? [...ctx.selection]
            : [];
  const root = ctx.projectRoot;
  if (!root) return [];
  const inside = picked.filter((p) => p === root || p.startsWith(`${root}/`));
  // A folder and something inside it: the folder covers both.
  return inside.filter((p) => !inside.some((q) => q !== p && p.startsWith(`${q}/`)));
}

export type SyncChoice = SyncAction | "skip";

/** The Sync dialog's preselected action for a row. */
export function defaultSyncAction(status: SyncStatus): SyncChoice {
  switch (status) {
    case "localOnly":
    case "localNewer":
    case "different":
      return "upload";
    case "remoteOnly":
    case "remoteNewer":
      return "download";
    case "same":
      return "skip";
  }
}

/** Actions that make sense for a row (deleting needs the file on that side). */
export function syncChoices(entry: Pick<SyncEntry, "local" | "remote">): SyncChoice[] {
  const out: SyncChoice[] = ["skip"];
  if (entry.local) out.push("upload");
  if (entry.remote) out.push("download");
  if (entry.remote) out.push("deleteRemote");
  if (entry.local) out.push("deleteLocal");
  return out;
}

export function initialSyncChoices(entries: readonly SyncEntry[]): Record<string, SyncChoice> {
  return Object.fromEntries(entries.map((e) => [e.path, defaultSyncAction(e.status)]));
}

/** Steps to send to `deploySync` (skipped rows left out). */
export function syncSteps(choices: Record<string, SyncChoice>): { path: string; action: SyncAction }[] {
  return Object.entries(choices)
    .filter((e): e is [string, SyncAction] => e[1] !== "skip")
    .map(([path, action]) => ({ path, action }));
}

/** The server an action uses: `id`, else the default server; null when there is no default. */
export function resolveServer(settings: DeploymentSettingsValid, id: string | null): DeploymentServerValid | null {
  return settings.servers.find((s) => s.id === (id || settings.defaultServer)) ?? null;
}

export const serverLabel = (s: Pick<DeploymentServerValid, "id" | "name">) => s.name.trim() || s.id;

/** Prefix separating direct SSH configurations from deployment server ids in Remote Host state. */
export const SSH_TARGET_PREFIX = "ssh:";

/** Prefix separating paired P2P (iroh) hosts from deployment server ids in Remote Host state. */
export const P2P_TARGET_PREFIX = "p2p:";

export const sshTargetId = (sshId: string) => `${SSH_TARGET_PREFIX}${sshId}`;

export const p2pTargetId = (hostId: string) => `${P2P_TARGET_PREFIX}${hostId}`;

/** One browsable target in the Remote Host tool window: a Deployment server, SSH Configuration, or paired P2P host. */
export type RemoteHostTarget =
  | { kind: "deployment"; id: string; label: string; server: DeploymentServerValid }
  | { kind: "ssh"; id: string; label: string; config: SshConfigValid }
  | { kind: "p2p"; id: string; label: string; host: IrohHostInfo };

export type RemoteHostLike = RemoteHostTarget | DeploymentServerValid;

export function toRemoteHostTarget(target: RemoteHostLike): RemoteHostTarget {
  if ("server" in target || "config" in target || "host" in target) return target;
  return { kind: "deployment", id: target.id, label: serverLabel(target), server: target };
}

export function targetConnection(target: RemoteHostLike): FsConnection {
  const t = toRemoteHostTarget(target);
  if (t.kind === "deployment") return deploymentConnection(t.server);
  if (t.kind === "p2p") return { kind: "iroh", host: t.host.id };
  return { kind: "sftp", ssh: t.config.id };
}

export function targetSecretKey(target: RemoteHostLike): string {
  const t = toRemoteHostTarget(target);
  if (t.kind === "deployment") return deploymentSecretKey(t.server);
  if (t.kind === "p2p") return "";
  return t.config.id;
}

export function targetSshConfig(target: RemoteHostLike, sshConfigs?: readonly SshConfigValid[]): string | null {
  const t = toRemoteHostTarget(target);
  if (t.kind === "ssh") return t.config.id;
  if (t.kind === "p2p") {
    const linked = t.host.sshConfig ?? null;
    if (!linked) return null;
    return sshConfigs ? (sshConfigs.some((c) => c.id === linked && c.host.trim().length > 0) ? linked : null) : linked;
  }
  return t.server.kind === "sftp" && t.server.sshConfig ? t.server.sshConfig : null;
}

export function targetLabel(target: RemoteHostLike): string {
  return toRemoteHostTarget(target).label;
}

const sshTargetLabel = (config: SshConfigValid) => `SSH: ${config.name.trim() || sshLabel(config) || config.id}`;

const p2pTargetLabel = (host: IrohHostInfo) => `P2P: ${host.name.trim() || host.id.slice(0, 12)}`;

/** Browsable Remote Host targets: Deployment servers, SSH Configurations with a host, and paired P2P hosts. */
export function remoteHostTargets(
  deployment: DeploymentSettingsValid,
  sshConfigs: readonly SshConfigValid[],
  p2pHosts: readonly IrohHostInfo[] = [],
): RemoteHostTarget[] {
  const deployments: RemoteHostTarget[] = deployment.servers.map((server) => ({
    kind: "deployment",
    id: server.id,
    label: serverLabel(server),
    server,
  }));
  const sshTargets: RemoteHostTarget[] = sshConfigs
    .filter((config) => config.host.trim().length > 0)
    .map((config) => ({
      kind: "ssh",
      id: sshTargetId(config.id),
      label: sshTargetLabel(config),
      config,
    }));
  const p2pTargets: RemoteHostTarget[] = p2pHosts
    .filter((host) => host.id.trim().length > 0)
    .map((host) => ({
      kind: "p2p",
      id: p2pTargetId(host.id),
      label: p2pTargetLabel(host),
      host,
    }));
  return [...deployments, ...sshTargets, ...p2pTargets];
}

/** A row of the Remote Host server selector; `targetId` is the target a picked row opens (none for headings). */
export interface RemoteHostOption {
  value: string;
  label: string;
  targetId?: string;
  section?: boolean;
  /** The label is user text, shown as written. */
  verbatim?: boolean;
  tree?: { depth: number };
  detail?: string;
}

/**
 * Selector rows: server groups as headings with their servers under them (a server in two groups
 * appears under both, with a row value per group), then ungrouped servers, then SSH and P2P targets.
 * Without a non-empty group the rows are the targets, flat.
 */
export function remoteHostOptions(
  deployment: DeploymentSettingsValid,
  targets: readonly RemoteHostTarget[],
): RemoteHostOption[] {
  const flat = (t: RemoteHostTarget): RemoteHostOption => ({ value: t.id, label: t.label, targetId: t.id });
  const servers = new Map(targets.flatMap((t) => (t.kind === "deployment" ? [[t.id, t] as const] : [])));
  const groups = deployment.groups
    .map((g) => ({ g, members: [...new Set(g.servers)].flatMap((id) => servers.get(id) ?? []) }))
    .filter(({ members }) => members.length > 0);
  if (!groups.length) return targets.map(flat);
  const grouped = new Set(groups.flatMap(({ members }) => members.map((t) => t.id)));
  const rows: RemoteHostOption[] = [];
  for (const { g, members } of groups) {
    rows.push({ value: `group:${g.id}`, label: g.name.trim() || g.id, section: true, verbatim: true });
    for (const t of members)
      rows.push({ value: `group:${g.id}:${t.id}`, label: t.label, targetId: t.id, tree: { depth: 1 } });
  }
  const ungrouped = targets.filter((t) => t.kind === "deployment" && !grouped.has(t.id));
  if (ungrouped.length) rows.push({ value: "ungrouped", label: tx`Other servers`, section: true });
  rows.push(...ungrouped.map(flat));
  const connections = targets.filter((t) => t.kind !== "deployment");
  if (connections.length) rows.push({ value: "connections", label: tx`SSH and P2P`, section: true });
  rows.push(...connections.map(flat));
  return rows;
}

/** The target `id`, else the default server or the default group's first server; null when there is no default. */
export function resolveRemoteHostTarget(
  deployment: DeploymentSettingsValid,
  sshConfigs: readonly SshConfigValid[],
  id: string | null | undefined,
  p2pHosts: readonly IrohHostInfo[] = [],
): RemoteHostTarget | null {
  const all = remoteHostTargets(deployment, sshConfigs, p2pHosts);
  if (id) return all.find((t) => t.id === id) ?? null;
  const def = resolveServer(deployment, null) ?? defaultGroup(deployment)?.servers[0];
  return all.find((t) => t.kind === "deployment" && t.id === def?.id) ?? null;
}

/** The default target when it is a server group with servers: its name and servers, in upload order. */
export function defaultGroup(
  settings: DeploymentSettingsValid,
): { name: string; servers: DeploymentServerValid[] } | null {
  const group = settings.groups.find((g) => g.id === settings.defaultServer);
  if (!group) return null;
  const servers = group.servers.flatMap((id) => settings.servers.find((s) => s.id === id) ?? []);
  return servers.length ? { name: group.name.trim() || group.id, servers } : null;
}

/** Transfer entries of the Deployment menu: named after the default server, choosers when there are several. */
export function transferMenuEntries(
  settings: DeploymentSettingsValid,
  singleFile = false,
): { action: string; label?: string }[] {
  const compare = singleFile ? [{ action: "deployment.compareWith" }] : [];
  // A default group uploads to each of its servers; downloads and syncs pick one server.
  const group = defaultGroup(settings);
  if (group)
    return [
      { action: "deployment.uploadToDefault", label: tx`Upload to ${group.name}` },
      { action: "deployment.uploadTo" },
      { action: "deployment.downloadFrom" },
      { action: "deployment.syncWith" },
      ...compare,
    ];
  const target = resolveServer(settings, null);
  const name = target && serverLabel(target);
  const named = target
    ? [
        { action: "deployment.uploadToDefault", label: tx`Upload to ${name}` },
        { action: "deployment.downloadFromDefault", label: tx`Download from ${name}` },
        { action: "deployment.syncWithDefault", label: tx`Sync with Deployed to ${name}…` },
      ]
    : [];
  const choosers =
    settings.servers.length > 1 || !target
      ? [{ action: "deployment.uploadTo" }, { action: "deployment.downloadFrom" }, { action: "deployment.syncWith" }]
      : [];
  const compareDefault = singleFile && target ? [{ action: "deployment.compareWithDefault" }] : [];
  return [...named, ...choosers, ...compareDefault, ...compare];
}

export interface ReportSummary {
  level: "info" | "warning" | "error";
  /** English source text with `{n}` / `{server}` placeholders (translated by the caller). */
  title: string;
  params: { n: number; server: string; skipped: number };
}

/** Notification for a finished transfer. */
export function summarizeReport(
  report: TransferReport,
  verb: "upload" | "download" | "delete" | "sync",
  server: string,
): ReportSummary {
  const params = { n: report.files, server, skipped: report.skipped };
  const failed = report.errors.length > 0;
  const titles = {
    upload: failed ? "Upload to {server} finished with errors" : "Uploaded {n} files to {server}",
    download: failed ? "Download from {server} finished with errors" : "Downloaded {n} files from {server}",
    delete: failed ? "Delete from {server} finished with errors" : "Deleted {n} files from {server}",
    sync: failed ? "Sync with {server} finished with errors" : "Synchronized {n} files with {server}",
  };
  return { level: failed ? (report.files ? "warning" : "error") : "info", title: titles[verb], params };
}

/** Joins an absolute remote folder and a name / relative path. */
export function joinRemote(dir: string, rel: string): string {
  const r = rel.replace(/^\/+|\/+$/g, "");
  if (!r) return dir;
  return dir.endsWith("/") ? `${dir}${r}` : `${dir}/${r}`;
}

export function remoteParent(path: string): string {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const i = trimmed.lastIndexOf("/");
  if (/^[a-z]:$/i.test(trimmed)) return `${trimmed}/`;
  if (i === 2 && trimmed[1] === ":") return trimmed.slice(0, 3);
  return i <= 0 ? "/" : trimmed.slice(0, i);
}

export function remoteName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || "/";
}

/** The most specific backend-resolved mapping of a remote path; null when unmapped. */
export function localPathForRemote(remotePath: string, mappings: readonly ResolvedMapping[]): string | null {
  let best: { len: number; local: string } | null = null;
  for (const m of mappings) {
    const deployed = m.deployment;
    const within =
      remotePath === deployed || remotePath.startsWith(deployed === "/" ? "/" : `${deployed}/`) ? deployed : null;
    if (within === null || (best && best.len >= deployed.length)) continue;
    const rest = remotePath.slice(deployed.length).replace(/^\/+/, "");
    if (rest.split("/").some((part) => part === "." || part === "..")) return null;
    best = { len: deployed.length, local: joinRemote(m.local, rest) };
  }
  return best?.local ?? null;
}

export type SshRemedy = "trustHostKey" | "secret" | null;

/**
 * What the user can do about a failed SSH connection (`ide-ssh` errors): trust
 * an unknown host key (never a changed one) or type a missing / rejected secret.
 */
export function sshRemedy(kind: string | undefined, message: string, auth: SshAuthValid): SshRemedy {
  if (/^Unknown SSH host key/.test(message)) return "trustHostKey";
  if (kind !== "permissionDenied") return null;
  if (/^SSH host key .* has changed/.test(message)) return null;
  if (/^SSH (password|key passphrase) required|^cannot decrypt SSH key/.test(message)) return "secret";
  if (/^FTP (password required|authentication failed)/.test(message)) return "secret";
  // With OpenSSH config + agent there is nothing to type unless a key is encrypted.
  if (/^SSH authentication failed/.test(message)) return auth === "openSsh" ? null : "secret";
  return null;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** `2026-10-27 14:03` from seconds since the epoch (local time). */
export function formatTime(seconds: number | null | undefined): string {
  if (seconds == null) return "";
  const d = new Date(seconds * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The upload entries of {@link transferMenuEntries}. */
export function uploadMenuEntries(settings: DeploymentSettingsValid) {
  return transferMenuEntries(settings).filter(
    ({ action }) => action === "deployment.uploadToDefault" || action === "deployment.uploadTo",
  );
}

/** The commit revisions a Git Log menu passes with its paths; `undefined`: the files on disk. */
export function revisionsFromArg(arg: unknown): readonly RevisionFile[] | undefined {
  const list = (arg as { revisions?: unknown } | null | undefined)?.revisions;
  return Array.isArray(list) ? (list as RevisionFile[]) : undefined;
}
