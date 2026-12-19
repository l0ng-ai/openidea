import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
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
  useSheetNav,
  type MenuItem,
} from "@/ui";
import { openLayer } from "@/ui/popupState";
import { ProjectBadge, RemoteKindTag } from "@/workbench/ProjectBadge";
import mobile from "@/workbench/mobile/MobileShell.module.css";
import { hostLabels, isPairedDesktop, type PhoneHost, type Workspace } from "@/platform/phoneWorkspace";
import gate from "./PhoneGate.module.css";
import styles from "./WorkspaceViews.module.css";

interface HomeProps {
  hosts: readonly PhoneHost[];
  workspaces: readonly Workspace[];
  onOpen: (w: Workspace) => void;
  onPin: (w: Workspace) => void;
  onRemove: (w: Workspace) => void;
  onAdd: () => void;
  onConnect: (host: PhoneHost) => void;
  onForget: (host: PhoneHost) => void;
  onRename: (host: PhoneHost, name: string) => void;
  onAllow: (w: Workspace) => void;
  onFolder: (host: PhoneHost) => void;
}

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
      const { label, location } = route(w);
      return { routeLabel: label, location, showPath: (checkouts.get(checkout(w)) ?? 0) > 1 };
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

export function Sheet({ title, onDismiss, children }: { title: string; onDismiss: () => void; children: ReactNode }) {
  return (
    <Dialog
      open
      phoneBottomSheet
      dismissOnBackdrop
      blockWorkbenchShortcuts
      title={title}
      buttons={[{ label: "Close", role: "cancel" }]}
      onClose={onDismiss}
      className={styles.sheet}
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

function Search({
  label,
  query,
  setQuery,
  children,
}: {
  label: string;
  query: string;
  setQuery: (query: string) => void;
  children?: ReactNode;
}) {
  return (
    <div className={styles.find}>
      <SearchField className={styles.search} placeholder={label} aria-label={label} value={query} onChange={setQuery} />
      {children}
    </div>
  );
}

interface RowProps {
  workspace: Workspace;
  routeLabel?: string;
  showPath?: boolean;
  onOpen: () => void;
  onClose?: () => void;
  disabled?: boolean;
  onPin?: () => void;
  onRemove?: () => void;
  onAllow?: () => void;
  selected?: boolean;
  detail?: string;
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

function ProjectButton({
  workspace: w,
  onOpen,
  disabled,
  selected,
  detail,
  location = locationOf(w),
  routeLabel = workspaceLabel(w),
  routeTag,
  showPath = false,
  mode = "home",
  marker,
  id,
}: RowProps & {
  location?: string;
  routeTag?: string;
  mode?: "home" | "host" | "picker";
  marker?: string;
  id?: string;
}) {
  const t = useTx();
  const kind = transportOf(w);
  const viaTransport = badgeVia(w);
  const path = `${location}:${w.displayPath}`;
  const status = w.missing ? t("Unavailable") : detail;
  const branch = mode === "picker" || w.via ? null : w.branch;
  const action = t`Open ${w.name} on ${location}`;
  return (
    <button
      id={id}
      type="button"
      className={clsx(styles.open, mode !== "home" && styles.compact, mode === "host" && styles.nested)}
      data-workspace-row=""
      aria-current={selected ? true : undefined}
      aria-label={[action, w.displayPath, transportName(kind), w.branch, status, marker].filter(Boolean).join(" · ")}
      title={path}
      disabled={disabled || w.missing}
      onClick={onOpen}
    >
      <ProjectBadge name={w.name} path={badgeLocation(w)} viaTransport={viaTransport} className={styles.avatar} />
      <span className={styles.text}>
        <span className={styles.line}>
          {mode === "host" ? (
            <>
              <span className={styles.projectTitle}>
                <span className={styles.projectName} title={w.name}>
                  {w.name}
                </span>
                {w.pinned && <Icon name="pin" size={12} className={styles.pinIcon} />}
              </span>
              {routeTag && (
                <span className={styles.routeTag} title={routeTag}>
                  {viaTransport && (
                    <span className={styles.hopIcon} data-remote-hop="" aria-hidden="true">
                      <Icon name="remote-hop" size={12} />
                    </span>
                  )}
                  <span className={styles.ellipsis}>{routeTag}</span>
                </span>
              )}
            </>
          ) : (
            <span className={styles.projectName} title={w.name}>
              {w.name}
            </span>
          )}
        </span>
        {mode !== "host" && (
          <span className={styles.location} title={routeLabel}>
            {viaTransport && (
              <span className={styles.hopIcon} data-remote-hop="" aria-hidden="true">
                <Icon name="remote-hop" size={12} />
              </span>
            )}
            <span className={styles.ellipsis}>{routeLabel}</span>
          </span>
        )}
        {(branch || status || showPath) && (
          <span className={clsx(styles.meta, styles.projectMeta)}>
            {branch && (
              <span className={styles.branch}>
                <Icon name="branch" size={14} />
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
          {selected && <Icon name="check" size={15} />}
          {marker}
        </span>
      )}
    </button>
  );
}

export function ProjectRow(props: RowProps & { location?: string; nested?: boolean; direct?: boolean }) {
  const {
    workspace: w,
    selected,
    disabled,
    nested,
    direct,
    location = locationOf(w),
    onClose,
    onPin,
    onRemove,
    onAllow,
  } = props;
  const t = useTx();
  const id = useId();
  const routeTag = nested
    ? w.via
      ? (props.routeLabel ?? workspaceLabel(w))
      : direct
        ? t("Direct")
        : t("Local")
    : undefined;
  const items: MenuItem[] = [];
  if (onPin) items.push({ label: w.pinned ? "Unpin" : "Pin", icon: "pin", run: onPin });
  if (onAllow && directCandidate(w)) items.push({ label: t`Connect without ${w.via}`, icon: "p2p", run: onAllow });
  if (onRemove) items.push({ label: "Remove from Recent Projects", icon: "close", danger: true, run: onRemove });
  return (
    <div className={clsx(styles.row, selected && styles.selected)}>
      <ProjectButton {...props} id={id} routeTag={routeTag} mode={nested ? "host" : "home"} />
      {(onClose || items.length > 0) && (
        <div className={styles.rowActions}>
          {onClose && (
            <IconButton
              icon="close"
              title="Close Project"
              aria-describedby={id}
              disabled={disabled}
              onClick={onClose}
            />
          )}
          {items.length > 0 && (
            <WorkspaceActions
              title={t`Actions for ${w.name} on ${location}`}
              icon="more"
              disabled={disabled}
              description={`${location}:${w.displayPath}`}
              items={items}
            />
          )}
        </div>
      )}
    </div>
  );
}

function Back({ onDismiss }: { onDismiss: () => void }) {
  useSheetNav(useMemo(() => ({ back: onDismiss, backLabel: "Back" }), [onDismiss]));
  return null;
}

function HostDetails({
  host,
  projects,
  label,
  onDismiss,
  online,
  actions,
}: {
  host: PhoneHost;
  projects: readonly Workspace[];
  label: string;
  onDismiss: () => void;
  online: boolean;
  actions: HomeProps;
}) {
  const t = useTx();
  const [name, setName] = useState(host.name);
  const names = projectLabels(projects);
  const remotes = [...names.routes.values()].filter((w) => w.via);
  const connected = host.connected && online;
  const status = connection(host, online, true);
  const run = (action: () => void) => {
    onDismiss();
    action();
  };
  return (
    <Dialog
      open
      className={styles.details}
      title={
        <span className={styles.detailTitle}>
          <span className={styles.ellipsis} title={label}>
            {label}
          </span>
          <small>
            {host.host ? t("Server") : t("Desktop")} · {status}
          </small>
        </span>
      }
      aria-label={t`Host details for ${label}`}
      onClose={onDismiss}
    >
      <Back onDismiss={onDismiss} />
      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim() && name.trim() !== host.name) run(() => actions.onRename(host, name.trim()));
        }}
      >
        <label className={styles.field}>
          <T>Display name on this phone</T>
          <Input value={name} onChange={(e) => setName(e.target.value)} autoSelect />
        </label>
        <div className={styles.part}>
          <h2>{connected ? t("Current connection") : t("Saved connection")}</h2>
          <div className={styles.hop}>
            <Icon name="mobile" size={18} />
            <T>This phone</T>
          </div>
          <div className={styles.hop}>
            <Icon name={host.transport === "iroh" ? "p2p" : "remote"} size={18} />
            <span>{label}</span>
            <Transport kind={host.transport} />
            <small>{status}</small>
          </div>
          {remotes.map((w) => (
            <div key={w.key} className={clsx(styles.hop, styles.second)}>
              <Icon name="remote" size={18} />
              <span>{names.route(w).name}</span>
              <Transport kind={transportOf(w)} />
              <small>{w.displayPath}</small>
            </div>
          ))}
          {remotes.length > 0 && (
            <p>
              {connected && host.rttMs !== undefined && <>{t`Latency is measured from this phone to ${label}.`} </>}
              {t`${label} must stay online.`}
            </p>
          )}
        </div>
        <div>
          {remotes.filter(directCandidate).map((w) => (
            <button key={w.key} type="button" className={styles.command} onClick={() => run(() => actions.onAllow(w))}>
              <Icon name="p2p" size={20} />
              <span className={styles.text}>
                {t`Connect without ${label}`}
                <small>{t`Authorize this phone for P2P on ${names.route(w).name}.`}</small>
              </span>
              <Icon name="chevron-right" size={15} />
            </button>
          ))}
          <button type="button" className={styles.command} onClick={() => run(actions.onAdd)}>
            <Icon name="plus" size={20} />
            <T>Add Connection</T>
            <Icon name="chevron-right" size={15} />
          </button>
        </div>
        <div className={styles.part}>
          <button type="button" className={styles.command} onClick={() => run(() => actions.onConnect(host))}>
            <Icon name="folder" size={18} />
            <T>Projects</T>
            <small>{t`${projects.length} saved`}</small>
            <Icon name="chevron-right" size={15} />
          </button>
          <button type="button" className={styles.command} onClick={() => run(() => actions.onFolder(host))}>
            <Icon name="folder-open" size={18} />
            <T>Open Folder</T>
            <Icon name="chevron-right" size={15} />
          </button>
        </div>
        <div className={styles.buttons}>
          <Button variant="ghost" className={styles.forget} onClick={() => actions.onForget(host)}>
            Delete Connection…
          </Button>
          <Button type="submit" variant="primary" disabled={!name.trim() || name.trim() === host.name}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

const INLINE_PROJECT_LIMIT = 5;

function HostGroup({
  host,
  labels,
  projects,
  allProjects,
  query,
  stuck,
  listRef,
  onAnchorScroll,
  onSyncStuck,
  lastUsed,
  online,
  revealed,
  onReveal,
  actions,
}: {
  host: PhoneHost;
  labels: ReadonlyMap<string, string>;
  projects: readonly Workspace[];
  allProjects: readonly Workspace[];
  query: string;
  stuck: boolean;
  listRef: RefObject<HTMLDivElement | null>;
  onAnchorScroll: (top: number) => void;
  onSyncStuck: () => void;
  lastUsed: boolean;
  online: boolean;
  revealed: boolean;
  onReveal: (id?: string) => void;
  actions: HomeProps;
}) {
  const t = useTx();
  const [details, setDetails] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [searchFold, setSearchFold] = useState<{ query: string; collapsed: boolean }>();
  const [showAll, setShowAll] = useState(false);
  const itemRef = useRef<HTMLDivElement>(null);
  const pendingScrollTop = useRef<number | null>(null);
  const slider = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const searching = query.length > 0;
  const label = labels.get(host.id)!;
  const names = useMemo(() => projectLabels(allProjects, labels), [allProjects, labels]);
  const status = connection(host, online);
  const tone = !online || !host.connected ? "neutral" : host.relayed ? "warning" : "success";
  const hasProjects = projects.length > 0;
  const isCollapsed = searching ? (searchFold?.query === query ? searchFold.collapsed : false) : collapsed;
  const expanded = hasProjects && !isCollapsed;
  const ordered = useMemo(
    () => [...projects].sort((a, b) => Number(b.pinned) - Number(a.pinned) || Number(b.open) - Number(a.open)),
    [projects],
  );
  const priority = ordered.filter((w) => w.pinned || w.open).length;
  const limit = Math.max(INLINE_PROJECT_LIMIT, priority);
  const shown = searching || showAll || ordered.length <= limit ? ordered : ordered.slice(0, limit);
  const remaining = ordered.length - shown.length;
  const allowDirect = online && isPairedDesktop(host);

  useLayoutEffect(() => {
    if (!expanded && pendingScrollTop.current !== null) {
      onAnchorScroll(pendingScrollTop.current);
      pendingScrollTop.current = null;
    }
    onSyncStuck();
  }, [expanded, shown.length, onAnchorScroll, onSyncStuck]);

  const toggle = () => {
    const nextCollapsed = !isCollapsed;
    const list = listRef.current;
    if (nextCollapsed && list && itemRef.current) {
      const delta = itemRef.current.getBoundingClientRect().top - list.getBoundingClientRect().top;
      if (delta < 0) {
        pendingScrollTop.current = Math.max(0, list.scrollTop + delta);
      }
    }
    if (searching) setSearchFold({ query, collapsed: nextCollapsed });
    else setCollapsed(nextCollapsed);
  };

  useEffect(() => {
    const row = slider.current;
    if (!revealed || !row) return;
    const close = () => onReveal();
    const outside = (event: Event) => {
      if (event.target instanceof Node && !row.contains(event.target)) close();
    };
    const layer = openLayer(() => row, close, close);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      layer.release();
      row.scrollLeft = 0;
    };
  }, [revealed, onReveal]);
  const hostAction = hasProjects
    ? expanded
      ? t`Collapse projects on ${label}`
      : t`Expand projects on ${label}`
    : host.connected && online
      ? t`Projects on ${label}`
      : t`Connect to ${label}`;
  return (
    <div ref={itemRef} className={styles.hostItem} data-host-sticky={expanded ? host.id : undefined}>
      <div className={styles.stickySentinel} aria-hidden="true" />
      <div
        ref={slider}
        className={clsx(styles.group, expanded && styles.stickyHost)}
        data-stuck={expanded && stuck ? "" : undefined}
        data-revealed={revealed || undefined}
        onScroll={(e) => {
          const open = e.currentTarget.scrollLeft > 0;
          if (open !== revealed) onReveal(open ? host.id : undefined);
        }}
      >
        <div className={styles.row}>
          <button
            ref={trigger}
            type="button"
            className={styles.host}
            data-workspace-row=""
            aria-expanded={hasProjects ? expanded : undefined}
            aria-label={hostAction}
            onClick={() => (revealed ? onReveal() : hasProjects ? toggle() : actions.onConnect(host))}
          >
            {hasProjects && (
              <span className={styles.toggle} aria-hidden="true">
                <Icon
                  name="chevron-right"
                  size={16}
                  className={clsx(styles.chevron, expanded && styles.chevronExpanded)}
                />
              </span>
            )}
            <span className={styles.text}>
              <span className={styles.line}>
                <span className={clsx(styles.ellipsis, label !== host.name && styles.suffixed)} title={label}>
                  <bdi>{label}</bdi>
                </span>
              </span>
              <span className={styles.meta}>
                <span aria-hidden="true">
                  <Badge dot tone={tone}>
                    {status}
                  </Badge>
                </span>
                <span className={styles.ellipsis}>
                  {[transportName(host.transport), status, lastUsed && t("Last used")].filter(Boolean).join(" · ")}
                </span>
              </span>
            </span>
            {hasProjects ? (
              <span className={styles.count} aria-hidden="true">
                {projects.length}
              </span>
            ) : (
              <Icon name="chevron-right" size={16} className={styles.disclosure} />
            )}
          </button>
          <IconButton
            className={styles.moreButton}
            icon="more"
            iconSize={18}
            title={t`Host details for ${label}`}
            aria-haspopup="dialog"
            onClick={() => setDetails(true)}
          />
        </div>
        <button
          type="button"
          className={styles.deleteConnection}
          aria-label={t`Delete connection to ${label}`}
          aria-haspopup="dialog"
          aria-hidden={!revealed}
          disabled={!revealed}
          onClick={() => {
            trigger.current?.focus({ preventScroll: true });
            actions.onForget(host);
          }}
        >
          <T>Delete</T>
        </button>
      </div>
      {expanded && (
        <div className={styles.children}>
          {shown.map((w) => (
            <ProjectRow
              key={w.key}
              workspace={w}
              nested
              direct={host.host}
              {...names.row(w)}
              onOpen={() => actions.onOpen(w)}
              onPin={() => actions.onPin(w)}
              onRemove={() => actions.onRemove(w)}
              onAllow={allowDirect ? () => actions.onAllow(w) : undefined}
            />
          ))}
          {remaining > 0 && (
            <Button variant="ghost" className={styles.moreProjects} onClick={() => setShowAll(true)}>
              {t`Show ${remaining} more`}
            </Button>
          )}
        </div>
      )}
      {details && (
        <HostDetails
          host={host}
          label={label}
          projects={allProjects}
          online={online}
          actions={actions}
          onDismiss={() => setDetails(false)}
        />
      )}
    </div>
  );
}

function Hosts(actions: HomeProps) {
  const { hosts, workspaces } = actions;
  const t = useTx();
  const [query, setQuery] = useState("");
  const [servers, setServers] = useState<boolean>();
  const [revealed, setRevealed] = useState<string>();
  const [stuckId, setStuckId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const syncStuck = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const listTop = list.getBoundingClientRect().top;
    let next: string | null = null;
    for (const item of list.querySelectorAll<HTMLElement>("[data-host-sticky]")) {
      const sentinel = item.firstElementChild as HTMLElement | null;
      const top = sentinel ? sentinel.getBoundingClientRect().top : item.getBoundingClientRect().top;
      const bottom = item.getBoundingClientRect().bottom;
      if (top < listTop - 0.5 && bottom > listTop + 0.5) {
        next = item.dataset.hostSticky ?? null;
        break;
      }
    }
    setStuckId((prev) => (prev === next ? prev : next));
  }, []);
  const anchorScroll = useCallback((top: number) => {
    if (listRef.current) listRef.current.scrollTop = top;
  }, []);
  const online = useOnline();
  const labels = hostLabels(hosts);
  const projectNames = useMemo(() => projectLabels(workspaces, labels), [workspaces, labels]);
  const groups = [
    { server: false, label: t("Paired Computers") },
    { server: true, label: t("Direct Connections") },
  ];
  const hasDesktops = hosts.some((h) => !h.host);
  const hasServers = hosts.some((h) => h.host);
  const showSearch = hosts.length > 2 || workspaces.length > 4 || query.length > 0;
  const showFilter = showSearch && hasDesktops && hasServers;
  const trimmed = query.trim().toLowerCase();
  const searching = trimmed.length > 0;
  const visible = hosts.flatMap((h) => {
    if (showFilter && servers !== undefined && h.host !== servers) return [];
    const allProjects = workspaces.filter((w) => w.hostId === h.id);
    const hostMatches = !searching || labels.get(h.id)!.toLowerCase().includes(trimmed);
    const matchingProjects = hostMatches ? allProjects : allProjects.filter((w) => projectNames.matches(w, query));
    if (!hostMatches && !matchingProjects.length) return [];
    return [{ host: h, allProjects, projects: matchingProjects }];
  });
  return (
    <div className={styles.page} onKeyDown={navigateRows}>
      {showSearch && (
        <Search label="Search projects or hosts" query={query} setQuery={setQuery}>
          {showFilter && (
            <WorkspaceActions
              title={t("Filter hosts")}
              icon="filter"
              pressed={servers !== undefined}
              items={[{ server: undefined, label: t("All Hosts") }, ...groups].map(({ server, label }) => ({
                label,
                checked: servers === server,
                run: () => setServers(server),
              }))}
            />
          )}
        </Search>
      )}
      <div
        ref={listRef}
        className={styles.list}
        onScroll={() => {
          setRevealed(undefined);
          syncStuck();
        }}
      >
        {groups.map(({ server, label }) => {
          const group = visible.filter((item) => item.host.host === server);
          return (
            group.length > 0 && (
              <section key={label} className={styles.hostSection}>
                <h2 className={styles.section}>{label}</h2>
                {group.map(({ host, allProjects, projects }) => (
                  <HostGroup
                    key={host.id}
                    labels={labels}
                    host={host}
                    projects={projects}
                    allProjects={allProjects}
                    query={trimmed}
                    stuck={stuckId === host.id}
                    listRef={listRef}
                    onAnchorScroll={anchorScroll}
                    onSyncStuck={syncStuck}
                    lastUsed={!workspaces.length && host === hosts.find((h) => !h.host)}
                    online={online}
                    revealed={revealed === host.id}
                    onReveal={setRevealed}
                    actions={actions}
                  />
                ))}
              </section>
            )
          );
        })}
        {!visible.length && <EmptyState title="No matching connections" />}
      </div>
    </div>
  );
}

export function WorkspaceHome(props: HomeProps) {
  const { onAdd } = props;
  return (
    <div className={styles.home}>
      <header className={clsx(mobile.appBar, styles.brand)}>
        <h1 className={gate.wordmark}>
          <Icon name="openidea-mark" size={22} />
          <T>Connections</T>
        </h1>
        <IconButton className={styles.addButton} icon="plus" iconSize={20} title="Add Connection" onClick={onAdd} />
      </header>
      <main className={clsx(mobile.pages, styles.island)}>
        <Hosts {...props} />
      </main>
    </div>
  );
}

export function WorkspacePicker({
  workspaces,
  current,
  previous,
  onSelect,
  onHome,
  onCloseProject,
  onDismiss,
}: {
  workspaces: readonly Workspace[];
  current: Workspace;
  previous?: Workspace;
  onSelect: (w: Workspace) => void;
  onHome: () => void;
  onCloseProject: () => void;
  onDismiss: () => void;
}) {
  const t = useTx();
  const [query, setQuery] = useState("");
  const online = useOnline();
  const ordered = new Map<string, Workspace>();
  if (previous) ordered.set(previous.key, workspaces.find((w) => w.key === previous.key) ?? previous);
  ordered.set(current.key, current);
  for (const workspace of workspaces) if (!ordered.has(workspace.key)) ordered.set(workspace.key, workspace);
  const projects = [...ordered.values()];
  const labels = hostLabels(projects.map((w) => ({ id: w.hostId, name: w.via ?? w.hostName })));
  const names = projectLabels(projects, labels);
  const visible = projects.filter((w) => names.matches(w, query));
  return (
    <Sheet title={t("Switch Project")} onDismiss={onDismiss}>
      <div className={styles.picker} onKeyDown={navigateRows}>
        <Search label="Search projects" query={query} setQuery={setQuery} />
        {[true, false].map((open) => {
          const group = visible.filter((w) => (w.key === current.key || w.open) === open);
          return (
            group.length > 0 && (
              <section key={String(open)}>
                <h2 className={styles.section}>{open ? t("Open Projects") : t("Recent Projects")}</h2>
                {group.map((w) => {
                  const selected = w.key === current.key;
                  return (
                    <div className={clsx(styles.row, selected && styles.selected)} key={w.key}>
                      <ProjectButton
                        workspace={w}
                        {...names.row(w)}
                        mode="picker"
                        selected={selected}
                        marker={selected ? t("Current") : w.key === previous?.key ? t("Previous Project") : undefined}
                        detail={!online ? t("Offline") : w.hostId !== current.hostId ? saved(w.synced) : undefined}
                        onOpen={selected ? onDismiss : () => onSelect(w)}
                      />
                    </div>
                  );
                })}
              </section>
            )
          );
        })}
        {!visible.length && <EmptyState title="No matching projects" />}
        <div className={styles.commands}>
          <button className={styles.command} type="button" onClick={onHome}>
            <Icon name="remote" size={18} />
            <T>Connections</T>
            <Icon name="chevron-right" size={15} />
          </button>
          <button className={styles.command} type="button" onClick={onCloseProject}>
            <Icon name="close" size={18} />
            <T>Close Project…</T>
          </button>
        </div>
      </div>
    </Sheet>
  );
}
