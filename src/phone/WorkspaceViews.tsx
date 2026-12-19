import {
  useEffect,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { formatTimestamp } from "@/platform/dateFormat";
import { tx, useTx } from "@/platform/i18n";
import type { RemoteTarget } from "@/platform/ipc";
import { parseRemoteLocation, remoteLocation } from "@/platform/remote";
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  Icon,
  IconButton,
  Input,
  MenuList,
  SearchField,
  T,
  listNavigate,
  type MenuItem,
} from "@/ui";
import { ProjectBadge, RemoteKindTag } from "@/workbench/ProjectBadge";
import mobile from "@/workbench/mobile/MobileShell.module.css";
import { hostLabels, isPairedDesktop, type PhoneHost, type Workspace } from "@/platform/phoneWorkspace";
import { PageBar } from "./connections";
import gate from "./PhoneGate.module.css";
import styles from "./WorkspaceViews.module.css";

function subscribeOnline(update: () => void) {
  window.addEventListener("online", update);
  window.addEventListener("offline", update);
  return () => {
    window.removeEventListener("online", update);
    window.removeEventListener("offline", update);
  };
}

function useOnline() {
  return useSyncExternalStore(subscribeOnline, () => navigator.onLine);
}

export { hostLabels };

export function locationOf(w: Workspace, labels?: ReadonlyMap<string, string>, name = w.hostName) {
  const first = labels?.get(w.hostId) ?? w.via ?? name;
  return w.via ? tx`${name} via ${first}` : first;
}

/** Two different servers on a single computer are separate destinations, even if both have the same name. */
function destination(w: Workspace) {
  if (!w.via) return w.hostId;
  const target = parseRemoteLocation(w.path)?.target;
  return target ? JSON.stringify([w.hostId, target]) : w.key;
}

function matches(w: Workspace, query: string, location: string) {
  if (!query) return true;
  const text = [w.name, transportName(transportOf(w)), location, w.displayPath, w.path].join(" ").toLowerCase();
  return query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((part) => text.includes(part));
}

function saved(synced?: number) {
  return synced ? tx`Saved ${formatTimestamp(synced)}` : tx("Saved on this phone");
}

function connection(host: PhoneHost, online: boolean, showLatency = false) {
  if (!online) return tx("Offline");
  if (!host.connected) return host.synced ? saved(host.synced) : tx("Not connected");
  const route = host.relayed === undefined ? tx("Connected") : host.relayed ? tx("Relay") : tx("Direct");
  if (!showLatency || host.rttMs === undefined) return route;
  const ms = host.rttMs || "<1";
  return [route, tx`${ms} ms`].join(" · ");
}

function hostTone(host: PhoneHost, online: boolean): "success" | "warning" | "neutral" {
  if (!online || !host.connected) return "neutral";
  return host.relayed ? "warning" : "success";
}

export function transportOf(w: Workspace) {
  return parseRemoteLocation(w.path)?.target.kind ?? w.transport;
}

export function transportName(kind: RemoteTarget["kind"]) {
  if (kind === "devContainer") return tx("Dev Container");
  return kind === "iroh" ? "P2P" : kind.toUpperCase();
}

export function workspaceLabel(w: Workspace, name = w.hostName) {
  return `${transportName(transportOf(w))} · ${name}`;
}

/** Disambiguate before searching. Neither a display name nor a transport is a routing key. */
export function projectLabels(projects: readonly Workspace[], hosts?: ReadonlyMap<string, string>) {
  const routes = new Map<string, Workspace>();
  const byName = new Map<string, string[]>();
  const checkouts = new Map<string, number>();
  const checkout = (w: Workspace) => JSON.stringify([destination(w), w.name]);
  for (const w of projects) {
    const key = checkout(w);
    checkouts.set(key, (checkouts.get(key) ?? 0) + 1);
    const id = destination(w);
    if (routes.has(id)) continue;
    routes.set(id, w);
    const name = workspaceLabel(w);
    const ids = byName.get(name);
    if (ids) ids.push(id);
    else byName.set(name, [id]);
  }
  const labels = new Map<string, { name: string; location: string; label: string }>();
  for (const ids of byName.values()) {
    ids.sort();
    ids.forEach((id, index) => {
      const w = routes.get(id)!;
      const showVia = ids.length > 1 && w.via && ids.every((other) => other === id || routes.get(other)!.via !== w.via);
      const name = ids.length === 1 || showVia ? w.hostName : `${w.hostName} (${index + 1})`;
      const location = locationOf(w, hosts, name);
      labels.set(id, { name, location, label: workspaceLabel(w, showVia ? location : name) });
    });
  }
  const route = (w: Workspace) => labels.get(destination(w))!;
  return {
    routes,
    route,
    row(w: Workspace) {
      const { label, location, name } = route(w);
      return { routeLabel: label, location, hostShort: name, showPath: (checkouts.get(checkout(w)) ?? 0) > 1 };
    },
    matches: (w: Workspace, query: string) => matches(w, query, route(w).location),
  };
}

function directCandidate(w: Workspace) {
  const kind = transportOf(w);
  return !!w.via && (kind === "ssh" || kind === "iroh");
}

export function Transport({ kind }: { kind: RemoteTarget["kind"] }) {
  return <RemoteKindTag kind={kind} label={transportName(kind)} />;
}

export function Sheet({
  title,
  ariaLabel,
  onDismiss,
  className,
  children,
}: {
  title: ReactNode;
  ariaLabel?: string;
  onDismiss: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Dialog
      open
      phoneBottomSheet
      dismissOnBackdrop
      blockWorkbenchShortcuts
      title={title}
      aria-label={ariaLabel}
      buttons={[{ label: "Close", role: "cancel" }]}
      onClose={onDismiss}
      className={clsx(styles.sheet, className)}
    >
      {children}
    </Dialog>
  );
}

export function WorkspaceActions({
  title,
  items,
  icon,
  value,
  pressed,
  disabled,
  description,
}: {
  title: string;
  items: MenuItem[];
  icon?: string;
  value?: string;
  pressed?: boolean;
  disabled?: boolean;
  description?: string;
}) {
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  const dismiss = () => setOpener(null);
  // MenuList moves focus in layout, before Dialog can remember the trigger.
  useEffect(() => () => opener?.focus({ preventScroll: true }), [opener]);
  const trigger = {
    title,
    disabled,
    "aria-expanded": !!opener,
    "aria-haspopup": "dialog" as const,
    onClick: (event: MouseEvent<HTMLButtonElement>) => setOpener(event.currentTarget),
  };
  return (
    <>
      {icon ? (
        <IconButton {...trigger} icon={icon} iconSize={19} pressed={pressed} />
      ) : (
        <Button {...trigger} variant="ghost" className={styles.filter}>
          <span className={styles.ellipsis}>{value}</span>
          <Icon name="chevron-down" size={14} />
        </Button>
      )}
      {opener && (
        <Sheet title={title} onDismiss={dismiss}>
          {description && <div className={styles.description}>{description}</div>}
          <MenuList aria-label={title} items={items} onDone={dismiss} />
        </Sheet>
      )}
    </>
  );
}

/** The search input keeps its text-editing keys; arrows move among rows, Tab reaches their actions. */
export function navigateRows(event: KeyboardEvent<HTMLElement>) {
  const target = event.target as HTMLElement;
  if (
    event.nativeEvent.isComposing ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.shiftKey ||
    !event.currentTarget.contains(target)
  )
    return;
  if (target instanceof HTMLInputElement) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  } else if (!target.hasAttribute("data-workspace-row")) return;
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-workspace-row]:not(:disabled)")];
  const index = listNavigate(event.key, { items, active: items.indexOf(target) });
  if (index === null) return;
  event.preventDefault();
  items[index]?.focus();
}

/** A local path on a computer is still remote to the phone. Never fetch its icon from a different peer. */
export function badgeLocation(w: Workspace) {
  return parseRemoteLocation(w.path)
    ? w.path
    : remoteLocation(
        w.transport === "ssh" ? { kind: "ssh", config: w.hostId } : { kind: "iroh", host: w.hostId },
        w.path,
      );
}

/** First-hop transport when a workspace is bridged through a paired computer (`via`, always P2P/iroh). */
export function badgeVia(w: Workspace): RemoteTarget["kind"] | undefined {
  return w.via && parseRemoteLocation(w.path) ? "iroh" : undefined;
}

interface RowProps {
  workspace: Workspace;
  location?: string;
  hostShort?: string;
  showPath?: boolean;
  /** When filtering by a single host, omit redundant host name on local projects. */
  scopedToHost?: boolean;
  selected?: boolean;
  marker?: string;
  detail?: string;
  disabled?: boolean;
  onOpen: () => void;
  onClose?: () => void;
  onRemove?: () => void;
  onAllow?: () => void;
}

export function ProjectRow({
  workspace: w,
  location = locationOf(w),
  hostShort = w.hostName,
  showPath = false,
  scopedToHost = false,
  selected = false,
  marker,
  detail,
  disabled,
  onOpen,
  onClose,
  onRemove,
  onAllow,
}: RowProps) {
  const t = useTx();
  const id = useId();
  const kind = transportOf(w);
  const viaTransport = badgeVia(w);
  const status = w.missing ? t("Unavailable") : detail;
  const branch = w.via ? null : w.branch;
  const subtitle = scopedToHost ? (w.via ? hostShort : null) : location;
  const action = t`Open ${w.name} on ${location}`;

  const items: MenuItem[] = [];
  if (onAllow && directCandidate(w)) items.push({ label: t`Connect without ${w.via}`, icon: "p2p", run: onAllow });
  if (onClose) items.push({ label: "Close Project", icon: "close", run: onClose });
  if (onRemove) items.push({ label: "Remove from Recent Projects", icon: "close", danger: true, run: onRemove });

  return (
    <div className={clsx(styles.row, selected && styles.selected)}>
      <button
        id={id}
        type="button"
        className={styles.open}
        data-workspace-row=""
        aria-current={selected ? true : undefined}
        aria-label={[action, w.displayPath, transportName(kind), branch, status, marker].filter(Boolean).join(" · ")}
        title={`${location}:${w.displayPath}`}
        disabled={disabled || w.missing}
        onClick={onOpen}
      >
        <ProjectBadge name={w.name} path={badgeLocation(w)} viaTransport={viaTransport} className={styles.avatar} />
        <span className={styles.text}>
          <span className={styles.line}>
            <span className={styles.projectTitle}>
              <span className={styles.projectName} title={w.name}>
                {w.name}
              </span>
            </span>
          </span>
          {(subtitle || branch || status || showPath) && (
            <span className={styles.meta}>
              {subtitle && (
                <span className={styles.subtitle}>
                  {viaTransport && (
                    <span className={styles.hopIcon} data-remote-hop="" aria-hidden="true">
                      <Icon name="remote-hop" size={12} />
                    </span>
                  )}
                  <span className={styles.ellipsis}>{subtitle}</span>
                </span>
              )}
              {branch && (
                <span className={styles.branch}>
                  <Icon name="branch" size={12} />
                  <span className={styles.ellipsis} title={branch}>
                    {branch}
                  </span>
                </span>
              )}
              {status && <span className={styles.state}>{status}</span>}
              {showPath && (
                <span className={styles.path}>
                  <bdi dir="ltr">{w.displayPath}</bdi>
                </span>
              )}
            </span>
          )}
        </span>
        {marker && (
          <span className={styles.marker}>
            {selected && <Icon name="check" size={14} />}
            <span>{marker}</span>
          </span>
        )}
      </button>
      {items.length > 0 && (
        <div className={styles.rowActions}>
          <WorkspaceActions
            title={t`Actions for ${w.name} on ${location}`}
            icon="more"
            disabled={disabled}
            description={`${location}:${w.displayPath}`}
            items={items}
          />
        </div>
      )}
    </div>
  );
}

export interface ProjectsViewProps {
  hosts: readonly PhoneHost[];
  workspaces: readonly Workspace[];
  current?: Workspace | null;
  previous?: Workspace | null;
  selectedHostId?: string | null;
  onSelectHost: (hostId: string | null) => void;
  onOpen: (w: Workspace) => void;
  onClose?: (w: Workspace) => void;
  onRemove: (w: Workspace) => void;
  onAllow: (w: Workspace) => void;
  onConnect: (host: PhoneHost) => void;
  onRefreshHost: (host: PhoneHost) => void;
  onFolder: (host: PhoneHost) => void;
  onConnections: () => void;
  onDismiss?: () => void;
}

function sortProjects(list: readonly Workspace[], currentKey?: string, previousKey?: string): Workspace[] {
  return [...list].sort((a, b) => {
    const rank = (w: Workspace) => (w.key === currentKey ? 2 : w.key === previousKey ? 1 : 0);
    return rank(b) - rank(a);
  });
}

function ProjectsBody({
  hosts,
  workspaces,
  current,
  previous,
  selectedHostId,
  onSelectHost,
  onOpen,
  onClose,
  onRemove,
  onAllow,
  onConnect,
  onRefreshHost,
  onFolder,
  onConnections,
  onDismiss,
}: ProjectsViewProps) {
  const t = useTx();
  const [query, setQuery] = useState("");
  const online = useOnline();

  const labels = useMemo(() => hostLabels(hosts), [hosts]);
  const selectedHost = useMemo(
    () => (selectedHostId ? (hosts.find((h) => h.id === selectedHostId) ?? null) : null),
    [hosts, selectedHostId],
  );
  const selectedLabel = selectedHost ? (labels.get(selectedHost.id) ?? selectedHost.name) : undefined;

  const allProjects = useMemo(() => {
    const byKey = new Map<string, Workspace>();
    if (current) byKey.set(current.key, workspaces.find((w) => w.key === current.key) ?? current);
    if (previous) byKey.set(previous.key, workspaces.find((w) => w.key === previous.key) ?? previous);
    for (const w of workspaces) if (!byKey.has(w.key)) byKey.set(w.key, w);
    return [...byKey.values()];
  }, [workspaces, current, previous]);

  const hostById = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);
  const names = useMemo(() => projectLabels(allProjects, labels), [allProjects, labels]);

  const scoped = useMemo(
    () => (selectedHost ? allProjects.filter((w) => w.hostId === selectedHost.id) : allProjects),
    [allProjects, selectedHost],
  );
  const trimmed = query.trim();
  const visible = useMemo(
    () => (trimmed ? scoped.filter((w) => names.matches(w, trimmed)) : scoped),
    [scoped, names, trimmed],
  );

  const openList = useMemo(
    () =>
      sortProjects(
        visible.filter((w) => w.key === current?.key || w.open),
        current?.key,
        previous?.key,
      ),
    [visible, current?.key, previous?.key],
  );
  const recentList = useMemo(
    () =>
      sortProjects(
        visible.filter((w) => w.key !== current?.key && !w.open),
        current?.key,
        previous?.key,
      ),
    [visible, current?.key, previous?.key],
  );

  const showSearch = allProjects.length > 4 || hosts.length > 2 || query.length > 0;
  const searchPlaceholder = selectedLabel ? t`Search on ${selectedLabel}` : t("Search projects or hosts");

  return (
    <div className={styles.page} onKeyDown={navigateRows}>
      {showSearch && (
        <div className={styles.find}>
          <SearchField
            className={styles.search}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            value={query}
            onChange={setQuery}
          />
        </div>
      )}

      {hosts.length > 0 && (
        <div className={styles.hostRow}>
          <div className={styles.hostBar} role="tablist" aria-label={t("Connections")}>
            <button
              type="button"
              role="tab"
              aria-selected={!selectedHost}
              className={clsx(styles.hostTab, !selectedHost && styles.hostTabActive)}
              onClick={() => onSelectHost(null)}
            >
              <T>All</T>
            </button>
            {hosts.map((h) => {
              const active = selectedHost?.id === h.id;
              const label = labels.get(h.id) ?? h.name;
              const tone = hostTone(h, online);
              return (
                <button
                  key={h.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={clsx(styles.hostTab, active && styles.hostTabActive)}
                  title={label}
                  onClick={() => onSelectHost(active ? null : h.id)}
                >
                  <span className={styles.dot} data-tone={tone} aria-hidden="true" />
                  <span className={styles.hostTabLabel}>
                    <bdi>{label}</bdi>
                  </span>
                </button>
              );
            })}
          </div>
          <div className={styles.hostManage}>
            <IconButton icon="sliders" iconSize={16} title="Connections" onClick={onConnections} />
          </div>
        </div>
      )}

      {selectedHost && (
        <div className={styles.hostStrip}>
          <span className={styles.hostStatus}>
            <span className={styles.dot} data-tone={hostTone(selectedHost, online)} aria-hidden="true" />
            <span className={styles.ellipsis}>{connection(selectedHost, online, true)}</span>
          </span>
          <div className={styles.hostStripActions}>
            {online && !selectedHost.connected && (
              <Button variant="ghost" className={styles.stripButton} onClick={() => onConnect(selectedHost)}>
                <T>Connect</T>
              </Button>
            )}
            {online && selectedHost.connected && (
              <IconButton icon="refresh" iconSize={16} title="Refresh" onClick={() => onRefreshHost(selectedHost)} />
            )}
            <IconButton
              icon="folder-open"
              iconSize={16}
              title="Open Folder"
              disabled={!online}
              onClick={() => onFolder(selectedHost)}
            />
          </div>
        </div>
      )}

      <div className={styles.list}>
        {[
          { open: true, title: t("Open Projects"), list: openList },
          { open: false, title: t("Recent Projects"), list: recentList },
        ].map(({ open, title, list }) =>
          list.length > 0 ? (
            <section key={String(open)} className={styles.groupSection}>
              <h2 className={styles.section}>{title}</h2>
              {list.map((w) => {
                const isCurrent = w.key === current?.key;
                const isPrevious = !isCurrent && w.key === previous?.key;
                const host = hostById.get(w.hostId);
                const allowDirect = online && !!host && isPairedDesktop(host);
                const canClose = open && !!onClose && (isCurrent || (online && !!host?.connected));
                return (
                  <ProjectRow
                    key={w.key}
                    workspace={w}
                    scopedToHost={!!selectedHost}
                    {...names.row(w)}
                    selected={isCurrent}
                    marker={isCurrent ? t("Current") : isPrevious ? t("Previous") : undefined}
                    detail={!online ? t("Offline") : undefined}
                    onOpen={isCurrent && onDismiss ? onDismiss : () => onOpen(w)}
                    onClose={canClose ? () => onClose(w) : undefined}
                    onRemove={isCurrent ? undefined : () => onRemove(w)}
                    onAllow={allowDirect ? () => onAllow(w) : undefined}
                  />
                );
              })}
            </section>
          ) : null,
        )}

        {visible.length === 0 && (
          <div className={styles.emptyWrap}>
            {trimmed ? (
              <EmptyState title="No matching projects" />
            ) : selectedHost ? (
              <EmptyState title={tx`No recent projects on ${selectedLabel ?? selectedHost.name}`}>
                {selectedHost.connected ? (
                  <T>Open a folder above to get started.</T>
                ) : (
                  <T>Connect to sync recent projects, or open a folder above.</T>
                )}
              </EmptyState>
            ) : (
              <EmptyState title="No recent projects">
                <T>Select a host above to browse folders or sync projects.</T>
              </EmptyState>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function WorkspaceHome(props: ProjectsViewProps) {
  return (
    <div className={styles.home}>
      <header className={clsx(mobile.appBar, styles.brand)}>
        <h1 className={gate.wordmark}>
          <T>Projects</T>
        </h1>
      </header>
      <main className={clsx(mobile.pages, styles.island)}>
        <ProjectsBody {...props} />
      </main>
    </div>
  );
}

export function WorkspacePicker(props: ProjectsViewProps & { onDismiss: () => void }) {
  const t = useTx();
  return (
    <Sheet title={t("Switch Project")} onDismiss={props.onDismiss} className={styles.pickerSheet}>
      <div className={styles.pickerBody}>
        <ProjectsBody {...props} />
      </div>
    </Sheet>
  );
}

export function ConnectionsView({
  hosts,
  workspaces,
  onBack,
  onAdd,
  onSelect,
}: {
  hosts: readonly PhoneHost[];
  workspaces: readonly Workspace[];
  onBack?: () => void;
  onAdd: () => void;
  onSelect: (host: PhoneHost) => void;
}) {
  const t = useTx();
  const online = useOnline();
  const labels = useMemo(() => hostLabels(hosts), [hosts]);
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const w of workspaces) map.set(w.hostId, (map.get(w.hostId) ?? 0) + 1);
    return map;
  }, [workspaces]);
  const groups = [
    { server: false, label: t("Paired Computers") },
    { server: true, label: t("Direct Connections") },
  ];

  return (
    <>
      {onBack ? (
        <PageBar title={t("Connections")} back={onBack}>
          <IconButton className={styles.addButton} icon="plus" iconSize={16} title="Add Connection" onClick={onAdd} />
        </PageBar>
      ) : (
        <header className={clsx(mobile.appBar, styles.brand)}>
          <h1 className={gate.wordmark}>
            <T>Connections</T>
          </h1>
          <IconButton className={styles.addButton} icon="plus" iconSize={16} title="Add Connection" onClick={onAdd} />
        </header>
      )}
      <div className={gate.panel}>
        <div className={styles.list} onKeyDown={navigateRows}>
          {groups.map(({ server, label }) => {
            const list = hosts.filter((h) => h.host === server);
            if (!list.length) return null;
            return (
              <section key={label} className={styles.groupSection}>
                <h2 className={styles.section}>{label}</h2>
                {list.map((host) => {
                  const hostLabel = labels.get(host.id) ?? host.name;
                  const status = connection(host, online, true);
                  const tone = hostTone(host, online);
                  const count = counts.get(host.id) ?? 0;
                  const meta = [transportName(host.transport), status, count > 0 && t`${count} saved`]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <button
                      key={host.id}
                      type="button"
                      className={styles.connectionRow}
                      data-workspace-row=""
                      aria-label={`${hostLabel} · ${meta}`}
                      onClick={() => onSelect(host)}
                    >
                      <Icon
                        name={host.transport === "iroh" ? "p2p" : "remote"}
                        size={18}
                        className={styles.connectionGlyph}
                      />
                      <span className={styles.text}>
                        <span className={styles.connectionName}>
                          <bdi>{hostLabel}</bdi>
                        </span>
                        <span className={styles.meta}>
                          <span className={styles.dot} data-tone={tone} aria-hidden="true" />
                          <span className={styles.ellipsis}>{meta}</span>
                        </span>
                      </span>
                      <Icon name="chevron-right" size={15} className={styles.disclosure} />
                    </button>
                  );
                })}
              </section>
            );
          })}
          {!hosts.length && <EmptyState title="No matching connections" />}
        </div>
      </div>
    </>
  );
}

export function ConnectionDetailView({
  host,
  hosts,
  projects,
  onBack,
  onConnect,
  onRename,
  onAllow,
  onForget,
}: {
  host: PhoneHost;
  hosts: readonly PhoneHost[];
  projects: readonly Workspace[];
  onBack: () => void;
  onConnect: (host: PhoneHost) => void;
  onRename: (host: PhoneHost, name: string) => void;
  onAllow: (w: Workspace) => void;
  onForget: (host: PhoneHost) => void;
}) {
  const t = useTx();
  const online = useOnline();
  const [name, setName] = useState(host.name);
  const label = useMemo(() => hostLabels(hosts).get(host.id) ?? host.name, [hosts, host.id, host.name]);
  const names = useMemo(() => projectLabels(projects), [projects]);
  const remotes = useMemo(() => [...names.routes.values()].filter((w) => w.via), [names]);
  const connected = host.connected && online;
  const status = connection(host, online, true);
  const tone = hostTone(host, online);
  const dirty = name.trim().length > 0 && name.trim() !== host.name;

  return (
    <>
      <PageBar title={label} detail={host.host ? t("Server") : t("Desktop")} back={onBack} />
      <div className={gate.panel}>
        <form
          className={styles.detailForm}
          onSubmit={(event) => {
            event.preventDefault();
            if (dirty) onRename(host, name.trim());
          }}
        >
          <section className={styles.detailSection}>
            <h2 className={styles.detailHeading}>{connected ? t("Current connection") : t("Saved connection")}</h2>
            <div className={styles.statusRow}>
              <div className={styles.statusMain}>
                <span className={styles.statusLine}>
                  <Badge dot tone={tone}>
                    {status}
                  </Badge>
                  <strong>{status}</strong>
                  <Transport kind={host.transport} />
                </span>
                {host.synced && !connected && <small>{saved(host.synced)}</small>}
              </div>
              {online && !connected && (
                <Button variant="secondary" onClick={() => onConnect(host)}>
                  <T>Connect</T>
                </Button>
              )}
            </div>
          </section>

          <section className={styles.detailSection}>
            <label className={styles.field}>
              <span className={styles.detailHeading}>
                <T>Display name on this phone</T>
              </span>
              <div className={styles.renameRow}>
                <Input value={name} onChange={(e) => setName(e.target.value)} autoSelect />
                <Button type="submit" variant="primary" disabled={!dirty}>
                  <T>Save</T>
                </Button>
              </div>
            </label>
          </section>

          {remotes.length > 0 && (
            <section className={styles.detailSection}>
              <h2 className={styles.detailHeading}>
                <T>Remote hosts via this computer</T>
              </h2>
              <p className={styles.detailNote}>
                {t`Currently routed through ${label}, which must stay online. Connect directly to access a host independently.`}
              </p>
              <div className={styles.remoteList}>
                {remotes.map((w) => {
                  const remoteName = names.route(w).name;
                  return (
                    <div key={w.key} className={styles.remoteRow}>
                      <span className={styles.remoteIdentity}>
                        <Icon name="remote" size={16} />
                        <span className={styles.ellipsis}>{remoteName}</span>
                        <Transport kind={transportOf(w)} />
                      </span>
                      {directCandidate(w) && (
                        <Button
                          variant="ghost"
                          className={styles.directAction}
                          aria-label={t`Connect directly to ${remoteName}`}
                          disabled={!online}
                          onClick={() => onAllow(w)}
                        >
                          <T>Connect Directly</T>
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          <div className={styles.dangerZone}>
            <Button variant="ghost" className={styles.forget} onClick={() => onForget(host)}>
              <T>Delete Connection…</T>
            </Button>
          </div>
        </form>
      </div>
    </>
  );
}
