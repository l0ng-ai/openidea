import {
  useEffect,
  useId,
  useMemo,
  useRef,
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
import { openLayer } from "@/ui/popupState";
import { ProjectBadge, RemoteKindTag } from "@/workbench/ProjectBadge";
import mobile from "@/workbench/mobile/MobileShell.module.css";
import { hostLabels, isPairedDesktop, type PhoneHost, type Workspace } from "@/platform/phoneWorkspace";
import { canonicalizeWorkspaces, type WorkspaceGroup } from "./catalog";
import { PageBar, PhoneBrand } from "./connections";
import { PullToRefresh } from "./PullToRefresh";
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
  if (kind === "devContainer" || kind === "sshDevContainer") return tx("Dev Container");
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
  /** Prefix path with host name when multiple hosts are configured. */
  multiHost?: boolean;
  selected?: boolean;
  detail?: string;
  disabled?: boolean;
  alternates?: readonly Workspace[];
  onOpenAlternate?: (alt: Workspace) => void;
  onOpen: () => void;
  onClose?: () => void;
  onRemove?: () => void;
  onAllow?: () => void;
  swipeClose?: { revealed: boolean; onReveal: (key?: string) => void; onClose: () => void };
}

const NO_ALTERNATES: readonly Workspace[] = [];

export function ProjectRow({
  workspace: w,
  location = locationOf(w),
  multiHost = false,
  selected = false,
  detail,
  disabled,
  alternates = NO_ALTERNATES,
  onOpenAlternate,
  onOpen,
  onClose,
  onRemove,
  onAllow,
  swipeClose,
}: RowProps) {
  const t = useTx();
  const id = useId();
  const slider = useRef<HTMLDivElement>(null);
  const revealed = !!swipeClose?.revealed;
  const onReveal = swipeClose?.onReveal;
  const kind = transportOf(w);
  const viaTransport = badgeVia(w);
  const status = w.missing ? t("Unavailable") : detail;
  const branch = w.via ? null : w.branch;
  const showTag = !!w.via || kind === "ssh";
  const pathLine = w.via ? location : multiHost ? `${location}:${w.displayPath}` : w.displayPath;
  const action = t`Open ${w.name} on ${location}`;

  useEffect(() => {
    const row = slider.current;
    if (!revealed || !row || !onReveal) return;
    const dismiss = () => onReveal();
    const outside = (event: Event) => {
      if (event.target instanceof Node && !row.contains(event.target)) dismiss();
    };
    const layer = openLayer(() => row, dismiss, dismiss);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      layer.release();
      row.scrollLeft = 0;
    };
  }, [revealed, onReveal]);

  const items: MenuItem[] = [];
  if (onOpenAlternate) {
    for (const alt of alternates) {
      if (!alt.via) {
        items.push({
          label: t`Open directly on ${alt.hostName}`,
          icon: alt.transport === "iroh" ? "p2p" : "remote",
          run: () => onOpenAlternate(alt),
        });
      }
    }
  }
  if (onAllow && directCandidate(w) && !alternates.some((a) => !a.via)) {
    items.push({ label: t`Connect without ${w.via}`, icon: "p2p", run: onAllow });
  }
  if (onClose) items.push({ label: "Close Project", icon: "close", run: onClose });
  if (onRemove) items.push({ label: "Remove from Recent Projects", icon: "close", danger: true, run: onRemove });

  const row = (
    <div className={clsx(styles.row, selected && styles.selected)}>
      <button
        id={id}
        type="button"
        className={styles.open}
        data-workspace-row=""
        aria-current={selected ? true : undefined}
        aria-label={[action, w.displayPath, transportName(kind), branch, status].filter(Boolean).join(" · ")}
        title={`${location}:${w.displayPath}`}
        disabled={disabled || w.missing}
        onClick={() => (revealed && onReveal ? onReveal() : onOpen())}
      >
        <ProjectBadge name={w.name} path={badgeLocation(w)} viaTransport={viaTransport} className={styles.avatar} />
        <span className={styles.text}>
          <span className={styles.line}>
            <span className={styles.projectName} title={w.name}>
              {w.name}
            </span>
            {showTag && <Transport kind={kind} />}
          </span>
          <span className={styles.pathLine}>
            {viaTransport && (
              <span className={styles.hopIcon} data-remote-hop="" aria-hidden="true">
                <Icon name="remote-hop" size={12} />
              </span>
            )}
            <span className={styles.path}>
              <bdi dir="ltr">{pathLine}</bdi>
            </span>
          </span>
          {(branch || status) && (
            <span className={styles.meta}>
              {branch && (
                <span className={styles.branch}>
                  <Icon name="branch" size={12} />
                  <span className={styles.ellipsis} title={branch}>
                    {branch}
                  </span>
                </span>
              )}
              {status && <span className={styles.state}>{status}</span>}
            </span>
          )}
        </span>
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

  if (!swipeClose) return row;

  return (
    <div
      ref={slider}
      className={styles.swipeGroup}
      data-revealed={revealed || undefined}
      onScroll={(e) => {
        const open = e.currentTarget.scrollLeft > 0;
        if (open !== revealed) swipeClose.onReveal(open ? w.key : undefined);
      }}
    >
      {row}
      <button
        type="button"
        className={styles.swipeClose}
        aria-label={t`Close ${w.name}`}
        aria-haspopup="dialog"
        aria-hidden={!revealed}
        disabled={!revealed}
        onClick={() => {
          swipeClose.onReveal();
          swipeClose.onClose();
        }}
      >
        <Icon name="close" size={16} />
        <span>
          <T>Close</T>
        </span>
      </button>
    </div>
  );
}

export interface ProjectsViewProps {
  hosts: readonly PhoneHost[];
  workspaces: readonly Workspace[];
  workspaceGroups?: readonly WorkspaceGroup[];
  current?: Workspace | null;
  previous?: Workspace | null;
  onOpen: (w: Workspace) => void;
  onClose?: (w: Workspace) => void;
  onRemove: (w: Workspace, alternates?: readonly Workspace[]) => void;
  onAllow: (w: Workspace) => void;
  onFolder: (host: PhoneHost) => void;
  onConnections: () => void;
  onRefresh?: () => Promise<void>;
  onDismiss?: () => void;
}

function sameWorkspaceRoute(a: Workspace, b: Workspace) {
  return a.hostId === b.hostId && a.path === b.path;
}

function matchesWorkspace(group: WorkspaceGroup, target?: Workspace | null) {
  if (!target) return false;
  return (
    group.primary.key === target.key ||
    sameWorkspaceRoute(group.primary, target) ||
    group.alternates.some((alt) => sameWorkspaceRoute(alt, target))
  );
}

function sortGroups(
  list: readonly WorkspaceGroup[],
  current?: Workspace | null,
  previous?: Workspace | null,
): WorkspaceGroup[] {
  return [...list].sort((a, b) => {
    const rank = (g: WorkspaceGroup) => (matchesWorkspace(g, current) ? 2 : matchesWorkspace(g, previous) ? 1 : 0);
    return rank(b) - rank(a);
  });
}

function ProjectsBody({
  hosts,
  workspaces,
  workspaceGroups,
  current,
  previous,
  onOpen,
  onClose,
  onRemove,
  onAllow,
  onFolder,
  onConnections,
  onRefresh,
  onDismiss,
}: ProjectsViewProps) {
  const t = useTx();
  const [query, setQuery] = useState("");
  const [hostFilter, setHostFilter] = useState<string>();
  const [revealed, setRevealed] = useState<string>();
  const [choosingHost, setChoosingHost] = useState(false);
  const online = useOnline();

  const labels = useMemo(() => hostLabels(hosts), [hosts]);
  const allGroups = useMemo(() => {
    const base = workspaceGroups ?? canonicalizeWorkspaces(workspaces, hosts, current);
    const list: WorkspaceGroup[] = [...base];
    if (current && !list.some((g) => matchesWorkspace(g, current))) {
      list.unshift({ primary: { ...current, open: true }, alternates: [], openTarget: current });
    }
    if (previous && !list.some((g) => matchesWorkspace(g, previous))) {
      list.push({ primary: previous, alternates: [], openTarget: previous.open ? previous : undefined });
    }
    return list;
  }, [workspaceGroups, workspaces, hosts, current, previous]);

  const activeFilter = hostFilter && hosts.some((h) => h.id === hostFilter) ? hostFilter : undefined;
  const hostById = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);
  const names = useMemo(
    () =>
      projectLabels(
        allGroups.map((g) => g.primary),
        labels,
      ),
    [allGroups, labels],
  );

  const trimmed = query.trim();
  const visible = useMemo(
    () =>
      allGroups.filter(
        (g) => (!activeFilter || g.primary.hostId === activeFilter) && (!trimmed || names.matches(g.primary, trimmed)),
      ),
    [allGroups, activeFilter, names, trimmed],
  );

  const openList = useMemo(
    () =>
      sortGroups(
        visible.filter((g) => matchesWorkspace(g, current) || g.primary.open),
        current,
        previous,
      ),
    [visible, current, previous],
  );
  const openSet = useMemo(() => new Set(openList), [openList]);
  const recentList = useMemo(
    () =>
      sortGroups(
        visible.filter((g) => !openSet.has(g)),
        current,
        previous,
      ),
    [visible, openSet, current, previous],
  );

  const showSearch = allGroups.length > 4 || query.length > 0;
  const showHostChips = hosts.length > 1 && allGroups.length > 0;
  const connectedCount = online ? hosts.filter((h) => h.connected).length : 0;
  const connectionsMeta = !online
    ? t("Offline")
    : connectedCount > 0
      ? t`${connectedCount} online`
      : hosts.length > 0
        ? t`${hosts.length} saved`
        : undefined;

  const handleOpenFolder = () => {
    if (hosts.length === 1) onFolder(hosts[0]!);
    else if (hosts.length > 1) setChoosingHost(true);
  };

  return (
    <div className={styles.page} onKeyDown={navigateRows}>
      {showSearch && (
        <div className={styles.find}>
          <SearchField
            className={styles.search}
            placeholder="Search projects"
            aria-label={t("Search projects")}
            value={query}
            onChange={setQuery}
          />
        </div>
      )}

      {showHostChips && (
        <div className={styles.hostChips} role="group" aria-label={t("Filter hosts")}>
          <button
            type="button"
            className={clsx(styles.chip, !activeFilter && styles.chipActive)}
            aria-pressed={!activeFilter}
            onClick={() => {
              setHostFilter(undefined);
              setRevealed(undefined);
            }}
          >
            <T>All</T>
          </button>
          {hosts.map((h) => {
            const label = labels.get(h.id) ?? h.name;
            const active = activeFilter === h.id;
            const tone = hostTone(h, online);
            return (
              <button
                key={h.id}
                type="button"
                className={clsx(styles.chip, active && styles.chipActive)}
                aria-pressed={active}
                onClick={() => {
                  setHostFilter(active ? undefined : h.id);
                  setRevealed(undefined);
                }}
              >
                <span className={styles.dot} data-tone={tone} aria-hidden="true" />
                <span className={styles.ellipsis}>{label}</span>
              </button>
            );
          })}
        </div>
      )}

      <PullToRefresh
        className={styles.list}
        disabled={!online || !onRefresh}
        onRefresh={onRefresh}
        onScroll={() => setRevealed(undefined)}
      >
        {!trimmed && (
          <div className={styles.actionsSection}>
            <button
              type="button"
              className={styles.menuAction}
              data-workspace-row=""
              disabled={!online || hosts.length === 0}
              onClick={handleOpenFolder}
            >
              <Icon name="folder-open" size={16} className={styles.menuIcon} />
              <span className={styles.menuLabel}>
                <T>Open…</T>
              </span>
            </button>
            <button type="button" className={styles.menuAction} data-workspace-row="" onClick={onConnections}>
              <Icon name="remote" size={16} className={styles.menuIcon} />
              <span className={styles.menuLabel}>
                <T>Connections…</T>
              </span>
              {connectionsMeta && <span className={styles.menuMeta}>{connectionsMeta}</span>}
              <Icon name="chevron-right" size={14} className={styles.disclosure} />
            </button>
          </div>
        )}

        {[
          { open: true, title: t("Open Projects"), list: openList },
          { open: false, title: t("Recent Projects"), list: recentList },
        ].map(({ open, title, list }) =>
          list.length > 0 ? (
            <section key={String(open)} className={styles.groupSection}>
              <h2 className={styles.section}>{title}</h2>
              {list.map((g) => {
                const w = g.primary;
                const isCurrent = matchesWorkspace(g, current);
                const host = hostById.get(w.hostId);
                const openTarget = g.openTarget ?? (isCurrent ? (current ?? w) : undefined);
                const openHost = openTarget ? hostById.get(openTarget.hostId) : undefined;
                const allowDirect = online && !!host && isPairedDesktop(host);
                const canClose = open && !!onClose && !!openTarget && (isCurrent || (online && !!openHost?.connected));
                return (
                  <ProjectRow
                    key={w.key}
                    workspace={w}
                    multiHost={hosts.length > 1}
                    {...names.row(w)}
                    selected={isCurrent}
                    detail={!online ? t("Offline") : undefined}
                    alternates={g.alternates}
                    onOpenAlternate={onOpen}
                    onOpen={isCurrent && onDismiss ? onDismiss : () => onOpen(w)}
                    onClose={canClose ? () => onClose(openTarget) : undefined}
                    onRemove={isCurrent ? undefined : () => onRemove(w, g.alternates)}
                    onAllow={allowDirect ? () => onAllow(w) : undefined}
                    swipeClose={
                      canClose
                        ? {
                            revealed: revealed === w.key,
                            onReveal: setRevealed,
                            onClose: () => onClose(openTarget),
                          }
                        : undefined
                    }
                  />
                );
              })}
            </section>
          ) : null,
        )}

        {visible.length === 0 && (
          <div className={styles.emptyWrap}>
            {trimmed || activeFilter ? (
              <EmptyState title="No matching projects" />
            ) : (
              <EmptyState title="No recent projects">
                <T>Use Open… above to open a project, or manage Connections…</T>
              </EmptyState>
            )}
          </div>
        )}
      </PullToRefresh>

      {choosingHost && (
        <Sheet title={t("Open Project")} onDismiss={() => setChoosingHost(false)}>
          <div className={styles.hostChooser}>
            {hosts.map((host) => {
              const hostLabel = labels.get(host.id) ?? host.name;
              const status = connection(host, online);
              const tone = hostTone(host, online);
              return (
                <button
                  key={host.id}
                  type="button"
                  className={styles.connectionRow}
                  onClick={() => {
                    setChoosingHost(false);
                    onFolder(host);
                  }}
                >
                  <Icon
                    name={host.transport === "iroh" ? "p2p" : "remote"}
                    size={16}
                    className={styles.connectionGlyph}
                  />
                  <span className={styles.text}>
                    <span className={styles.connectionName}>
                      <bdi>{hostLabel}</bdi>
                    </span>
                    <span className={styles.meta}>
                      <span className={styles.dot} data-tone={tone} aria-hidden="true" />
                      <span className={styles.ellipsis}>{status}</span>
                    </span>
                  </span>
                  <Icon name="chevron-right" size={14} className={styles.disclosure} />
                </button>
              );
            })}
          </div>
        </Sheet>
      )}
    </div>
  );
}

export function WorkspaceHome(props: ProjectsViewProps) {
  return (
    <div className={styles.home}>
      <PhoneBrand />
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
  onRefresh,
  onRename,
  onAllow,
  onForget,
}: {
  host: PhoneHost;
  hosts: readonly PhoneHost[];
  projects: readonly Workspace[];
  onBack: () => void;
  onConnect: (host: PhoneHost) => void;
  onRefresh?: (host: PhoneHost) => void;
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
              {online &&
                (connected ? (
                  onRefresh && (
                    <IconButton icon="refresh" iconSize={16} title="Refresh" onClick={() => onRefresh(host)} />
                  )
                ) : (
                  <Button variant="secondary" onClick={() => onConnect(host)}>
                    <T>Connect</T>
                  </Button>
                ))}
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
