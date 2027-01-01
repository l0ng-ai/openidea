import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { Button, Icon, IconButton, Input, Spinner, T, type IconName } from "@/ui";
import { tx, useTx } from "@/platform/i18n";
import { basename, dirname } from "@/platform/project";
import type { RemoteEntry } from "@/platform/ipc";
import { CameraDenied, cancelScan, scanPairingCode } from "./scan";
import { SshSetup } from "./SshSetup";
import { cancelPhoneConnect, invokeOn, phoneError, phonePair, previewPairing, type PhoneSession } from "./route";
import { Sheet, Transport } from "./WorkspaceViews";
import type { PhoneHost } from "@/platform/phoneWorkspace";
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
      <IconButton icon="chevron-left" iconSize={18} title="Back" data-back="" onClick={back} />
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
  detail?: string;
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
        {detail && <span>{detail}</span>}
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

function PairingHelp({ onDismiss }: { onDismiss: () => void }) {
  const t = useTx();
  return (
    <Sheet title={t("Where do I find my QR code?")} onDismiss={onDismiss}>
      <div className={styles.helpBody}>
        <section className={styles.helpSection}>
          <h3>
            <T>Desktop</T>
          </h3>
          <p>
            <T>On your computer, open OpenIDEA and choose Tools › Pair Mobile Device…</T>
          </p>
          <Tip>
            <T>Keep OpenIDEA running. P2P shares the desktop’s open projects and unsaved edits.</T>
          </Tip>
        </section>
        <section className={styles.helpSection}>
          <h3>
            <T>Remote Server</T>
          </h3>
          <p>
            <T>Use a code from the remote host menu in OpenIDEA, or run these commands on the server.</T>
          </p>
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
        </section>
        <Tip>
          <T>P2P uses iroh. The connection is encrypted, even when it uses a relay.</T>
        </Tip>
      </div>
    </Sheet>
  );
}

interface ConnectProps {
  onCancel?: () => void;
  onConnected: (session: PhoneSession) => void;
}
export function AddConnection({ onCancel, onConnected }: ConnectProps) {
  const t = useTx();
  const [ssh, setSsh] = useState(false);
  const [manual, setManual] = useState(false);
  const [help, setHelp] = useState(false);
  const [code, setCode] = useState("");
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof previewPairing>>>();
  const [error, setError] = useState("");
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const attempt = useRef(0);
  const feedback = useRef<HTMLParagraphElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (error) feedback.current?.focus();
  }, [error]);
  useEffect(() => {
    if (manual && !preview && !error) codeInput.current?.focus();
  }, [manual, preview, error]);
  const back = () => {
    if (scanning) {
      cancelScan();
      return;
    }
    if (busy) {
      attempt.current++;
      setBusy(false);
      void cancelPhoneConnect().catch((e: unknown) => setError(phoneError(e)));
    } else if (preview) {
      setPreview(undefined);
      setManual(true);
    } else if (ssh) {
      setSsh(false);
      setError("");
    } else onCancel?.();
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
      if (id === attempt.current) {
        setManual(true);
        setError(
          e && typeof e === "object" && "kind" in e && e.kind === "invalidInput"
            ? t("This isn’t an OpenIDEA pairing code. Scan or paste a new code.")
            : phoneError(e),
        );
      }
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
      if (id === attempt.current) {
        setManual(true);
        setError(
          e instanceof CameraDenied
            ? t("OpenIDEA can't use the camera. Allow it in Settings, or paste the pairing code.")
            : phoneError(e),
        );
      }
    } finally {
      if (id === attempt.current) setScanning(false);
    }
  }
  async function pair() {
    if (busy || !preview?.deviceName.trim()) return;
    const id = ++attempt.current;
    setBusy(true);
    setError("");
    try {
      const session = await phonePair(code.trim(), preview.deviceName.trim());
      if (id === attempt.current) {
        if (session.id !== preview.id) throw new Error(t("The connected host doesn’t match the pairing code."));
        onConnected(session);
      }
    } catch (e) {
      if (id !== attempt.current) return;
      if (e && typeof e === "object" && "kind" in e && e.kind === "permissionDenied") {
        setPreview(undefined);
        setCode("");
        setManual(true);
        setError(t("Pairing code invalid or expired. Request a new code on the computer or server and try again."));
      } else if (e && typeof e === "object" && "kind" in e && e.kind === "invalidDeviceName") {
        setError(t("Use a device name of up to 64 characters without control characters."));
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
      {ssh || preview || onCancel ? (
        <PageBar title={ssh ? t("Connect via SSH") : t("Add Connection")} back={back} />
      ) : (
        <PhoneBrand />
      )}
      <div className={styles.panel}>
        {ssh ? (
          <SshSetup
            onConnected={onConnected}
            onCancel={back}
            onPair={() => {
              setSsh(false);
              setError("");
            }}
          />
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
                    <Transport kind="iroh" />
                  </div>
                  <code className={styles.endpoint}>{preview.id}</code>
                  <p>
                    <T>
                      Only pair a host you trust. This phone will have access to its projects, terminals and agents.
                    </T>
                  </p>
                </div>
                <div className={styles.step}>
                  <label className={styles.step}>
                    <T>Device name</T>
                    <Input
                      value={preview.deviceName}
                      onChange={(e) => setPreview({ ...preview, deviceName: e.currentTarget.value })}
                      maxLength={64}
                      autoComplete="off"
                      enterKeyHint="go"
                      readOnly={busy}
                      aria-describedby="pair-device-name-hint"
                    />
                  </label>
                  <p id="pair-device-name-hint">
                    <T>This name appears in the host’s paired devices list.</T>
                  </p>
                </div>
                <div className={styles.codeEntry}>
                  {error && (
                    <p ref={feedback} role="alert" tabIndex={-1} className={styles.error}>
                      {error}
                    </p>
                  )}
                  <div className={styles.actions}>
                    {busy ? (
                      <Button onClick={back}>
                        <T>Cancel</T>
                      </Button>
                    ) : (
                      <Button
                        onClick={() => {
                          setPreview(undefined);
                          setManual(true);
                        }}
                      >
                        <T>Use Another Code</T>
                      </Button>
                    )}
                    <Button
                      type="submit"
                      variant="primary"
                      disabled={busy || !code.trim() || !preview.deviceName.trim()}
                    >
                      {busy ? <Spinner /> : <T>Pair</T>}
                    </Button>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className={styles.step}>
                  <h2>
                    <T>Pair a computer or server</T>
                  </h2>
                  <p>
                    <T>Scan a QR code from OpenIDEA on your computer or server. No account required.</T>
                  </p>
                </div>
                <div className={styles.pairPrimary}>
                  <Button
                    className={styles.scanButton}
                    variant={manual && code.trim() ? "secondary" : "primary"}
                    icon="mobile"
                    disabled={busy}
                    onClick={() => void scan()}
                  >
                    <T>Scan QR Code</T>
                  </Button>
                  {!manual ? (
                    <>
                      <Button
                        className={styles.manualToggle}
                        variant="ghost"
                        disabled={busy}
                        onClick={() => {
                          setManual(true);
                          setError("");
                        }}
                      >
                        <T>Enter pairing code manually</T>
                      </Button>
                      {error && (
                        <p ref={feedback} role="alert" tabIndex={-1} className={styles.error}>
                          {error}
                        </p>
                      )}
                    </>
                  ) : (
                    <div className={styles.manualEntry}>
                      {error && (
                        <p ref={feedback} role="alert" tabIndex={-1} className={styles.error}>
                          {error}
                        </p>
                      )}
                      <label>
                        <T>Pairing code</T>
                        <Input
                          ref={codeInput}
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
                      <div className={styles.actions}>
                        {busy && (
                          <Button onClick={back}>
                            <T>Cancel</T>
                          </Button>
                        )}
                        <Button type="submit" variant="primary" disabled={busy || !code.trim()}>
                          {busy ? <Spinner /> : <T>Continue</T>}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
                <div className={styles.secondaryChoices}>
                  <Choice
                    icon="remote"
                    title={t("Connect via SSH")}
                    detail={t("Connect directly to openidea-server over SSH.")}
                    onClick={() => {
                      setSsh(true);
                      setError("");
                    }}
                  />
                  <Choice icon="help" title={t("Where do I find my QR code?")} onClick={() => setHelp(true)} />
                </div>
              </>
            )}
          </form>
        )}
      </div>
      {help && <PairingHelp onDismiss={() => setHelp(false)} />}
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
      <PageBar title={t("Open Project")} detail={host.name} back={onBack} />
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
              <T>Open Project</T>
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}
