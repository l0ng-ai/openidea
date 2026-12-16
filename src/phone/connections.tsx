import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { Button, Icon, IconButton, Input, Spinner, Tabs, T, type IconName } from "@/ui";
import { tx, useTx } from "@/platform/i18n";
import { basename, dirname } from "@/platform/project";
import { parseRemoteLocation, targetName } from "@/platform/remote";
import type { RemoteEntry } from "@/platform/ipc";
import { RemoteKindTag } from "@/workbench/ProjectBadge";
import { CameraDenied, cancelScan, scanPairingCode } from "./scan";
import { SshSetup } from "./SshSetup";
import { cancelPhoneConnect, invokeOn, phoneError, phonePair, previewPairing, type PhoneSession } from "./route";
import { projectLabels } from "./WorkspaceViews";
import type { PhoneHost, Workspace } from "@/platform/phoneWorkspace";
import styles from "./PhoneGate.module.css";

export function PhoneBrand({ loading = false }: { loading?: boolean }) {
  return (
    <header className={clsx(styles.brand, styles.wordmark)}>
      <Icon name="openidea-mark" size={24} />
      OpenIDEA
      {loading && <Spinner label={tx("Loading…")} />}
    </header>
  );
}

export function PageBar({
  title,
  detail,
  back,
  children,
}: {
  title: string;
  detail?: string;
  back: () => void;
  children?: ReactNode;
}) {
  return (
    <header className={styles.bar}>
      <IconButton icon="chevron-left" iconSize={22} title="Back" data-back="" onClick={back} />
      <div className={styles.barText}>
        <h1 title={title}>{title}</h1>
        {detail && <span title={detail}>{detail}</span>}
      </div>
      <div className={styles.actions}>{children}</div>
    </header>
  );
}

function Choice({
  icon,
  title,
  detail,
  onClick,
  selected,
}: {
  icon: IconName;
  title: string;
  detail: string;
  onClick: () => void;
  selected?: boolean;
}) {
  return (
    <button
      className={clsx(styles.choice, selected && styles.selected)}
      type="button"
      aria-pressed={selected}
      onClick={onClick}
    >
      <Icon name={icon} size={20} />
      <span>
        <strong>{title}</strong>
        <span>{detail}</span>
      </span>
      <Icon name={selected ? "check" : "chevron-right"} size={16} />
    </button>
  );
}

function Tip({ children }: { children: ReactNode }) {
  return (
    <div className={styles.tip}>
      <Icon name="info" size={16} />
      <div>{children}</div>
    </div>
  );
}

type Destination = "desktop" | "server" | "via";
const destinations: Record<Destination, string> = {
  desktop: "Join a Desktop",
  server: "Remote Server",
  via: "Through a Desktop",
};

function SetupCommand({ command }: { command: string }) {
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setError("");
    } catch (e) {
      setError(phoneError(e));
    }
  }
  return (
    <div>
      <button type="button" className={styles.command} onClick={() => void copy()} title={tx("Copy")}>
        <code>{command}</code>
        <Icon name={copied ? "check" : "copy"} label={copied ? tx("Copied") : tx("Copy")} />
      </button>
      {error && (
        <span role="alert" className={styles.error}>
          {error}
        </span>
      )}
    </div>
  );
}

function PairHelp({ server }: { server: boolean }) {
  return server ? (
    <>
      <div className={styles.step}>
        <h2>
          <T>Connect without a desktop</T>
        </h2>
        <p>
          <T>Run these commands on the server. You don’t need a laptop or a VPN.</T>
        </p>
      </div>
      <div className={styles.step}>
        <strong>
          <T>1. Start the server</T>
        </strong>
        <SetupCommand command="openidea-server --serve" />
        <p>
          <T>Leave it running. Start it again after a reboot.</T>
        </p>
      </div>
      <div className={styles.step}>
        <strong>
          <T>2. Get a pairing code</T>
        </strong>
        <SetupCommand command="openidea-server pair" />
        <p>
          <T>Use a second terminal on the same machine.</T>
        </p>
      </div>
      <Tip>
        <T>P2P uses iroh. The connection is encrypted, even when it uses a relay.</T>
      </Tip>
    </>
  ) : (
    <>
      <div className={styles.step}>
        <h2>
          <T>Pair Mobile Device with This Computer</T>
        </h2>
        <p>
          <T>On your computer, open OpenIDEA and choose Tools › Pair Mobile Device…</T>
        </p>
        <p>
          <T>Scan the QR code or paste its pairing code. Check the name before you pair.</T>
        </p>
      </div>
      <Tip>
        <T>Keep OpenIDEA running. This phone connects to the desktop session, not a separate server.</T>
      </Tip>
    </>
  );
}

interface ConnectProps {
  hosts: PhoneHost[];
  onCancel?: () => void;
  onConnected: (session: PhoneSession) => void;
  onThrough: (desktop: PhoneHost) => void;
  initial?: Destination;
}
export function AddConnection({ hosts, onCancel, onConnected, onThrough, initial }: ConnectProps) {
  const t = useTx();
  const [destination, setDestination] = useState<Destination | undefined>(initial);
  const [ssh, setSsh] = useState(false);
  const [code, setCode] = useState("");
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof previewPairing>>>();
  const [error, setError] = useState("");
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const attempt = useRef(0);
  const feedback = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) feedback.current?.focus();
  }, [error]);
  const desktop = destination === "desktop";
  const server = destination === "server";
  const paired = hosts.filter((h) => !h.host);
  const choose = (next?: Destination) => {
    attempt.current++;
    setDestination(next);
    setSsh(false);
    setPreview(undefined);
    setCode("");
    setError("");
    setBusy(false);
  };
  const back = () => {
    if (scanning) {
      cancelScan();
      return;
    }
    if (busy) {
      attempt.current++;
      setBusy(false);
      void cancelPhoneConnect().catch((e: unknown) => setError(phoneError(e)));
    } else if (preview) setPreview(undefined);
    else if (destination && destination !== initial) choose();
    else onCancel?.();
  };
  useEffect(
    () => () => {
      attempt.current++;
    },
    [],
  );

  async function review(value: string) {
    if (busy || !value.trim()) return;
    const id = ++attempt.current;
    setBusy(true);
    setError("");
    try {
      const peer = await previewPairing(value.trim());
      if (id === attempt.current) setPreview(peer);
    } catch (e) {
      if (id === attempt.current)
        setError(
          e && typeof e === "object" && "kind" in e && e.kind === "invalidInput"
            ? t("This isn’t an OpenIDEA pairing code. Scan or paste a new code.")
            : phoneError(e),
        );
    } finally {
      if (id === attempt.current) setBusy(false);
    }
  }
  async function scan() {
    const id = ++attempt.current;
    setError("");
    setScanning(true);
    try {
      const value = await scanPairingCode();
      if (id !== attempt.current || !value?.trim()) return;
      setCode(value.trim());
      setPreview(undefined);
      setScanning(false);
      await review(value);
    } catch (e) {
      if (id === attempt.current)
        setError(
          e instanceof CameraDenied
            ? t("OpenIDEA can't use the camera. Allow it in Settings, or paste the pairing code.")
            : phoneError(e),
        );
    } finally {
      if (id === attempt.current) setScanning(false);
    }
  }
  async function pair() {
    if (busy || !preview) return;
    const id = ++attempt.current;
    setBusy(true);
    setError("");
    try {
      const session = await phonePair(code.trim());
      if (id === attempt.current) {
        if (session.id !== preview.id) throw new Error(t("The connected host doesn’t match the pairing code."));
        onConnected(session);
      }
    } catch (e) {
      if (id !== attempt.current) return;
      if (e && typeof e === "object" && "kind" in e && e.kind === "permissionDenied") {
        setPreview(undefined);
        setCode("");
        setError(
          server
            ? t("Pairing code invalid or expired. Run openidea-server pair again and use the new code.")
            : t("Pairing code invalid or expired. Request a new code on the computer and try again."),
        );
      } else setError(phoneError(e));
    } finally {
      if (id === attempt.current) setBusy(false);
    }
  }

  if (scanning)
    return (
      <div className={styles.scanner}>
        <div className={styles.viewfinder} />
        <p className={styles.scannerHint}>
          <T>Point the camera at the QR code on your computer.</T>
        </p>
        <Button data-back="" onClick={cancelScan}>
          <T>Cancel</T>
        </Button>
      </div>
    );
  return (
    <>
      {destination || preview || onCancel ? (
        <PageBar title={destination ? t(destinations[destination]) : t("Add Connection")} back={back} />
      ) : (
        <PhoneBrand />
      )}
      <div className={styles.panel}>
        {!destination && !preview && (
          <h1 className={styles.toolTitle}>
            <T>Add Connection</T>
          </h1>
        )}
        {(desktop || server) && !busy && !preview && (
          <Tabs
            className={styles.tabs}
            aria-label={t("Connection method")}
            items={[
              { id: "iroh", label: "P2P (iroh)", icon: "p2p" },
              { id: "ssh", label: "SSH", icon: "remote" },
            ]}
            activeId={ssh ? "ssh" : "iroh"}
            onSelect={(id) => {
              setSsh(id === "ssh");
              setError("");
              setCode("");
            }}
          />
        )}
        {ssh ? (
          <SshSetup server={server} onConnected={onConnected} onCancel={back} onPair={() => setSsh(false)} />
        ) : destination === "via" ? (
          <div className={styles.form}>
            <h2>
              <T>Paired computer</T>
            </h2>
            <p>
              <T>Choose a computer, then one of its remote projects. The computer must stay online.</T>
            </p>
            {paired.map((h) => (
              <Choice
                key={h.id}
                icon={h.transport === "ssh" ? "remote" : "p2p"}
                title={h.name}
                detail={[h.transport === "ssh" ? "SSH" : "P2P", h.id.slice(-8)].join(" · ")}
                onClick={() => onThrough(h)}
              />
            ))}
            {!paired.length && (
              <Tip>
                <T>Pair a desktop first. Its SSH keys stay on that computer.</T>
              </Tip>
            )}
            <Button onClick={() => choose("desktop")} icon="plus">
              <T>Join a Desktop</T>
            </Button>
          </div>
        ) : (
          <form
            className={styles.form}
            onSubmit={(event) => {
              event.preventDefault();
              void (preview ? pair() : review(code));
            }}
          >
            {preview ? (
              <>
                <div className={styles.step}>
                  <h2>
                    <T>Confirm the destination</T>
                  </h2>
                  <div className={styles.identity}>
                    <Icon name="p2p" size={20} />
                    <strong>{preview.name}</strong>
                    <RemoteKindTag label="P2P" kind="iroh" />
                  </div>
                  <code className={styles.endpoint}>{preview.id}</code>
                  <p>
                    <T>
                      Only pair a host you trust. This phone will have access to its projects, terminals and agents.
                    </T>
                  </p>
                </div>
                <Button disabled={busy} onClick={() => setPreview(undefined)}>
                  <T>Use Another Code</T>
                </Button>
              </>
            ) : destination ? (
              <PairHelp server={server} />
            ) : (
              <>
                <div className={styles.step}>
                  <h2>
                    <T>Where is your work?</T>
                  </h2>
                  <p>
                    <T>Connect to OpenIDEA on your own computer or server. No account required.</T>
                  </p>
                </div>
                <div>
                  <Choice
                    icon="toolwindow-project"
                    title={t("Join a Desktop")}
                    detail={t("Continue in a running OpenIDEA session.")}
                    onClick={() => choose("desktop")}
                  />
                  <Choice
                    icon="remote"
                    title={t("Remote Server")}
                    detail={t("Connect directly to a VM or devbox.")}
                    onClick={() => choose("server")}
                  />
                  <Choice
                    icon="p2p"
                    title={t("Through a Desktop")}
                    detail={t("Open a remote project through a paired computer.")}
                    onClick={() => choose("via")}
                  />
                </div>
                <p>
                  <T>Choose P2P or SSH after you select a destination.</T>
                </p>
              </>
            )}
            <div className={styles.codeEntry}>
              {error && (
                <p ref={feedback} role="alert" tabIndex={-1} className={styles.error}>
                  {error}
                </p>
              )}
              {!destination && !preview && (
                <>
                  <strong>
                    <T>Pair with a Computer or Remote Host</T>
                  </strong>
                  <p>
                    <T>
                      In OpenIDEA, choose Pair Mobile Device from the settings menu or the remote host menu. Scan the QR
                      code or paste the pairing code here.
                    </T>
                  </p>
                </>
              )}
              {!preview && (
                <label>
                  <T>Pairing code</T>
                  <Input
                    type="password"
                    value={code}
                    onChange={(e) => setCode(e.currentTarget.value)}
                    placeholder="Paste a one-time code"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    readOnly={busy}
                    enterKeyHint="go"
                    aria-label={t("Pairing code")}
                  />
                </label>
              )}
              <div className={styles.actions}>
                {busy ? (
                  <Button onClick={back}>
                    <T>Cancel</T>
                  </Button>
                ) : (
                  <Button icon="mobile" onClick={() => void scan()}>
                    <T>Scan QR Code</T>
                  </Button>
                )}
                <Button type="submit" variant="primary" disabled={busy || !code.trim()}>
                  {busy ? <Spinner /> : preview ? <T>Pair</T> : <T>Review</T>}
                </Button>
              </div>
            </div>
          </form>
        )}
      </div>
    </>
  );
}

export function FolderBrowser({
  host,
  session,
  onBack,
  onSelect,
}: {
  host: PhoneHost;
  session: PhoneSession;
  onBack: () => void;
  onSelect: (path: string) => void;
}) {
  const t = useTx();
  const [path, setPath] = useState(session.home || "/");
  const [input, setInput] = useState(path);
  const [entries, setEntries] = useState<RemoteEntry[]>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const go = (next: string) => {
    setEntries(undefined);
    setError("");
    setInput(next);
    setPath(next);
    setRevision((n) => n + 1);
  };
  useEffect(() => {
    let live = true;
    void invokeOn<RemoteEntry[]>(session, "host_list_dir", { path }).then(
      (list) => {
        if (live) setEntries(list.filter((e) => e.isDir));
      },
      (e: unknown) => {
        if (live) setError(phoneError(e));
      },
    );
    return () => {
      live = false;
    };
  }, [path, revision, session]);
  const up = dirname(path);
  return (
    <>
      <PageBar title={t("Open Folder")} detail={host.name} back={onBack} />
      <div className={styles.panel}>
        <form
          className={styles.pathBar}
          onSubmit={(e) => {
            e.preventDefault();
            if (input.trim()) go(input);
          }}
        >
          <Input value={input} aria-label={t("Folder path")} mono onChange={(e) => setInput(e.currentTarget.value)} />
          <IconButton icon="arrow-up" title="Parent Directory" disabled={path === up} onClick={() => go(up)} />
          <IconButton
            icon={input === path ? "refresh" : "arrow-right"}
            title={input === path ? "Refresh" : "Go to Folder"}
            type="submit"
            disabled={!input.trim()}
          />
        </form>
        <div className={styles.scroll}>
          {error ? (
            <p role="alert" className={styles.error}>
              {error}
            </p>
          ) : !entries ? (
            <Spinner />
          ) : (
            <>
              <button
                className={clsx(styles.directory, styles.selected)}
                type="button"
                aria-current="true"
                onClick={() => onSelect(path)}
              >
                <Icon name="chevron-down" />
                <Icon name="folder" />
                {basename(path) || path}
              </button>
              {entries.map((e) => (
                <button key={e.path} className={styles.directory} onClick={() => go(e.path)}>
                  <Icon name="chevron-right" size={14} />
                  <Icon name="folder" />
                  {e.name}
                </button>
              ))}
              {!entries.length && (
                <p>
                  <T>No subfolders</T>
                </p>
              )}
            </>
          )}
        </div>
        <div className={styles.bottom}>
          <p>{t`Files stay on ${host.name}.`}</p>
          <div className={styles.actions}>
            <Button onClick={onBack}>
              <T>Cancel</T>
            </Button>
            <Button disabled={!entries || input !== path} variant="primary" onClick={() => onSelect(path)}>
              <T>Open Folder</T>
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}

export function ThroughDesktop({
  host,
  projects,
  onSelect,
  onBack,
}: {
  host: PhoneHost;
  projects: Workspace[];
  onSelect: (paths: string[]) => void;
  onBack: () => void;
}) {
  const t = useTx();
  const names = projectLabels(projects);
  const remotes = new Map<string, { workspace: Workspace; paths: string[] }>();
  for (const w of projects) {
    const target = parseRemoteLocation(w.path)?.target;
    if (target?.kind !== "iroh" && target?.kind !== "ssh") continue;
    const id = JSON.stringify([target.kind, targetName(target)]);
    const group = remotes.get(id);
    if (group) group.paths.push(w.path);
    else remotes.set(id, { workspace: w, paths: [w.path] });
  }
  const [id, setId] = useState<string>();
  const chosen = id ? remotes.get(id) : undefined;
  const selected = chosen?.workspace;
  return (
    <>
      <PageBar title={t("Through a Desktop")} detail={host.name} back={onBack} />
      <div className={styles.panel}>
        <div className={styles.form}>
          <h2>{t`Remotes on ${host.name}`}</h2>
          {!remotes.size && (
            <p>
              <T>Open an SSH or P2P project on this computer first.</T>
            </p>
          )}
          <div>
            {[...remotes].map(([key, { workspace, paths }]) => (
              <Choice
                key={key}
                title={names.route(workspace).name}
                selected={key === id}
                onClick={() => setId(key)}
                icon={workspace.transport === "iroh" ? "p2p" : "remote"}
                detail={[
                  workspace.transport === "ssh" ? "SSH" : "P2P",
                  paths.length === 1 ? workspace.displayPath : t`${paths.length} projects`,
                ].join(" · ")}
              />
            ))}
          </div>
          {selected && (
            <div className={styles.step}>
              <strong>
                <T>Connection path</T>
              </strong>
              <div className={styles.route}>
                <span>
                  <Icon name="mobile" />
                  <T>This phone</T>
                </span>
                <span>
                  <Icon name="chevron-right" />
                  {host.name}
                  <TransportTag transport={host.transport} />
                </span>
                <span>
                  <Icon name="chevron-right" />
                  {names.route(selected).name}
                  <TransportTag transport={selected.transport} />
                </span>
              </div>
            </div>
          )}
          <Tip>{t`${host.name} must stay online. Its keys stay on that computer.`}</Tip>
          <div className={styles.actions}>
            <Button onClick={onBack}>
              <T>Back</T>
            </Button>
            <Button variant="primary" disabled={!chosen} onClick={() => chosen && onSelect(chosen.paths)}>
              <T>Show Projects</T>
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}

export function TransportTag({ transport }: { transport: PhoneHost["transport"] }) {
  return <RemoteKindTag kind={transport} label={transport === "ssh" ? "SSH" : "P2P"} />;
}
