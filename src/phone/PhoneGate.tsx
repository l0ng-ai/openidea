/**
 * The phone's first screens: pairing with a desktop, connecting to it (or to a host the desktop
 * let the phone reach directly) and choosing one of its projects. The workbench takes over once
 * a project is open.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { call, commands, type ProjectInfo, type RecentProject } from "@/platform/ipc";
import { tx, useTx } from "@/platform/i18n";
import { parseRemoteLocation } from "@/platform/remote";
import { Button, Icon, Input, T } from "@/ui";
import { Spinner } from "@/ui/Spinner";
import {
  allowHost,
  phoneConnect,
  phoneForget,
  phoneHostConnect,
  phoneHostForget,
  phonePair,
  phoneStatus,
  routeToDesktop,
  type PhoneSession,
} from "./route";
import { CameraDenied, cancelScan, scanPairingCode } from "./scan";
import styles from "./PhoneGate.module.css";

const REOPEN_KEY = "openidea.phone.project";

type Screen =
  | { kind: "loading" }
  | { kind: "pair"; error?: string }
  | { kind: "connecting"; desktop: string }
  | { kind: "offline"; desktop: string; host: boolean; error: string }
  | { kind: "projects"; session: PhoneSession };

function message(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

export function PhoneGate({ onOpened }: { onOpened: (project: ProjectInfo) => void }) {
  const [screen, setScreen] = useState<Screen>({ kind: "loading" });
  const [paired, setPaired] = useState<string | null>(null);
  const [hosts, setHosts] = useState<string[]>([]);
  // What a dropped connection reconnects to: the desktop, or a host by name.
  const last = useRef<{ host: boolean; name: string } | null>(null);

  const reach = (name: string, host: boolean) => {
    last.current = { host, name };
    setScreen({ kind: "connecting", desktop: name });
    (host ? phoneHostConnect(name) : phoneConnect())
      .then((session) => {
        routeToDesktop(session);
        setScreen({ kind: "projects", session });
      })
      .catch((e: unknown) => setScreen({ kind: "offline", desktop: name, host, error: message(e) }));
  };
  const connect = (desktop: string) => reach(desktop, false);
  const refreshHosts = () => void phoneStatus().then((s) => setHosts(s.hosts));

  useEffect(() => {
    let live = true;
    void phoneStatus().then((s) => {
      if (!live) return;
      setPaired(s.desktop);
      setHosts(s.hosts);
      if (s.desktop) connect(s.desktop);
      else setScreen({ kind: "pair" });
    });
    const off = listen("phone://disconnected", () => {
      const target = last.current;
      if (live && target) reach(target.name, target.host);
    });
    return () => {
      live = false;
      void off.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const forget = () =>
    void phoneForget().then(() => {
      last.current = null;
      setPaired(null);
      setScreen({ kind: "pair" });
    });
  const forgetHost = (name: string) =>
    void phoneHostForget(name)
      .catch(() => undefined)
      .then(() => {
        refreshHosts();
        if (paired) connect(paired);
        else setScreen({ kind: "pair" });
      });

  return (
    <div className={styles.gate} data-phone-bar-surface="">
      {screen.kind === "loading" && <Waiting />}
      {screen.kind === "pair" && (
        <PairScreen
          error={screen.error}
          onPaired={(session) => {
            last.current = { host: false, name: session.desktop };
            setPaired(session.desktop);
            routeToDesktop(session);
            setScreen({ kind: "projects", session });
          }}
        />
      )}
      {screen.kind === "connecting" && <Waiting>{tx`Connecting to ${screen.desktop}…`}</Waiting>}
      {screen.kind === "offline" && (
        <div className={styles.center}>
          <Icon name="remote" size={32} />
          <h1 className={styles.title}>{tx`Can't reach ${screen.desktop}`}</h1>
          <p className={styles.hint}>
            {screen.host ? (
              <T>Make sure the host is on. After it restarts, open one of its projects from the computer once.</T>
            ) : (
              <T>Make sure OpenIDEA is running on the computer and it is online.</T>
            )}
          </p>
          <p className={styles.detail}>{screen.error}</p>
          <Button variant="primary" onClick={() => reach(screen.desktop, screen.host)}>
            <T>Try Again</T>
          </Button>
          {screen.host && paired && (
            <Button onClick={() => connect(paired)}>
              <T>Back to Computer</T>
            </Button>
          )}
          {!screen.host && hosts.length > 0 && (
            <div className={styles.hosts}>
              <p className={styles.hint}>
                <T>Or connect to a host directly</T>
              </p>
              {hosts.map((name) => (
                <Button key={name} onClick={() => reach(name, true)}>
                  <Icon name="remote" size={16} />
                  {name}
                </Button>
              ))}
            </div>
          )}
          {!screen.host && (
            <Button variant="ghost" onClick={forget}>
              <T>Pair with Another Computer</T>
            </Button>
          )}
        </div>
      )}
      {screen.kind === "projects" && (
        <ProjectsScreen
          session={screen.session}
          hosts={hosts}
          paired={paired}
          onOpened={onOpened}
          onForget={forget}
          onDesktop={() => paired && connect(paired)}
          onForgetHost={() => forgetHost(screen.session.desktop)}
          onAllowed={refreshHosts}
        />
      )}
    </div>
  );
}

function PairScreen({ error, onPaired }: { error?: string; onPaired: (s: PhoneSession) => void }) {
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
      .catch((e: unknown) => setFailed(message(e)))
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
            : message(e),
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
    <div className={styles.center}>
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
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
      />
      {failed && (
        <p className={styles.error} role="alert">
          {failed}
        </p>
      )}
      <Button variant="primary" disabled={busy || !code.trim()} onClick={() => pair()}>
        {busy ? <T>Pairing…</T> : <T>Pair</T>}
      </Button>
      <Button disabled={busy} onClick={scan}>
        <T>Scan QR Code</T>
      </Button>
    </div>
  );
}

function ProjectsScreen({
  session,
  hosts,
  paired,
  onOpened,
  onForget,
  onDesktop,
  onForgetHost,
  onAllowed,
}: {
  session: PhoneSession;
  hosts: string[];
  paired: string | null;
  onOpened: (project: ProjectInfo) => void;
  onForget: () => void;
  onDesktop: () => void;
  onForgetHost: () => void;
  onAllowed: () => void;
}) {
  const t = useTx();
  const [projects, setProjects] = useState<RecentProject[] | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  // Back into the project after a reload of the page: no list to show meanwhile.
  const [reopening, setReopening] = useState(() => sessionStorage.getItem(REOPEN_KEY) !== null);
  const [error, setError] = useState<string | null>(null);
  const open = (path: string) => {
    sessionStorage.setItem(REOPEN_KEY, path);
    setOpening(path);
    setError(null);
    call(commands.openProject(path))
      .then(onOpened)
      .catch((e: unknown) => {
        sessionStorage.removeItem(REOPEN_KEY);
        setError(message(e));
        setReopening(false);
      })
      .finally(() => setOpening(null));
  };
  useEffect(() => {
    let live = true;
    commands
      .recentProjects()
      .then((p) => {
        if (!live) return;
        setProjects(p);
        // A reload of the page (not a new start of the app) goes back into its project.
        const again = sessionStorage.getItem(REOPEN_KEY);
        if (again && p.some((x) => x.path === again)) open(again);
        else setReopening(false);
      })
      .catch((e: unknown) => {
        if (!live) return;
        setError(message(e));
        setReopening(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (reopening) {
    const name = projects?.find((p) => p.path === opening)?.name;
    return <Waiting>{name ? tx`Opening ${name}…` : tx`Opening the project…`}</Waiting>;
  }
  return (
    <div className={styles.page}>
      <header className={styles.bar}>
        <div className={styles.barText}>
          <span className={styles.barTitle}>
            <T>Projects</T>
          </span>
          <span className={styles.barSub}>{tx`On ${session.desktop}`}</span>
        </div>
        {session.host ? (
          paired && (
            <Button variant="ghost" size="small" onClick={onDesktop}>
              <T>Back to Computer</T>
            </Button>
          )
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
        <ul className={styles.list} aria-label={t("Projects")}>
          {projects?.map((p) => (
            <li key={p.path}>
              <button
                type="button"
                className={styles.project}
                disabled={p.missing || opening !== null}
                onClick={() => open(p.path)}
              >
                {/* A remote project opens through the desktop's connection to its host. */}
                <Icon name={parseRemoteLocation(p.path) ? "remote" : "folder"} size={20} />
                <span className={styles.projectText}>
                  <span className={styles.projectName}>{p.name}</span>
                  <span className={styles.projectPath}>{p.path}</span>
                </span>
                {opening === p.path ? <Spinner /> : p.branch ? <span className={styles.branch}>{p.branch}</span> : null}
              </button>
            </li>
          ))}
        </ul>
        {!session.host && projects && <DirectHosts projects={projects} saved={hosts} onAllowed={onAllowed} />}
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

/**
 * The SSH hosts of the desktop's remote projects, each one the phone may be let in to directly:
 * then it reaches the host's projects while the computer is off.
 */
function DirectHosts({
  projects,
  saved,
  onAllowed,
}: {
  projects: RecentProject[];
  saved: string[];
  onAllowed: () => void;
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
    allowHost(location)
      .then(onAllowed)
      .catch((e: unknown) => setError(message(e)))
      .finally(() => setBusy(null));
  };
  return (
    <section className={styles.section}>
      <h2 className={styles.sectionTitle}>
        <T>Direct Connections</T>
      </h2>
      <p className={styles.detail}>
        <T>Let this phone reach a host without the computer, even while the computer is off.</T>
      </p>
      {[...hosts].map(([name, location]) => (
        <div key={name} className={styles.hostRow}>
          <Icon name="remote" size={20} />
          <span className={styles.hostName}>{name}</span>
          {saved.includes(name) ? (
            <span className={styles.hostState}>
              <T>Allowed</T>
            </span>
          ) : (
            <Button size="small" disabled={busy !== null} onClick={() => allow(name, location)}>
              {busy === name ? <Spinner /> : <T>Allow</T>}
            </Button>
          )}
        </div>
      ))}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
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
