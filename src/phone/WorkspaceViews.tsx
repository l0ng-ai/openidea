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
  useSheetNav,
  type MenuItem,
} from "@/ui";
import { ProjectBadge, RemoteKindTag } from "@/workbench/ProjectBadge";
import mobile from "@/workbench/mobile/MobileShell.module.css";
import type { PhoneHost, Workspace } from "@/platform/phoneWorkspace";
import gate from "./PhoneGate.module.css";
import styles from "./WorkspaceViews.module.css";

type HomeTab = "workspaces" | "inbox" | "hosts";

interface HomeProps {
  hosts: readonly PhoneHost[];
  workspaces: readonly Workspace[];
  resume?: Workspace;
  onOpen: (w: Workspace, target?: "pending") => void;
  onPin: (w: Workspace) => void;
  onRemove: (w: Workspace) => void;
  onAdd: () => void;
  onConnect: (host: PhoneHost) => void;
  onForget: (host: PhoneHost) => void;
  onRename: (host: PhoneHost, name: string) => void;
  onAlerts: (host: PhoneHost) => void;
  onAllow: (w: Workspace) => void;
  onFolder: (host: PhoneHost) => void;
  initialTab?: HomeTab;
  inbox: ReactNode;
  pending: (key?: string) => number;
  onBack?: () => void;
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

/** Compute the suffix before filtering, so narrowing a search never changes a peer's label. */
export function hostLabels(hosts: readonly Pick<PhoneHost, "name" | "id">[]) {
  const names = new Map(hosts.map((h) => [h.id, h.name]));
  const labels = new Map<string, string>();
  for (const [id, name] of names) {
    const others = [...names].filter(([key, label]) => key !== id && label === name);
    const short = id.slice(0, 8);
    const suffix = !others.some(([key]) => key.startsWith(short))
      ? short
      : others.every(([key]) => !key.endsWith(id.slice(-8)))
        ? `…${id.slice(-8)}`
        : id;
    labels.set(id, others.length ? `${name} · ${suffix}` : name);
  }
  return labels;
}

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

export function Sheet({
  title,
  onDismiss,
  children,
  footer,
}: {
  title: string;
  onDismiss: () => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <Dialog
      open
      phoneBottomSheet
      dismissOnBackdrop
      blockWorkbenchShortcuts
      title={title}
      buttons={[{ label: "Close", role: "cancel" }]}
      footer={footer}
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
  pending?: number;
  onPending?: () => void;
  onPin?: () => void;
  onRemove?: () => void;
  onAllow?: () => void;
  selected?: boolean;
  resume?: boolean;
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

function ProjectButton({
  workspace: w,
  onOpen,
  disabled,
  selected,
  resume,
  detail,
  pending,
  location = locationOf(w),
  routeLabel = workspaceLabel(w),
  showPath = false,
  mode = "home",
  marker,
  id,
}: RowProps & { location?: string; mode?: "home" | "host" | "picker"; marker?: string; id?: string }) {
  const t = useTx();
  const kind = transportOf(w);
  const path = `${location}:${w.displayPath}`;
  const status = w.missing ? t("Unavailable") : detail;
  const branch = mode === "picker" || w.via ? null : w.branch;
  const action = resume ? t`Resume ${w.name} on ${location}` : t`Open ${w.name} on ${location}`;
  return (
    <button
      id={id}
      type="button"
      className={clsx(styles.open, mode !== "home" && styles.compact, mode === "host" && styles.nested)}
      data-workspace-row=""
      aria-current={selected && !resume ? true : undefined}
      aria-label={[action, w.displayPath, transportName(kind), w.branch, status, marker].filter(Boolean).join(" · ")}
      title={path}
      disabled={disabled || w.missing}
      onClick={onOpen}
    >
      <ProjectBadge name={w.name} path={badgeLocation(w)} className={mode === "home" ? styles.avatar : undefined} />
      <span className={styles.text}>
        <span className={styles.line}>
          <span className={styles.projectName} title={w.name}>
            {w.name}
          </span>
          {mode === "host" && !!pending && (
            <Badge dot tone="warning">
              {t("Needs Input")}
            </Badge>
          )}
        </span>
        {(mode !== "host" || w.via) && (
          <span className={styles.location} title={routeLabel}>
            <Icon name={kind === "iroh" ? "p2p" : "remote"} size={13} />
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

function Pending({
  pending = 0,
  onPending,
  disabled,
  rowId,
}: Pick<RowProps, "pending" | "onPending" | "disabled"> & { rowId: string }) {
  if (!pending) return null;
  const label = pending === 1 ? tx("1 needs you") : tx`${pending} need you`;
  return onPending ? (
    <button type="button" className={styles.pending} aria-describedby={rowId} onClick={onPending} disabled={disabled}>
      {label}
    </button>
  ) : (
    <span className={styles.marker}>{label}</span>
  );
}

export function ProjectRow(props: RowProps & { location?: string; nested?: boolean }) {
  const {
    workspace: w,
    selected,
    disabled,
    resume,
    pending,
    nested,
    location = locationOf(w),
    onClose,
    onPin,
    onRemove,
    onAllow,
  } = props;
  const t = useTx();
  const id = useId();
  const items: MenuItem[] = [];
  if (onPin) items.push({ label: w.pinned ? "Unpin" : "Pin", icon: "pin", run: onPin });
  if (onAllow && directCandidate(w)) items.push({ label: t`Connect without ${w.via}`, icon: "p2p", run: onAllow });
  if (onRemove) items.push({ label: "Remove from Recent Projects", icon: "close", danger: true, run: onRemove });
  return (
    <div className={clsx(styles.row, selected && styles.selected)}>
      <ProjectButton {...props} id={id} mode={nested ? "host" : "home"} />
      {(resume || !!pending) && (
        <div className={styles.shortcuts}>
          {resume && (
            <Button
              variant="primary"
              className={styles.resume}
              aria-describedby={id}
              disabled={disabled || w.missing}
              onClick={props.onOpen}
            >
              Resume
            </Button>
          )}
          <Pending {...props} rowId={id} disabled={disabled || w.missing} />
        </div>
      )}
      {(onClose || items.length > 0) && (
        <div className={styles.shortcuts}>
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

function Workspaces(props: HomeProps & { showHosts: () => void }) {
  const { hosts, workspaces, resume, onFolder, onOpen, onPin, onRemove, onAllow, pending, showHosts } = props;
  const t = useTx();
  const online = useOnline();
  const [query, setQuery] = useState("");
  const labels = hostLabels(hosts);
  const names = projectLabels(workspaces, labels);
  const found = (w: Workspace) => names.matches(w, query);
  const last = resume && found(resume) ? resume : undefined;
  const rest = workspaces.filter((w) => w.key !== resume?.key && found(w));
  const pinned = rest.filter((w) => w.pinned);
  const recent = rest.filter((w) => !w.pinned);
  const row = (w: Workspace) => {
    const connected = hosts.find((h) => h.id === w.hostId)?.connected;
    return (
      <ProjectRow
        key={w.key}
        workspace={w}
        {...names.row(w)}
        resume={w === last}
        selected={w === last}
        detail={!online ? t("Offline") : connected || w === last ? undefined : saved(w.synced)}
        onOpen={() => onOpen(w)}
        onPin={() => onPin(w)}
        onRemove={() => onRemove(w)}
        onAllow={w.via ? () => onAllow(w) : undefined}
        pending={pending(w.key)}
        onPending={() => onOpen(w, "pending")}
      />
    );
  };
  return (
    <div className={styles.page} onKeyDown={navigateRows}>
      <Search query={query} setQuery={setQuery} label="Search projects or hosts">
        {hosts.length === 1 ? (
          <IconButton icon="folder-open" iconSize={19} title="Open Folder" onClick={() => onFolder(hosts[0]!)} />
        ) : (
          hosts.length > 1 && (
            <WorkspaceActions
              icon="folder-open"
              title={t("Open Folder")}
              items={hosts.map((h) => ({
                id: h.id,
                icon: "remote",
                label: labels.get(h.id)!,
                verbatim: true,
                run: () => onFolder(h),
              }))}
            />
          )
        )}
      </Search>
      <div className={styles.list}>
        {last && (
          <>
            <h2 className={styles.section}>
              <T>Last Workspace</T>
              <span className={styles.age}>{saved(last.synced)}</span>
            </h2>
            {row(last)}
          </>
        )}
        {pinned.length > 0 && (
          <>
            <h2 className={styles.section}>
              <Icon name="pin" size={15} />
              <T>Pinned</T>
              <span>{pinned.length}</span>
            </h2>
            {pinned.map(row)}
          </>
        )}
        {recent.length > 0 && (
          <>
            <h2 className={styles.section}>
              <T>Recent Projects</T>
              <span>{recent.length}</span>
            </h2>
            {recent.map(row)}
          </>
        )}
        {!last && !rest.length && (
          <EmptyState
            title={query ? "No matching projects" : "No recent projects"}
            actions={!query && hosts.length > 0 && <Button onClick={showHosts}>Hosts</Button>}
          />
        )}
      </div>
      <footer className={styles.status}>
        <Icon name="history" size={15} />
        <span>
          <T>Saved on this phone</T> · {hosts.length === 1 ? t("1 host") : t`${hosts.length} hosts`}
        </span>
      </footer>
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
          <button type="button" className={styles.command} onClick={() => run(() => actions.onAlerts(host))}>
            <Icon name="bell" size={18} />
            <T>Notifications</T>
            <Icon name="chevron-right" size={15} />
          </button>
        </div>
        <div className={styles.buttons}>
          <Button className={styles.forget} onClick={() => actions.onForget(host)}>
            Forget on This Phone…
          </Button>
          <Button type="submit" variant="primary" disabled={!name.trim() || name.trim() === host.name}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function HostGroup({
  host,
  labels,
  query,
  projects,
  lastUsed,
  online,
  actions,
}: {
  host: PhoneHost;
  labels: ReadonlyMap<string, string>;
  query: string;
  projects: readonly Workspace[];
  lastUsed: boolean;
  online: boolean;
  actions: HomeProps;
}) {
  const t = useTx();
  const [disclosure, setDisclosure] = useState<{ query: string; open: boolean }>();
  const [details, setDetails] = useState(false);
  const hostId = useId();
  const groupId = useId();
  const label = labels.get(host.id)!;
  const names = projectLabels(projects, labels);
  const visible = projects.filter((w) => names.matches(w, query));
  const open = disclosure?.query === query ? disclosure.open : !!host.connected || (!!query && visible.length > 0);
  const status = connection(host, online);
  const tone = !online || !host.connected ? "neutral" : host.relayed ? "warning" : "success";
  return (
    <div className={styles.group}>
      <div className={styles.row}>
        <button
          type="button"
          className={styles.host}
          data-workspace-row=""
          id={hostId}
          aria-expanded={open}
          aria-controls={open ? groupId : undefined}
          onClick={() => setDisclosure({ query, open: !open })}
        >
          <Icon name={open ? "chevron-down" : "chevron-right"} size={15} />
          <span className={styles.text}>
            <span className={styles.line}>
              <span className={styles.ellipsis} title={label}>
                {label}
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
        </button>
        <Button className={styles.connect} aria-describedby={hostId} onClick={() => actions.onConnect(host)}>
          {host.connected && online ? t("Projects") : t("Connect")}
        </Button>
        <IconButton
          icon="more"
          iconSize={19}
          title={t`Host details for ${label}`}
          aria-haspopup="dialog"
          onClick={() => setDetails(true)}
        />
      </div>
      {open && (
        <div id={groupId} className={styles.children}>
          {visible.map((w) => (
            <ProjectRow
              key={w.key}
              workspace={w}
              nested
              {...names.row(w)}
              pending={actions.pending(w.key)}
              onOpen={() => actions.onOpen(w)}
              onPending={() => actions.onOpen(w, "pending")}
            />
          ))}
          {!visible.length && (
            <Button variant="ghost" icon="folder-open" onClick={() => actions.onFolder(host)}>
              Open Folder
            </Button>
          )}
        </div>
      )}
      {details && (
        <HostDetails
          host={host}
          label={label}
          projects={projects}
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
  const online = useOnline();
  const labels = hostLabels(hosts);
  const latest = Math.max(0, ...hosts.map((h) => h.synced ?? 0));
  const groups = [
    { server: false, label: t("Paired Computers") },
    { server: true, label: t("Direct Connections") },
  ];
  const visible = hosts.filter(
    (h) =>
      (servers === undefined || h.host === servers) &&
      (labels.get(h.id)!.toLowerCase().includes(query.trim().toLowerCase()) ||
        workspaces.some((w) => w.hostId === h.id && matches(w, query, locationOf(w, labels)))),
  );
  return (
    <div className={styles.page} onKeyDown={navigateRows}>
      <Search label="Search hosts or projects" query={query} setQuery={setQuery}>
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
      </Search>
      <div className={styles.list}>
        {groups.map(({ server, label }) => {
          const group = visible.filter((h) => h.host === server);
          return (
            group.length > 0 && (
              <section key={label}>
                <h2 className={styles.section}>{label}</h2>
                {group.map((host) => (
                  <HostGroup
                    key={host.id}
                    labels={labels}
                    host={host}
                    projects={workspaces.filter((w) => w.hostId === host.id)}
                    query={query.trim()}
                    lastUsed={!workspaces.length && host === hosts.find((h) => !h.host)}
                    online={online}
                    actions={actions}
                  />
                ))}
              </section>
            )
          );
        })}
        {!visible.length && <EmptyState title="No matching hosts" />}
      </div>
      <footer className={styles.status}>
        <Icon name="history" size={15} />
        {latest ? t`Last synced ${formatTimestamp(latest)}` : t("Saved on this phone")}
      </footer>
    </div>
  );
}

function HomeNav({ tab, count, onSelect }: { tab?: HomeTab; count: number; onSelect: (tab: HomeTab) => void }) {
  const t = useTx();
  const inboxLabel = count === 1 ? t("Inbox, 1 needs input") : count ? t`Inbox, ${count} need input` : t("Inbox");
  const tabs = [
    { id: "workspaces", icon: "toolwindow-project", label: t("Workspaces") },
    { id: "inbox", icon: "toolwindow-notifications", label: t("Inbox") },
    { id: "hosts", icon: "remote", label: t("Hosts") },
  ] as const;
  return (
    <nav className={clsx(mobile.tabBar, styles.nav)} aria-label="OpenIDEA">
      {tabs.map(({ id, icon, label }) => (
        <button
          key={id}
          type="button"
          className={mobile.tab}
          title={label}
          aria-current={id === tab ? "page" : undefined}
          aria-label={id === "inbox" ? inboxLabel : label}
          onClick={() => onSelect(id)}
        >
          <span className={mobile.tabIcon}>
            <Icon name={icon} size={22} />
            {id === "inbox" && count > 0 && <span className={mobile.badge}>{count}</span>}
          </span>
          <span className={mobile.tabLabel}>{label}</span>
        </button>
      ))}
    </nav>
  );
}

export function WorkspaceHome(props: HomeProps) {
  const { hosts, workspaces, resume, initialTab, inbox, onBack, onAdd, pending } = props;
  const [tab, setTab] = useState<HomeTab>(
    initialTab ?? (!resume && !workspaces.length && hosts.length ? "hosts" : "workspaces"),
  );
  return (
    <div className={styles.home}>
      <header className={clsx(mobile.appBar, styles.brand)}>
        {onBack && <IconButton icon="chevron-left" title="Back to Project" iconSize={19} onClick={onBack} />}
        <h1 className={gate.wordmark}>
          <Icon name="openidea-mark" size={24} />
          OpenIDEA
        </h1>
        <Button variant="ghost" icon="plus" onClick={onAdd}>
          Add Connection
        </Button>
      </header>
      <main className={clsx(mobile.pages, styles.island)}>
        {tab === "workspaces" && <Workspaces {...props} showHosts={() => setTab("hosts")} />}
        {tab === "hosts" && <Hosts {...props} />}
        {tab === "inbox" && inbox}
      </main>
      <HomeNav tab={tab} count={pending()} onSelect={setTab} />
    </div>
  );
}

export function WorkspacePicker({
  workspaces,
  current,
  previous,
  inboxCount = 0,
  onSelect,
  onHome,
  onCloseProject,
  onDismiss,
}: {
  workspaces: readonly Workspace[];
  current: Workspace;
  previous?: Workspace;
  inboxCount?: number;
  onSelect: (w: Workspace) => void;
  onHome: (tab: HomeTab) => void;
  onCloseProject: () => void;
  onDismiss: () => void;
}) {
  const t = useTx();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<string>();
  const online = useOnline();
  const ordered = new Map<string, Workspace>();
  if (previous) ordered.set(previous.key, workspaces.find((w) => w.key === previous.key) ?? previous);
  ordered.set(current.key, current);
  for (const workspace of workspaces) if (!ordered.has(workspace.key)) ordered.set(workspace.key, workspace);
  const projects = [...ordered.values()];
  const labels = hostLabels(projects.map((w) => ({ id: w.hostId, name: w.via ?? w.hostName })));
  const names = projectLabels(projects, labels);
  const selectedHost = filter ? names.routes.get(filter) : undefined;
  const visible = projects.filter((w) => (!selectedHost || filter === destination(w)) && names.matches(w, query));
  return (
    <Sheet title={t("Switch Project")} onDismiss={onDismiss} footer={<HomeNav count={inboxCount} onSelect={onHome} />}>
      <div className={styles.picker} onKeyDown={navigateRows}>
        <Search label="Search projects" query={query} setQuery={setQuery}>
          <WorkspaceActions
            title={t("Filter hosts")}
            value={selectedHost ? names.route(selectedHost).label : t("All Hosts")}
            items={[
              { label: "All Hosts", checked: !selectedHost, run: () => setFilter(undefined) },
              ...[...names.routes].map(([id, workspace]) => ({
                id,
                label: names.route(workspace).label,
                icon: transportOf(workspace) === "iroh" ? "p2p" : "remote",
                hint: names.route(workspace).location,
                verbatim: true,
                checked: filter === id,
                run: () => setFilter(id),
              })),
            ]}
          />
        </Search>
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
          <button className={styles.command} type="button" onClick={onCloseProject}>
            <Icon name="close" size={18} />
            <T>Close Project…</T>
          </button>
        </div>
      </div>
    </Sheet>
  );
}
