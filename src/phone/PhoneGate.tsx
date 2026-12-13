/**
 * The phone's first screens: pairing with a desktop, connecting to it (or to a host the desktop
 * let the phone reach directly) and choosing one of its projects. The workbench takes over once
 * a project is open.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { listen } from "@tauri-apps/api/event";
import { executeAction } from "@/platform/actions";
import { groupProjects } from "@/platform/projectList";
import { call, commands, type ProjectInfo, type RecentProject } from "@/platform/ipc";
import { tx, useTx } from "@/platform/i18n";
import { localGlobalSettings, parseRemoteLocation, targetName } from "@/platform/remote";
import { Button, Icon, IconButton, Input, T } from "@/ui";
import { MessagesHost } from "@/workbench/messages";
import { Spinner } from "@/ui/Spinner";
import {
  allowHost,
  phoneConnect,
  phoneForget,
  phoneError,
  phoneHostConnect,
  phoneHostForget,
  phonePair,
  phoneStatus,
  routeToDesktop,
  reloadPhoneSession,
  takePhoneReconnect,
  type PhoneStatus,
  type PairedDesktop,
  type PhoneSession,
} from "./route";
import { CameraDenied, cancelScan, scanPairingCode } from "./scan";
import {
  directPhoneProject,
  phoneHostLabel,
  registerPhoneHostOpener,
  rememberPhoneHostLabel,
  forgetPhoneProject,
  lastPhoneProject,
  onPhoneProjectsChanged,
  openPhoneProject,
} from "./project";
import styles from "./PhoneGate.module.css";

type Screen =
  | { kind: "loading" }
  | { kind: "connections"; error?: string }
  | { kind: "pair"; error?: string; back?: () => void }
  | { kind: "connecting"; desktop: string }
  | { kind: "offline"; desktop: string; host: boolean; error: string; path?: string }
  | { kind: "projects"; session: PhoneSession; error?: string };

export function PhoneGate({
  visible,
  onPicking,
  onOpened,
}: {
  visible: boolean;
  onPicking: () => void;
  onOpened: (project: ProjectInfo) => Promise<void>;
}) {
  const showing = useRef(visible);
  showing.current = visible;
  const [screen, setScreen] = useState<Screen>({ kind: "loading" });
  // The paired desktops, the one used last first.
  const [desktops, setDesktops] = useState<PairedDesktop[]>([]);
  const desktopsNow = useRef(desktops);
  desktopsNow.current = desktops;
  const label = (name: string, host: boolean) =>
    host ? phoneHostLabel(name) : (desktopsNow.current.find((d) => d.id === name)?.name ?? name);
  const [hosts, setHosts] = useState<string[]>([]);
  // What a dropped connection reconnects to: the desktop, or a host by name.
  const last = useRef<{ host: boolean; name: string; path?: string } | null>(null);
  const attempt = useRef(0);

  const reach = async (name: string, host: boolean, path?: string): Promise<boolean> => {
    const id = ++attempt.current;
    last.current = { host, name, path };
    onPicking();
    setScreen({ kind: "connecting", desktop: label(name, host) });
    let session: PhoneSession;
    try {
      session = await (host ? phoneHostConnect(name) : phoneConnect(name));
    } catch (e) {
      if (attempt.current !== id) return false;
      setScreen({ kind: "offline", desktop: name, host, path, error: phoneError(e) });
      return false;
    }
    if (attempt.current !== id) return false;
    routeToDesktop(session);
    if (!host) refreshDesktops();
    if (path) {
      try {
        const project = await openPhoneProject(path);
        if (attempt.current !== id) return false;
        await onOpened(project);
      } catch (e) {
        if (attempt.current !== id) return false;
        forgetPhoneProject();
        setScreen({ kind: "projects", session, error: phoneError(e) });
        return false;
      }
    }
    last.current = { host, name };
    setScreen({ kind: "projects", session });
    return true;
  };
  useEffect(() => registerPhoneHostOpener(hosts, (host, path) => reach(host, true, path)));
  const connect = (desktop: string) => reach(desktop, false);
  const rememberHost = (name: string) => setHosts((saved) => (saved.includes(name) ? saved : [...saved, name]));
  const refreshDesktops = () => void phoneStatus().then((s) => setDesktops(s.desktops));

  const showConnections = () => {
    last.current = null;
    forgetPhoneProject();
    setScreen({ kind: "connections" });
  };
  const updateHistory = (status: PhoneStatus) => {
    setDesktops(status.desktops);
    desktopsNow.current = status.desktops;
    setHosts(status.hosts);
  };
  const chooseConnection = (status: PhoneStatus, error?: string) => {
    updateHistory(status);
    last.current = null;
    forgetPhoneProject();
    setScreen(status.desktops.length || status.hosts.length ? { kind: "connections", error } : { kind: "pair", error });
  };

  useEffect(() => {
    let live = true;
    void phoneStatus().then((status) => {
      if (!live) return;
      const reconnect = takePhoneReconnect(status);
      const path = lastPhoneProject();
      if (reconnect && path) {
        updateHistory(status);
        void reach(reconnect.name, reconnect.host, path);
      } else chooseConnection(status);
    });
    const off = listen("phone://disconnected", () => {
      if (live && !showing.current) {
        reloadPhoneSession();
        return;
      }
      const target = last.current;
      if (live && target) reach(target.name, target.host, target.path);
    });
    return () => {
      live = false;
      void off.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const forget = async (name: string, host: boolean) => {
    last.current = null;
    forgetPhoneProject();
    setScreen({ kind: "loading" });
    let error: string | undefined;
    try {
      if (host) await phoneHostForget(name);
      else await phoneForget(name);
    } catch (e) {
      // The backend may already have disconnected before saving the updated list failed.
      error = phoneError(e);
    }
    try {
      chooseConnection(await phoneStatus(), error);
    } catch (e) {
      setScreen({ kind: "connections", error: error ?? phoneError(e) });
    }
  };
  const pairAnother = (back: () => void) => setScreen({ kind: "pair", back });

  return (
    <div hidden={!visible} className={styles.gate} data-phone-bar-surface={visible ? "" : undefined}>
      {/* The workbench, which shows the prompts otherwise, is not mounted while the gate shows. */}
      {visible && <MessagesHost />}
      {screen.kind === "loading" && <Waiting />}
      {screen.kind === "connections" && (
        <div className={styles.page}>
          <header className={styles.bar}>
            <h1 className={styles.barTitle}>
              <T>Connections</T>
            </h1>
          </header>
          {screen.error && (
            <p className={styles.error} role="alert">
              {screen.error}
            </p>
          )}
          <div className={styles.scroll}>
            <Computers desktops={desktops} onConnect={connect} onPair={() => pairAnother(showConnections)} />
            {hosts.length > 0 && (
              <section className={styles.section}>
                <h2 className={styles.sectionTitle}>
                  <T>Direct Connections</T>
                </h2>
                <div className={styles.hostList}>
                  {hosts.map((name) => (
                    <ConnectionRow key={name} name={phoneHostLabel(name)} onConnect={() => reach(name, true)} />
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>
      )}
      {screen.kind === "pair" && (
        <PairScreen
          error={screen.error}
          onCancel={screen.back}
          onPaired={(session) => {
            last.current = { host: false, name: session.id };
            forgetPhoneProject();
            refreshDesktops();
            routeToDesktop(session);
            setScreen({ kind: "projects", session });
          }}
        />
      )}
      {screen.kind === "connecting" && <Waiting>{tx`Connecting to ${screen.desktop}…`}</Waiting>}
      {screen.kind === "offline" && (
        <div className={styles.center}>
          <Icon name="remote" size={32} />
          <h1 className={styles.title}>{tx`Can't reach ${label(screen.desktop, screen.host)}`}</h1>
          <p className={styles.hint}>
            {screen.host ? (
              <T>Make sure the host is on. After it restarts, open one of its projects from the computer once.</T>
            ) : (
              <T>Make sure OpenIDEA is running on the computer and it is online.</T>
            )}
          </p>
          <p className={styles.detail}>{screen.error}</p>
          <Button variant="primary" onClick={() => reach(screen.desktop, screen.host, screen.path)}>
            <T>Try Again</T>
          </Button>
          <Button onClick={showConnections}>
            <T>Back</T>
          </Button>
          {/* A computer that is gone for good can only be unpaired from here. */}
          {!screen.host && (
            <Button variant="ghost" onClick={() => forget(screen.desktop, false)}>
              <T>Unpair</T>
            </Button>
          )}
        </div>
      )}
      {screen.kind === "projects" && (
        <ProjectsScreen
          key={JSON.stringify([screen.session.host, screen.session.id])}
          visible={visible}
          session={screen.session}
          hosts={hosts}
          desktops={desktops}
          onComputer={(id) => void connect(id)}
          onPairAnother={() => pairAnother(() => setScreen(screen))}
          initialError={screen.error}
          onHost={(id) => void reach(id, true)}
          onOpened={onOpened}
          onForget={() => forget(screen.session.id, false)}
          onConnections={showConnections}
          onForgetHost={() => forget(screen.session.desktop, true)}
          onAllowed={rememberHost}
        />
      )}
    </div>
  );
}

function PairScreen({
  error,
  onPaired,
  onCancel,
}: {
  error?: string;
  onPaired: (s: PhoneSession) => void;
  onCancel?: () => void;
}) {
  const t = useTx();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(error);
  const [scanning, setScanning] = useState(false);
  const pair = (text = code) => {
    setBusy(true);
    setFailed(undefined);
    phonePair(text)
      .then(onPaired)
      .catch((e: unknown) => setFailed(phoneError(e)))
      .finally(() => setBusy(false));
  };
  const scan = () => {
    setFailed(undefined);
    setScanning(true);
    scanPairingCode()
      .then((text) => {
        setScanning(false);
        if (!text?.trim()) return;
        setCode(text.trim());
        pair(text.trim());
      })
      .catch((e: unknown) => {
        setScanning(false);
        setFailed(
          e instanceof CameraDenied
            ? t("OpenIDEA can't use the camera. Allow it in Settings, or paste the pairing code.")
            : phoneError(e),
        );
      });
  };
  if (scanning) {
    return (
      <div className={styles.scanner}>
        <div className={styles.viewfinder} />
        <p className={styles.scannerHint}>
          <T>Point the camera at the QR code on your computer.</T>
        </p>
        <Button onClick={cancelScan}>
          <T>Cancel</T>
        </Button>
      </div>
    );
  }
  return (
    <form
      className={styles.center}
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && code.trim()) pair();
      }}
    >
      <Icon name="mobile" size={32} />
      <h1 className={styles.title}>
        <T>Pair with Your Computer</T>
      </h1>
      <p className={styles.hint}>
        <T>
          On the computer, open OpenIDEA and run Pair Mobile Device… Then scan its QR code, or paste its pairing code
          here.
        </T>
      </p>
      <Input
        className={styles.code}
        value={code}
        onChange={(e) => setCode(e.target.value)}
        placeholder="openidea-pair:…"
        aria-label={t("Pairing code")}
        enterKeyHint="go"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
      />
      {failed && (
        <p className={styles.error} role="alert">
          {failed}
        </p>
      )}
      <Button type="submit" variant="primary" disabled={busy || !code.trim()}>
        {busy ? <T>Pairing…</T> : <T>Pair</T>}
      </Button>
      <Button disabled={busy} onClick={scan}>
        <T>Scan QR Code</T>
      </Button>
      {onCancel && (
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          <T>Cancel</T>
        </Button>
      )}
    </form>
  );
}

function ProjectsScreen({
  visible,
  session,
  hosts,
  desktops,
  onComputer,
  onPairAnother,
  onOpened,
  onForget,
  onConnections,
  onForgetHost,
  initialError,
  onHost,
  onAllowed,
}: {
  visible: boolean;
  session: PhoneSession;
  hosts: string[];
  desktops: PairedDesktop[];
  onComputer: (id: string) => void;
  onPairAnother: () => void;
  onOpened: (project: ProjectInfo) => void;
  onForget: () => void;
  onConnections: () => void;
  onForgetHost: () => void;
  initialError?: string;
  onHost: (name: string) => void;
  onAllowed: (name: string) => void;
}) {
  const t = useTx();
  const [groups, setGroups] = useState<ReturnType<typeof groupProjects> | null>(null);
  const projects = groups && [...groups.open, ...groups.recent];
  const canClose = session.commands.includes("mobile_close_project");
  const [hostLabels, setHostLabels] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    if (!visible || session.host) return;
    let live = true;
    void localGlobalSettings().then(
      (settings) => {
        if (!live) return;
        const names = new Map<string, string>();
        for (const config of settings.ssh?.configs ?? []) {
          const label = config.name?.trim() || config.host?.trim();
          if (config.id && label) {
            names.set(config.id, label);
            rememberPhoneHostLabel(config.id, label);
          }
        }
        setHostLabels(names);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [visible, session]);
  const [opening, setOpening] = useState<string | null>(null);
  const [closing, setClosing] = useState<string | null>(null);
  const close = (p: RecentProject) => {
    setClosing(p.path);
    void executeAction("phone.closeProject", p).finally(() => setClosing(null));
  };
  // Back into the project after a reload of the page: no list to show meanwhile.
  const [reopening, setReopening] = useState(() => lastPhoneProject() !== null);
  const [error, setError] = useState<string | null>(initialError ?? null);
  // A grant may finish after the picker closes or another project starts opening.
  const pendingHost = useRef<string | null>(null);
  useEffect(
    () => () => {
      pendingHost.current = null;
    },
    [visible, session],
  );
  const allowAndConnect = async (location: string) => {
    pendingHost.current = location;
    const name = await allowHost(location);
    onAllowed(name);
    if (pendingHost.current === location) onHost(name);
  };
  const openProject = (path: string) => {
    pendingHost.current = null;
    setOpening(path);
    setError(null);
    const direct = directPhoneProject(path);
    if (direct) {
      void direct();
      return;
    }
    openPhoneProject(path)
      .then(async (project) => {
        await onOpened(project);
        setReopening(false);
      })
      .catch((e: unknown) => {
        forgetPhoneProject();
        setError(phoneError(e));
        setReopening(false);
      })
      .finally(() => setOpening(null));
  };
  useEffect(() => {
    let live = true;
    if (!visible) return;
    let request = 0;
    let initial = true;
    const refresh = () => {
      const id = ++request;
      const windows = session.commands.includes("window_open_projects") ? call(commands.windowOpenProjects()) : [];
      void Promise.all([commands.recentProjects(), windows])
        .then(([p, open]) => {
          if (!live || id !== request) return;
          const next = groupProjects(p, open);
          setGroups(next);
          // A reload of the page (not a new start of the app) goes back into its project.
          const again = lastPhoneProject();
          if (initial && again && [...next.open, ...next.recent].some((x) => x.path === again)) openProject(again);
          else setReopening(false);
          initial = false;
        })
        .catch((e: unknown) => {
          if (!live || id !== request) return;
          setError(phoneError(e));
          setReopening(false);
        });
    };
    const off = onPhoneProjectsChanged(refresh);
    refresh();
    return () => {
      off();
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, session]);
  const row = (p: RecentProject, open: boolean) => {
    const remote = parseRemoteLocation(p.path);
    const host =
      remote && (remote.target.kind === "ssh" ? hostLabels.get(remote.target.config) : targetName(remote.target));
    const path = remote?.path ?? homeDisplayPath(p.path, session.home);
    return (
      <li key={p.path} className={clsx(styles.row, canClose && !open && styles.closed)}>
        <button
          type="button"
          className={styles.project}
          disabled={p.missing || opening !== null || closing !== null}
          onClick={() => openProject(p.path)}
        >
          <Icon name={remote ? "remote" : "folder"} size={20} />
          <span className={styles.projectText}>
            <span className={styles.nameLine}>
              <span className={styles.projectName}>{p.name}</span>
              {p.branch && (
                <span className={styles.branch}>
                  <Icon name="branch" size={12} />
                  <span>{p.branch}</span>
                </span>
              )}
            </span>
            <span className={styles.projectPath} title={p.path}>
              {host ? `${host} · ${path}` : path}
            </span>
          </span>
          {opening === p.path ? <Spinner /> : !open && <Icon name="chevron-right" size={14} />}
        </button>
        {canClose &&
          open &&
          (closing === p.path ? (
            <span className={styles.rowAction}>
              <Spinner />
            </span>
          ) : (
            <IconButton
              icon="close"
              size="large"
              className={styles.rowAction}
              title={t("Close Project")}
              disabled={opening !== null || closing !== null}
              onClick={() => close(p)}
            />
          ))}
      </li>
    );
  };
  if (reopening) {
    const name = projects?.find((p) => p.path === opening)?.name;
    return <Waiting>{name ? tx`Opening ${name}…` : tx`Opening the project…`}</Waiting>;
  }
  return (
    <div className={styles.page}>
      <header className={styles.bar}>
        <div className={styles.barText}>
          <h1 className={styles.barTitle}>
            <T>Projects</T>
          </h1>
          <span
            className={styles.barSub}
          >{tx`On ${session.host ? phoneHostLabel(session.desktop) : session.desktop}`}</span>
        </div>
        {session.host ? (
          <Button variant="ghost" size="small" onClick={onConnections}>
            <T>Connections</T>
          </Button>
        ) : (
          <Button variant="ghost" size="small" onClick={onForget}>
            <T>Unpair</T>
          </Button>
        )}
      </header>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {projects === null && !error && <Waiting />}
      {projects?.length === 0 && (
        <p className={styles.hint}>
          {session.host ? (
            <T>No recent projects on this host. Open a project on it from the computer first.</T>
          ) : (
            <T>No recent projects on this computer. Open a project there first.</T>
          )}
        </p>
      )}
      <div className={styles.scroll}>
        {!!groups?.open.length && (
          <>
            <h2 className={styles.sectionTitle}>
              <T>Open Projects</T>
            </h2>
            <ul className={styles.list} aria-label={t("Open Projects")}>
              {groups.open.map((p) => row(p, true))}
            </ul>
          </>
        )}
        {!!groups?.recent.length && (
          <div className={clsx(groups.open.length > 0 && styles.section)}>
            {canClose && (
              <h2 className={styles.sectionTitle}>
                <T>Recent Projects</T>
              </h2>
            )}
            <ul className={styles.list} aria-label={t("Recent Projects")}>
              {groups.recent.map((p) => row(p, false))}
            </ul>
          </div>
        )}
        {!session.host && projects && (
          <DirectHosts
            projects={projects}
            saved={hosts}
            labels={hostLabels}
            onHost={onHost}
            onAllow={allowAndConnect}
            disabled={opening !== null}
          />
        )}
        {!session.host && (
          <Computers current={session.id} desktops={desktops} onConnect={onComputer} onPair={onPairAnother} />
        )}
        {session.host && (
          <div className={styles.section}>
            <Button variant="ghost" onClick={onForgetHost}>
              <T>Forget This Host</T>
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function homeDisplayPath(path: string, home: string): string {
  if (!home) return path;
  if (path === home) return "~";
  return path.startsWith(home + "/") || path.startsWith(home + "\\") ? "~" + path.slice(home.length) : path;
}

/**
 * The SSH hosts of the desktop's remote projects, each one the phone may be let in to directly:
 * then it reaches the host's projects while the computer is off.
 */
function DirectHosts({
  projects,
  saved,
  labels,
  onHost,
  onAllow,
  disabled,
}: {
  projects: RecentProject[];
  saved: string[];
  labels: ReadonlyMap<string, string>;
  onHost: (name: string) => void;
  onAllow: (location: string) => Promise<void>;
  disabled: boolean;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hosts = new Map<string, string>();
  for (const p of projects) {
    const remote = parseRemoteLocation(p.path);
    if (remote?.target.kind === "ssh" && !hosts.has(remote.target.config)) hosts.set(remote.target.config, p.path);
  }
  if (hosts.size === 0) return null;
  const allow = (name: string, location: string) => {
    setBusy(name);
    setError(null);
    onAllow(location)
      .catch((e: unknown) => setError(phoneError(e)))
      .finally(() => setBusy(null));
  };
  return (
    <section className={styles.section}>
      <h2 className={styles.sectionTitle}>
        <T>Direct Connections</T>
      </h2>
      <div className={styles.hostList}>
        {[...hosts].map(([name, location]) => (
          <div key={name} className={styles.hostRow}>
            <Icon name="remote" size={20} />
            <span className={styles.hostName}>{labels.get(name) ?? name}</span>
            {saved.includes(name) ? (
              <Button size="small" disabled={disabled} onClick={() => onHost(name)}>
                <T>Connect</T>
              </Button>
            ) : (
              <Button size="small" disabled={disabled || busy !== null} onClick={() => allow(name, location)}>
                {busy === name ? <Spinner /> : <T>Allow</T>}
              </Button>
            )}
          </div>
        ))}
      </div>
      <p className={styles.footnote}>
        <T>Connect even when your computer is off.</T>
      </p>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function ConnectionRow({ name, detail, onConnect }: { name: string; detail?: string; onConnect: () => void }) {
  return (
    <div className={styles.hostRow}>
      <Icon name="remote" size={20} />
      <span className={styles.projectText}>
        <span className={styles.hostName} title={name}>
          {name}
        </span>
        {detail && <span className={styles.projectPath}>{detail}</span>}
      </span>
      <Button size="small" onClick={onConnect}>
        <T>Connect</T>
      </Button>
    </div>
  );
}

function Computers({
  current,
  desktops,
  onConnect,
  onPair,
}: {
  current?: string;
  desktops: PairedDesktop[];
  onConnect: (id: string) => void;
  onPair: () => void;
}) {
  const others = desktops.filter((d) => d.id !== current);
  return (
    <section className={current ? styles.section : undefined}>
      {(current || others.length > 0) && (
        <h2 className={styles.sectionTitle}>{current ? <T>Other Computers</T> : <T>Paired Computers</T>}</h2>
      )}
      {others.length > 0 && (
        <div className={styles.hostList}>
          {others.map((d, index) => {
            const duplicate = desktops.some((other) => other.id !== d.id && other.name === d.name);
            const detail = [!current && index === 0 && tx("Last used"), duplicate && d.id.slice(0, 8)]
              .filter(Boolean)
              .join(" · ");
            return <ConnectionRow key={d.id} name={d.name} detail={detail} onConnect={() => onConnect(d.id)} />;
          })}
        </div>
      )}
      <Button variant="ghost" className={styles.pairAnother} onClick={onPair}>
        <Icon name="plus" size={16} />
        <T>Pair with Another Computer</T>
      </Button>
    </section>
  );
}

/** A wait in the middle of the screen, with what it waits for. */
function Waiting({ children }: { children?: ReactNode }) {
  return (
    <div className={styles.center} role="status">
      <Spinner size={24} />
      {children && <p className={styles.hint}>{children}</p>}
    </div>
  );
}
