import { tx } from "@/platform/i18n";
import { basename } from "@/platform/project";
import { groupProjects } from "@/platform/projectList";
import { parseRemoteLocation, targetName } from "@/platform/remote";
import type { OpenProject, ProjectInfo, RecentProject } from "@/platform/ipc";
import type { MobilePage } from "@/workbench/mobile/store";
import { invokeOn, type PhoneSession, type PhoneStatus } from "./route";
import { isPairedDesktop, type PhoneHost, type Workspace } from "@/platform/phoneWorkspace";

const storageKey = "openidea.phone.workspaces.v1";

interface Saved extends Workspace {
  /** Only a live backend can establish that two different routes reach the same checkout. */
  identity?: string;
  used?: number;
  page?: MobilePage;
  hidden?: boolean;
}

interface HostNames {
  ssh: Record<string, string>;
  iroh: Record<string, string>;
}

export interface Catalog {
  hosts: PhoneHost[];
  entries: Saved[];
  names: Record<string, string>;
}

export const emptyCatalog = (): Catalog => ({ hosts: [], entries: [], names: {} });

/** Older desktops sent the endpoint key or newRemoteId("ssh") in place of a display name. */
function displayName(value: string, path?: string) {
  const name = value.trim();
  if (!name) return tx("Remote Server");
  if (!/^(?:[a-f0-9]{64}|ssh-[a-z0-9]{8,}-\d+)$/i.test(name)) return name;
  const remote = path && parseRemoteLocation(path);
  return remote && targetName(remote.target) !== name ? name : tx("Remote Server");
}

function validEntry(value: unknown): value is Saved {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<Saved>;
  return (
    typeof v.key === "string" &&
    typeof v.path === "string" &&
    typeof v.displayPath === "string" &&
    typeof v.name === "string" &&
    typeof v.hostId === "string" &&
    typeof v.hostName === "string" &&
    (v.via == null || typeof v.via === "string") &&
    (v.branch == null || typeof v.branch === "string") &&
    (v.transport === "iroh" || v.transport === "ssh") &&
    typeof v.synced === "number"
  );
}

/** An entry or name this build cannot read is dropped on its own; the rest of the history is kept. */
export function loadCatalog(): Catalog {
  const raw = localStorage.getItem(storageKey);
  if (!raw) return emptyCatalog();
  const saved = JSON.parse(raw) as Partial<Catalog> | null;
  const entries: unknown[] = Array.isArray(saved?.entries) ? saved.entries : [];
  const names = saved?.names && typeof saved.names === "object" ? saved.names : {};
  return {
    entries: entries.filter(validEntry).map((entry) => ({
      ...entry,
      hostName: displayName(entry.hostName, entry.path),
      open: false,
    })),
    names: Object.fromEntries(Object.entries(names).filter(([, v]) => typeof v === "string")),
    hosts: [],
  };
}

export function saveCatalog({ entries, names }: Catalog) {
  // Never persist a session, credentials, a project settings object or a conversation.
  localStorage.setItem(storageKey, JSON.stringify({ entries, names }));
}

export function withHosts(catalog: Catalog, status: PhoneStatus): Catalog {
  const desktops = status.desktops.filter((entry) => entry.transport === "iroh");
  const hosts = [desktops, status.hosts].flatMap((list, index) =>
    list.map((entry) => {
      const known = catalog.hosts.find((h) => h.id === entry.id);
      const synced = known?.synced ?? catalog.entries.find((e) => e.hostId === entry.id)?.synced;
      return {
        id: entry.id,
        name: catalog.names[entry.id] || displayName(entry.name),
        host: index === 1,
        transport: entry.transport,
        home: known?.home,
        synced,
        connected: entry.connection !== null,
        relayed: entry.link?.relayed,
        rttMs: entry.link?.rttMs,
      };
    }),
  );
  const entries = catalog.entries.flatMap((entry) => {
    const host = hosts.find((h) => h.id === entry.hostId);
    if (!host || (!isPairedDesktop(host) && (entry.via || parseRemoteLocation(entry.path)))) return [];
    return [
      {
        ...entry,
        ...(entry.via ? { via: host.name } : { hostName: host.name }),
        open: !!host.connected && entry.open,
      },
    ];
  });
  return { ...catalog, hosts, entries };
}

export function renameHost(catalog: Catalog, host: PhoneHost, name: string): Catalog {
  return {
    names: { ...catalog.names, [host.id]: name },
    hosts: catalog.hosts.map((h) => (h.id === host.id ? { ...h, name } : h)),
    entries: catalog.entries.map((e) =>
      e.hostId !== host.id ? e : e.via ? { ...e, via: name } : { ...e, hostName: name },
    ),
  };
}

export function forgetHost(catalog: Catalog, id: string): Catalog {
  const names = { ...catalog.names };
  delete names[id];
  return {
    names,
    hosts: catalog.hosts.filter((h) => h.id !== id),
    entries: catalog.entries.filter((e) => e.hostId !== id),
  };
}

export function projectAt(host: PhoneHost, path: string, project?: RecentProject, names?: HostNames): Workspace {
  const remote = parseRemoteLocation(path);
  const target = remote?.target;
  const id = target && targetName(target);
  const named = target?.kind === "sshDevContainer" ? "ssh" : target?.kind;
  const label = id && (named === "ssh" || named === "iroh") ? names?.[named]?.[id] : undefined;
  const displayPath = remote
    ? remote.path
    : host.home &&
        host.home !== "/" &&
        (path === host.home || path.startsWith(host.home + "/") || path.startsWith(host.home + "\\"))
      ? "~" + path.slice(host.home.length)
      : path;
  return {
    key: JSON.stringify([host.id, path]),
    hostId: host.id,
    path,
    displayPath,
    name: project?.name || basename(path) || path,
    hostName:
      target?.kind === "devContainer"
        ? basename(target.folder)
        : remote
          ? displayName(label?.trim() || id || "", path)
          : host.name,
    via: remote ? host.name : undefined,
    transport: target?.kind === "ssh" || target?.kind === "iroh" ? target.kind : host.transport,
    pinned: false,
    open: false,
    branch: project?.branch ?? null,
    openedAtMs: project?.openedAtMs ?? null,
    missing: project?.missing,
    synced: Date.now(),
  };
}

export async function listProjects(host: PhoneHost, session: PhoneSession) {
  const desktop = isPairedDesktop(session);
  const [recent, windows, names] = await Promise.all([
    invokeOn<RecentProject[]>(session, "recent_projects"),
    desktop && session.commands.includes("window_open_projects")
      ? invokeOn<OpenProject[]>(session, "window_open_projects")
      : [],
    desktop && session.commands.includes("mobile_host_names")
      ? invokeOn<HostNames>(session, "mobile_host_names")
      : undefined,
  ]);
  const groups = groupProjects(desktop ? recent : recent.filter((p) => !parseRemoteLocation(p.path)), windows);
  const source = { ...host, home: session.home };
  return [...groups.open, ...groups.recent].map((p, i) => ({
    ...projectAt(source, p.path, p, names),
    open: i < groups.open.length,
  }));
}

export function refreshProjects(
  catalog: Catalog,
  session: PhoneSession,
  projects: Workspace[],
  live: ReadonlySet<string>,
): Catalog {
  const matches = new Map(projects.map((p) => [p.path, p]));
  const entries = catalog.entries.flatMap((entry) => {
    if (entry.hostId !== session.id) return [entry];
    const project = matches.get(entry.path);
    if (!project)
      return entry.pinned || entry.used || live.has(entry.key) ? [{ ...entry, open: live.has(entry.key) }] : [];
    matches.delete(entry.path);
    // A desktop without the name lookup must not erase a previously resolved alias.
    const hostName = project.via && !session.commands.includes("mobile_host_names") ? entry.hostName : project.hostName;
    return [
      {
        ...entry,
        ...project,
        hostName,
        key: entry.key,
        pinned: entry.pinned,
        open: project.open || live.has(entry.key),
      },
    ];
  });
  const hosts = catalog.hosts.map((h) =>
    h.id === session.id ? { ...h, connected: true, home: session.home, synced: Date.now() } : h,
  );
  return { ...catalog, hosts, entries: [...entries, ...matches.values()] };
}

/** A server instance is per running user daemon. The project root is canonical on that daemon. */
export async function workspaceIdentity(session: PhoneSession, project: ProjectInfo): Promise<string | undefined> {
  const identity = session.commands.includes("mobile_workspace_identity")
    ? await invokeOn<{ instance: string | null; home: string }>(session, "mobile_workspace_identity")
    : session.commands.includes("host_instance")
      ? { instance: await invokeOn<string>(session, "host_instance"), home: session.home }
      : null;
  if (!identity?.instance || !identity.home || !project.root) return undefined;
  return JSON.stringify([identity.instance, identity.home, project.root]);
}

export function routeEntry(catalog: Catalog, route: Workspace, identity?: string): Saved {
  const saved = catalog.entries.find((e) => e.hostId === route.hostId && e.path === route.path);
  const existing = identity ? catalog.entries.find((e) => e.identity === identity) : undefined;
  const separate =
    saved?.identity && saved.identity !== identity && catalog.entries.some((e) => e !== saved && e.key === saved.key);
  const key =
    existing?.key ?? (separate ? JSON.stringify([route.hostId, route.path, identity]) : (saved?.key ?? route.key));
  return { ...saved, ...route, key, identity, pinned: !!existing?.pinned || !!saved?.pinned || route.pinned };
}

export function rememberOpen(catalog: Catalog, workspace: Workspace, page?: MobilePage): Catalog {
  const now = Date.now();
  const other = catalog.entries.filter((e) => e.hostId !== workspace.hostId || e.path !== workspace.path);
  const entry: Saved = { ...workspace, hidden: false, used: now, open: true, synced: now, page };
  return {
    ...catalog,
    entries: [entry, ...other.map((e) => (e.key === entry.key ? { ...e, hidden: false, pinned: entry.pinned } : e))],
  };
}

export interface WorkspaceGroup {
  primary: Workspace;
  alternates: Workspace[];
  /** Route currently open on a connected host (or active on this phone), if any. */
  openTarget?: Workspace;
}

function normalizeRoutePath(path: string) {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * Cryptographic iroh endpoint + normalized path when a workspace targets a saved direct P2P host.
 * Allows collapsing a bridged desktop route with a saved direct P2P route before both are opened.
 */
function irohEndpointKey(entry: Workspace, irohHosts: ReadonlySet<string>): string | null {
  if (entry.via) {
    const remote = parseRemoteLocation(entry.path);
    if (remote?.target.kind === "iroh" && irohHosts.has(remote.target.host)) {
      return JSON.stringify(["iroh", remote.target.host, normalizeRoutePath(remote.path)]);
    }
    return null;
  }
  if (entry.transport === "iroh" && irohHosts.has(entry.hostId)) {
    return JSON.stringify(["iroh", entry.hostId, normalizeRoutePath(entry.path)]);
  }
  return null;
}

function isSameWorkspaceRoute(a: Workspace, b: Workspace) {
  return a.hostId === b.hostId && a.path === b.path;
}

/**
 * Collapses duplicate routes to the same checkout (verified identity or matching cryptographic
 * direct iroh endpoint + path) into one canonical row, preferring the active route or a direct
 * route while exposing alternates for direct-route upgrades and lifecycle syncing.
 */
export function canonicalizeWorkspaces(
  entries: readonly (Workspace & { identity?: string; used?: number; hidden?: boolean })[],
  hosts: readonly PhoneHost[],
  current?: Workspace | null,
): WorkspaceGroup[] {
  const irohHosts = new Set(hosts.filter((h) => h.transport === "iroh").map((h) => h.id));
  const connected = new Set(hosts.filter((h) => h.connected).map((h) => h.id));
  const groups: (Workspace & { identity?: string; used?: number })[][] = [];
  const byKey = new Map<string, (Workspace & { identity?: string; used?: number })[]>();
  const byIroh = new Map<string, (Workspace & { identity?: string; used?: number })[]>();

  for (const entry of entries) {
    if (entry.hidden) continue;
    let group = byKey.get(entry.key);
    const irohKey = irohEndpointKey(entry, irohHosts);
    if (!group && irohKey) {
      const candidate = byIroh.get(irohKey);
      if (
        candidate &&
        (!entry.identity || candidate.every((other) => !other.identity || other.identity === entry.identity))
      ) {
        group = candidate;
      }
    }
    if (!group) {
      group = [];
      groups.push(group);
    }
    if (!group.some((other) => isSameWorkspaceRoute(other, entry))) {
      group.push(entry);
    }
    byKey.set(entry.key, group);
    if (irohKey && !byIroh.has(irohKey)) byIroh.set(irohKey, group);
  }

  const isCurrent = (w: Workspace) => !!current && isSameWorkspaceRoute(w, current);
  const rank = (w: Workspace & { used?: number }) => [
    isCurrent(w) ? 1 : 0,
    w.via ? 0 : 1,
    connected.has(w.hostId) ? 1 : 0,
    w.open ? 1 : 0,
    w.used ?? w.openedAtMs ?? 0,
  ];
  const compareRank = (a: Workspace & { used?: number }, b: Workspace & { used?: number }) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) {
      if (rb[i]! !== ra[i]!) return rb[i]! - ra[i]!;
    }
    return 0;
  };

  return groups
    .map((group) => {
      const sorted = [...group].sort(compareRank);
      const best = sorted[0]!;
      const alternates = sorted.slice(1);
      const openTarget =
        sorted.find((e) => isCurrent(e)) ??
        sorted.find((e) => e.open && connected.has(e.hostId)) ??
        sorted.find((e) => e.open);
      const pinned = sorted.some((e) => e.pinned);
      const branch = best.branch ?? sorted.find((e) => e.branch)?.branch ?? null;
      const missing = sorted.every((e) => !!e.missing) ? true : undefined;
      const recency = Math.max(...sorted.map((e) => e.used ?? e.openedAtMs ?? 0));
      const primary: Workspace = {
        ...best,
        pinned,
        open: !!openTarget,
        branch,
        missing,
      };
      return { group: { primary, alternates, openTarget }, recency };
    })
    .sort((a, b) => b.recency - a.recency)
    .map(({ group }) => group);
}

export function canonicalWorkspaces(catalog: Catalog, current?: Workspace | null): WorkspaceGroup[] {
  return canonicalizeWorkspaces(catalog.entries, catalog.hosts, current);
}

export function visibleProjects(catalog: Catalog) {
  const projects = new Map<string, Saved>();
  for (const entry of catalog.entries) {
    if (!entry.hidden && !projects.has(entry.key)) projects.set(entry.key, entry);
  }
  return [...projects.values()].sort((a, b) => (b.used ?? b.openedAtMs ?? 0) - (a.used ?? a.openedAtMs ?? 0));
}
