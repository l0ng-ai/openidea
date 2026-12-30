/**
 * Picks a remote project, then opens it in this or a new window.
 * In the desktop app it has its own window (`connectWindow.tsx`).
 */
import clsx from "clsx";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { executeAction } from "@/platform/actions";
import { open } from "@/platform/dialog";
import { useTx } from "@/platform/i18n";
import { call, commands, isCancelled, type IrohHostInfo, type RemoteEntry, type RemoteTarget } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { isRemoteWindow, useRemoteProgress } from "@/platform/remote";
import { sshLabel } from "@/platform/remoteSettings";
import { useLocalSshConfigs } from "@/platform/sshSessions";
import {
  existingSshConfig,
  loadSshConfigHosts,
  sshConfigFromHost,
  sshConfigHostDetail,
  type SshConfigHost,
} from "@/platform/sshConfigHosts";
import { isWebMode } from "@/platform/webBridge";
import { Button, Dialog, Icon, Input, ProgressBar, Select, Spinner, type DialogButton } from "@/ui";
import { openRemoteProject } from "@/workbench/projectWindow";
import { windowBackgroundHex } from "@/workbench/theme";
import { WindowDialogFrame } from "@/workbench/WindowDialogFrame";
import { devContainerTargetConfig, findDevContainerConfigs, openDevContainer } from "./container";
import {
  browsableFolders,
  closeConnectDialog,
  completeDirectoryPath,
  directoryQuery,
  listedDirectory,
  matchingDirectories,
  remoteParent,
  stageLabel,
  useConnectDialog,
  wslSharePath,
  type DirectoryQuery,
} from "./model";
import styles from "./RemoteDev.module.css";

export function ConnectHost() {
  const open = useConnectDialog((s) => s.open);
  return open ? <ConnectDialog /> : null;
}

const SSH_SETTINGS_PAGE = "tools.sshConfigurations";
const LOCAL_SSH_PREFIX = "ssh-config:";
const localSshValue = (alias: string) => `${LOCAL_SSH_PREFIX}${alias}`;
const absolutePath = (path: string) => path.startsWith("/") || /^[A-Za-z]:\//.test(path);
/** Delay before reading the remote parent directory while the Project directory is typed. */
const AUTOCOMPLETE_DELAY = 120;

type Suggestions = {
  typed: string;
  query: DirectoryQuery;
  folders: RemoteEntry[];
  active: number;
};

function Frame({
  standalone,
  onClose,
  buttons,
  children,
}: {
  standalone: boolean;
  onClose: () => void;
  buttons: readonly DialogButton[];
  children: ReactNode;
}) {
  const tx = useTx();
  if (standalone)
    return (
      <WindowDialogFrame title="Remote Development" buttons={buttons} onCancel={onClose}>
        {children}
      </WindowDialogFrame>
    );
  return (
    <Dialog open title={tx("Remote Development")} onClose={onClose} width={560} buttons={buttons}>
      {children}
    </Dialog>
  );
}

/**
 * `standalone`: fills the Remote Development window, whose project window connects
 * (`onConnect`: true once the project is open).
 */
export function ConnectDialog({
  standalone = false,
  onClose = closeConnectDialog,
  onConnect,
}: {
  standalone?: boolean;
  onClose?: () => void;
  onConnect?: (target: RemoteTarget, path: string) => Promise<boolean>;
}) {
  const tx = useTx();
  const configs = useLocalSshConfigs();
  const [picked, setSsh] = useState("");
  const [localHosts, setLocalHosts] = useState<SshConfigHost[]>([]);
  const importedConfigs = useRef(new Map<string, string>());
  const localPicked = localHosts.find((host) => localSshValue(host.alias) === picked);
  const ssh = configs.some((c) => c.id === picked)
    ? picked
    : localPicked
      ? picked
      : (configs[0]?.id ?? (localHosts[0] ? localSshValue(localHosts[0].alias) : ""));
  useEffect(() => {
    if (isWebMode()) return;
    let live = true;
    void loadSshConfigHosts().then(
      (hosts) => live && setLocalHosts(hosts),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  const ensureSshConfig = async (): Promise<string> => {
    if (!ssh.startsWith(LOCAL_SSH_PREFIX)) return ssh;
    const alias = ssh.slice(LOCAL_SSH_PREFIX.length);
    const host = localHosts.find((candidate) => candidate.alias === alias);
    if (!host) throw new Error(tx`SSH host ${alias} is no longer available.`);
    const existing = existingSshConfig(configs, host.alias);
    if (existing) return existing.id;
    const known = importedConfigs.current.get(alias);
    if (known) return known;
    const config = sshConfigFromHost(host);
    await call(commands.settingsSet("global", "ssh.configs", JSON.stringify([...configs, config])));
    importedConfigs.current.set(alias, config.id);
    return config.id;
  };
  const [kind, setKind] = useState<RemoteTarget["kind"]>("ssh");
  // Installed WSL distributions; none (or no WSL at all) hides the WSL choice.
  const [distros, setDistros] = useState<string[]>([]);
  const [distro, setDistro] = useState("");
  const [irohHosts, setIrohHosts] = useState<IrohHostInfo[]>([]);
  const [pickedIroh, setPickedIroh] = useState("");
  const irohHost = irohHosts.some((h) => h.id === pickedIroh) ? pickedIroh : (irohHosts[0]?.id ?? "");
  const [pairingOpen, setPairingOpen] = useState(false);
  const [pairTicket, setPairTicket] = useState("");
  const [pairingBusy, setPairingBusy] = useState(false);
  const [path, setPath] = useState("~");
  const [localPath, setLocalPath] = useState("");
  const [containerFolder, setContainerFolder] = useState<{ path: string; configs: string[]; error?: string } | null>(
    null,
  );
  const [pickedConfig, setPickedConfig] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [browse, setBrowse] = useState<{ dir: string; folders: RemoteEntry[] } | null>(null);
  // The folder being listed, the Project directory to restore if that listing is cancelled,
  // and whether keyboard focus was in the folder list.
  const [listing, setListing] = useState<{ dir: string; before: string; refocus: boolean } | null>(null);
  // Only the latest listing may update the dialog: a cancelled one, or one for another host, is dropped.
  const listingRun = useRef(0);
  const folderList = useRef<HTMLUListElement>(null);
  // Keyboard focus was in the folder list when the last listing started: it moves to Cancel, then to the new rows.
  const refocusList = useRef(false);
  const suggestionListId = useId();
  const [suggestions, setSuggestions] = useState<Suggestions | null>(null);
  const autocompleteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Only the latest autocomplete read may show suggestions.
  const suggestRun = useRef(0);

  const clearAutocompleteTimer = () => {
    if (autocompleteTimer.current !== undefined) {
      clearTimeout(autocompleteTimer.current);
      autocompleteTimer.current = undefined;
    }
  };
  const resetAutocomplete = () => {
    clearAutocompleteTimer();
    suggestRun.current++;
    setSuggestions(null);
  };
  useEffect(
    () => () => {
      clearTimeout(autocompleteTimer.current);
      suggestRun.current++;
    },
    [],
  );

  useEffect(() => {
    let live = true;
    // Detection is a convenience: a failure leaves WSL unavailable.
    void call(commands.wslDistros())
      .then((found) => {
        if (!live) return;
        setDistros(found);
        setDistro((d) => d || (found[0] ?? ""));
      })
      .catch(() => {});
    if (!isWebMode()) {
      void commands
        .irohHosts()
        .then((found) => {
          if (live) setIrohHosts(found);
        })
        .catch(() => {});
    }
    return () => {
      live = false;
    };
  }, []);

  const wsl = kind === "wsl";
  const container = kind === "devContainer";
  const iroh = kind === "iroh";
  const canUseContainer = !isRemoteWindow() && !isWebMode();
  const canUseIroh = !isWebMode();
  const folder = container ? ipcPath(localPath.trim()) : "";
  const scanned = containerFolder?.path === folder ? containerFolder : null;
  const containerConfigs = scanned?.configs ?? [];
  const config = containerConfigs.includes(pickedConfig) ? pickedConfig : containerConfigs[0];
  const name = wsl ? distro : iroh ? irohHost : ssh;
  // The host a listing is for; a settings reload can change it without a Select change.
  const browseTarget = `${kind}:${name}`;
  const currentTarget = useRef(browseTarget);
  useEffect(() => {
    currentTarget.current = browseTarget;
  }, [browseTarget]);
  useEffect(() => {
    if (listing) refocusList.current = listing.refocus;
    if (!refocusList.current) return;
    folderList.current?.querySelector("button")?.focus();
    if (!listing) refocusList.current = false;
  }, [listing]);
  const target: RemoteTarget = wsl
    ? { kind: "wsl", distro }
    : iroh
      ? { kind: "iroh", host: irohHost }
      : { kind: "ssh", config: ssh };
  const canSuggest = !container && !wsl && Boolean(name);

  const queryDirectories = async (value: string) => {
    const query = directoryQuery(value);
    if (!query) {
      suggestRun.current++;
      setSuggestions(null);
      return;
    }
    const run = ++suggestRun.current;
    const from = browseTarget;
    try {
      const entries = iroh
        ? await call(commands.irohBootstrapList(irohHost, query.dir))
        : await call(commands.remoteBootstrapList(ssh, query.dir));
      if (run !== suggestRun.current || from !== currentTarget.current) return;
      const folders = matchingDirectories(entries, query.prefix);
      setSuggestions(folders.length ? { typed: query.typed, query, folders, active: -1 } : null);
    } catch (e) {
      if (run !== suggestRun.current || from !== currentTarget.current) return;
      setSuggestions(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const changePath = (value: string) => {
    setPath(value);
    resetAutocomplete();
    setError(null);
    if (!canSuggest || busy || listing || !directoryQuery(value)) return;
    autocompleteTimer.current = setTimeout(() => {
      autocompleteTimer.current = undefined;
      void queryDirectories(value);
    }, AUTOCOMPLETE_DELAY);
  };

  const completeSuggestion = (current: Suggestions, index: number) => {
    const folder = current.folders[index];
    if (!folder) return;
    const value = completeDirectoryPath(current.query, folder.name);
    resetAutocomplete();
    setError(null);
    setPath(value);
  };
  const sshTarget = target;

  useEffect(() => {
    if (!absolutePath(folder)) return;
    let live = true;
    const timer = setTimeout(() => {
      void findDevContainerConfigs(folder).then(
        (configs) => live && setContainerFolder({ path: folder, configs }),
        (e: unknown) => live && setContainerFolder({ path: folder, configs: [], error: String(e) }),
      );
    }, 150);
    return () => {
      clearTimeout(timer);
      live = false;
    };
  }, [folder]);

  const changeFolder = (value: string) => {
    setLocalPath(value);
    setPickedConfig("");
    setError(null);
  };

  const browseLocal = async () => {
    setError(null);
    try {
      const picked = await open({ directory: true, defaultPath: absolutePath(folder) ? folder : undefined });
      if (picked) changeFolder(ipcPath(picked));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // The Windows folder dialog browses the distribution's share; the typed path stays when it can't open.
  const browseWsl = async () => {
    setError(null);
    try {
      const picked = await open({ directory: true, defaultPath: wslSharePath(distro) });
      if (!picked) return;
      const resolved = await commands.wslResolve(typeof picked === "string" ? picked : picked[0]!);
      if (!resolved || resolved.target.kind !== "wsl") {
        setError(tx("Choose a folder inside a WSL distribution."));
        return;
      }
      setDistro(resolved.target.distro);
      setPath(resolved.path);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const list = async (dir: string) => {
    const run = ++listingRun.current;
    resetAutocomplete();
    const refocus = !!folderList.current?.contains(document.activeElement);
    const before = path;
    const from = browseTarget;
    setError(null);
    setBusy(true);
    setListing({ dir, before, refocus });
    // Shown at once; the updates below leave alone a path typed while the listing runs.
    setPath(dir);
    try {
      const entries = iroh
        ? await call(commands.irohBootstrapList(irohHost, dir))
        : await call(commands.remoteBootstrapList(ssh, dir));
      if (run !== listingRun.current) return;
      if (from !== currentTarget.current) {
        setPath((p) => (p === dir ? before : p));
        return;
      }
      const shown = listedDirectory(dir, entries);
      setBrowse({ dir: shown, folders: browsableFolders(entries) });
      setPath((p) => (p === dir ? shown : p));
    } catch (e) {
      if (run !== listingRun.current) return;
      setPath((p) => (p === dir ? before : p));
      if (from === currentTarget.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (run === listingRun.current) {
        setBusy(false);
        setListing(null);
      }
    }
  };

  /** Drops the listing in progress and puts back the Project directory it replaced; the
   * request itself still runs to its end. */
  const cancelListing = () => {
    if (!listing) return;
    listingRun.current++;
    setBusy(false);
    setListing(null);
    setPath((p) => (p === listing.dir ? listing.before : p));
  };

  const resetBrowse = () => {
    cancelListing();
    resetAutocomplete();
    setBrowse(null);
  };

  const pairNewHost = async () => {
    const code = pairTicket.trim();
    if (!code) return;
    setError(null);
    setPairingBusy(true);
    try {
      const paired = await call(commands.irohPairHost(code));
      const updated = await commands.irohHosts();
      setIrohHosts(updated);
      setPickedIroh(paired.id);
      setPairTicket("");
      setPairingOpen(false);
      resetBrowse();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPairingBusy(false);
    }
  };

  const forgetHost = async () => {
    if (!irohHost) return;
    setError(null);
    setBusy(true);
    try {
      await call(commands.irohForgetHost(irohHost));
      const updated = await commands.irohHosts();
      setIrohHosts(updated);
      setPickedIroh(updated[0]?.id ?? "");
      resetBrowse();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    setError(null);
    setBusy(true);
    try {
      const dir = container ? folder : path.trim() || "~";
      const destination: RemoteTarget =
        container && config
          ? { kind: "devContainer", folder, config: devContainerTargetConfig(containerConfigs, config) }
          : sshTarget.kind === "ssh" && sshTarget.config.startsWith(LOCAL_SSH_PREFIX)
            ? { kind: "ssh", config: await ensureSshConfig() }
            : sshTarget;
      const opened = onConnect
        ? await onConnect(destination, dir)
        : destination.kind === "devContainer"
          ? await openDevContainer(dir, destination.config)
          : await openRemoteProject(destination, dir);
      if (opened) onClose();
      else setBusy(false);
    } catch (e) {
      if (!isCancelled(e)) setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const options = [
    ...configs.map((c) => ({
      value: c.id,
      verbatim: true,
      verbatimDetail: true,
      label: c.name.trim() || sshLabel(c),
      detail: sshLabel(c),
    })),
    ...localHosts
      .filter((host) => !existingSshConfig(configs, host.alias))
      .map((host) => ({
        value: localSshValue(host.alias),
        verbatim: true,
        verbatimDetail: true,
        label: host.alias,
        detail: sshConfigHostDetail(host),
      })),
  ];
  const irohOptions = irohHosts.map((h) => ({
    value: h.id,
    verbatim: true,
    verbatimDetail: true,
    label: h.name,
    detail: `${h.id.slice(0, 12)}…`,
  }));
  const ready = !busy && !pairingBusy && (container ? Boolean(config) : Boolean(name && path.trim()));
  const connecting = useRemoteProgress((s) => s.progress !== null);
  const visibleSuggestions = suggestions && suggestions.typed === path.trim() ? suggestions : null;
  const activeSuggestion =
    visibleSuggestions && visibleSuggestions.active >= 0
      ? `remote-dev-path-option-${visibleSuggestions.active}`
      : undefined;

  const onPathKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (container || e.nativeEvent.isComposing) return;
    const current = visibleSuggestions;
    if (!current) return;
    const count = current.folders.length;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSuggestions({ ...current, active: (current.active + 1) % count });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSuggestions({ ...current, active: current.active <= 0 ? count - 1 : current.active - 1 });
    } else if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      completeSuggestion(current, current.active >= 0 ? current.active : 0);
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      completeSuggestion(current, current.active >= 0 ? current.active : 0);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      resetAutocomplete();
    }
  };

  const configure = () =>
    standalone
      ? void call(commands.windowOpenSettings(SSH_SETTINGS_PAGE, false, windowBackgroundHex())).catch(() => {})
      : void executeAction("file.settings", SSH_SETTINGS_PAGE);

  return (
    <Frame
      standalone={standalone}
      onClose={onClose}
      buttons={[
        {
          label: connecting ? "Connecting…" : "Open",
          role: "default",
          disabled: !ready,
          onClick: () => void connect(),
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <form
        className={standalone ? `${styles.form} ${styles.windowForm}` : styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) void connect();
        }}
      >
        <p className={styles.hint}>
          {container
            ? tx("Select a local project folder to build or start its dev container.")
            : iroh
              ? tx(
                  "Connect directly to a paired OpenIDEA server over encrypted peer-to-peer QUIC without SSH or a VPN.",
                )
              : tx("The project runs on the remote host; the IDE backend is installed there on first use.")}
        </p>
        {(distros.length > 0 || canUseContainer || canUseIroh) && (
          <>
            <label className={styles.label}>{tx("Connect through:")}</label>
            <Select
              value={kind}
              options={[
                { value: "ssh", label: "SSH" },
                ...(canUseIroh ? [{ value: "iroh", label: "P2P (iroh)" }] : []),
                ...(distros.length ? [{ value: "wsl", label: "WSL" }] : []),
                ...(canUseContainer ? [{ value: "devContainer", label: "Dev Container" }] : []),
              ]}
              onChange={(k) => {
                setKind(k as RemoteTarget["kind"]);
                resetBrowse();
                setError(null);
                setPairingOpen(false);
              }}
              aria-label={tx("Connect through")}
            />
          </>
        )}
        {container ? null : wsl ? (
          <>
            <label className={styles.label}>{tx("WSL distribution:")}</label>
            <Select
              value={distro || null}
              options={distros.map((d) => ({ value: d, verbatim: true, label: d }))}
              onChange={setDistro}
              aria-label={tx("WSL distribution")}
            />
          </>
        ) : iroh ? (
          <>
            <label className={styles.label}>{tx("Paired P2P host:")}</label>
            <div className={styles.hostRow}>
              <Select
                className={styles.flexGrow}
                value={irohHost || null}
                options={irohOptions}
                placeholder={tx("No paired P2P hosts")}
                onChange={(id) => {
                  setPickedIroh(id);
                  resetBrowse();
                }}
                aria-label={tx("Paired P2P host")}
              />
              <Button onClick={() => setPairingOpen((v) => !v)} disabled={busy || pairingBusy}>
                {tx("Pair Host…")}
              </Button>
              {irohHost && (
                <Button onClick={() => void forgetHost()} disabled={busy || pairingBusy}>
                  {tx("Forget")}
                </Button>
              )}
            </div>
            {(pairingOpen || irohHosts.length === 0) && (
              <div className={styles.pairBox}>
                <p className={styles.pairHint}>
                  {tx(
                    "Run `openidea-server pair` on the remote host and paste the pairing code below. Paired desktops get IDE access and TCP port forwarding to any address reachable from the remote host (like SSH).",
                  )}
                </p>
                <div className={styles.pairRow}>
                  <Input
                    className={styles.flexGrow}
                    value={pairTicket}
                    spellCheck={false}
                    placeholder="openidea-pair:…"
                    aria-label={tx("Pairing code")}
                    disabled={pairingBusy}
                    onChange={(e) => setPairTicket(e.target.value)}
                  />
                  <Button disabled={pairingBusy || !pairTicket.trim()} onClick={() => void pairNewHost()}>
                    {pairingBusy ? tx("Pairing…") : tx("Pair")}
                  </Button>
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            <label className={styles.label}>{tx("SSH configuration:")}</label>
            <div className={styles.row}>
              <Select
                className={styles.grow}
                value={ssh || null}
                options={options}
                placeholder={tx("No SSH configurations")}
                onChange={(id) => {
                  setSsh(id);
                  resetBrowse();
                }}
                aria-label={tx("SSH configuration")}
              />
              <Button onClick={configure}>{tx("Configure…")}</Button>
            </div>
          </>
        )}
        <label className={styles.label} htmlFor="remote-dev-path">
          {tx("Project directory:")}
        </label>
        <div className={styles.row}>
          <Input
            id="remote-dev-path"
            className={styles.grow}
            data-autofocus
            value={container ? localPath : path}
            spellCheck={false}
            disabled={container && busy}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={visibleSuggestions !== null}
            aria-controls={visibleSuggestions ? suggestionListId : undefined}
            aria-activedescendant={activeSuggestion}
            onKeyDown={onPathKeyDown}
            onChange={(e) => (container ? changeFolder(e.target.value) : changePath(e.target.value))}
          />
          {/* SSH and P2P list over RPC; local and WSL folders open the desktop folder dialog. */}
          <Button
            disabled={busy || (!container && !name) || (!iroh && ssh.startsWith(LOCAL_SSH_PREFIX))}
            title={
              !iroh && ssh.startsWith(LOCAL_SSH_PREFIX) ? tx("Open the project once to import this host.") : undefined
            }
            onClick={() => void (container ? browseLocal() : wsl ? browseWsl() : list(path.trim() || "~"))}
          >
            {tx("Browse")}
          </Button>
        </div>
        {visibleSuggestions && (
          <ul id={suggestionListId} role="listbox" className={styles.folders} aria-label={tx("Directory suggestions")}>
            {visibleSuggestions.folders.map((folder, index) => (
              <li
                key={folder.path}
                id={`remote-dev-path-option-${index}`}
                role="option"
                aria-selected={index === visibleSuggestions.active}
                className={clsx(styles.folder, index === visibleSuggestions.active && styles.folderActive)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => completeSuggestion(visibleSuggestions, index)}
              >
                <Icon name="folder" />
                {folder.name}
              </li>
            ))}
          </ul>
        )}
        {container && containerConfigs.length > 1 && (
          <>
            <label className={styles.label}>{tx("Dev container configuration:")}</label>
            <Select
              value={config ?? null}
              options={containerConfigs.map((value) => ({ value, label: value, verbatim: true }))}
              disabled={busy}
              onChange={setPickedConfig}
              aria-label={tx("Dev container configuration")}
            />
          </>
        )}
        {container && folder && !absolutePath(folder) && (
          <p className={styles.hint}>{tx("Enter an absolute folder path.")}</p>
        )}
        {container && scanned && !scanned.error && !config && (
          <p className={styles.hint} role="status">
            {tx("No dev container configuration found in this folder.")}
          </p>
        )}
        {(browse || listing) && (
          <ul
            ref={folderList}
            className={styles.folders}
            aria-label={tx("Remote folders")}
            aria-busy={listing !== null}
          >
            {listing ? (
              // The old rows give way until the listing arrives, so a stale folder can't be clicked.
              <li className={styles.listing}>
                <Spinner size={12} />
                <span className={styles.flexGrow}>{tx`Loading ${listing.dir}…`}</span>
                <Button size="small" onClick={cancelListing}>
                  {tx("Cancel")}
                </Button>
              </li>
            ) : browse ? (
              <>
                {browse.dir !== "/" && (
                  <li>
                    <button type="button" className={styles.folder} onClick={() => void list(remoteParent(browse.dir))}>
                      <Icon name="folder" />
                      ..
                    </button>
                  </li>
                )}
                {browse.folders.map((f) => (
                  <li key={f.path}>
                    <button type="button" className={styles.folder} onClick={() => void list(f.path)}>
                      <Icon name="folder" />
                      {f.name}
                    </button>
                  </li>
                ))}
              </>
            ) : null}
          </ul>
        )}
        <ConnectProgress />
        {(error || (container && scanned?.error)) && (
          <div className={styles.error} role="alert">
            {error || scanned?.error}
          </div>
        )}
      </form>
    </Frame>
  );
}

/** The stage of the connection in progress (and how far a download / upload is). */
function ConnectProgress() {
  const tx = useTx();
  const progress = useRemoteProgress((s) => s.progress);
  if (!progress) return null;
  const percent = progress.fraction == null ? null : Math.round(progress.fraction * 100);
  return (
    <div className={styles.progress} role="status">
      <div className={styles.progressLine}>
        <Spinner size={12} />
        <span>{tx(stageLabel(progress.stage))}</span>
        {percent != null && <span className={styles.percent}>{percent}%</span>}
      </div>
      <ProgressBar value={progress.fraction} aria-label={tx(stageLabel(progress.stage))} />
    </div>
  );
}
