import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import clsx from "clsx";
import { tx, useTx } from "@/platform/i18n";
import { invokeRuntime } from "@/platform/tauriCore";
import { Button, Icon, Input, RadioGroup, Spinner } from "@/ui";
import { cancelPhoneConnect, phoneError, type PhoneSession } from "./route";
import { CameraDenied, cancelScan, scanPairingCode } from "./scan";
import gate from "./PhoneGate.module.css";
import styles from "./SshSetup.module.css";

interface Props {
  server: boolean;
  onConnected: (session: PhoneSession) => void;
  onCancel: () => void;
  onPair: () => void;
}

type Key = "phone" | "work";
interface KeyInfo {
  publicKey: string;
  algorithm: string;
  store: string;
}
interface Probe {
  fingerprint: string;
  saved: string | null;
  desktop: string | null;
}

function explanation(kind: string) {
  switch (kind) {
    case "sshKeyUnavailable":
      return tx("Secure SSH key storage is unavailable. Unlock this phone or use P2P.");
    case "invalidInput":
      return tx("Check the SSH host, port and user.");
    case "sshUnreachable":
      return tx("Cannot reach SSH. Check the host, port and network, or use P2P.");
    case "sshAuth":
      return tx("SSH sign-in failed. Authorize the selected public key for this user, or use P2P.");
    case "sshBackend":
      return tx("Add a compatible openidea-server to the SSH account’s PATH on Linux or macOS, or use P2P.");
    case "sshDesktop":
      return tx(
        "Keep OpenIDEA running on macOS or Linux. SSH must allow Unix socket forwarding for this account. Otherwise use P2P.",
      );
    case "sshTicket":
      return tx("Get a new code from Tools › Pair Mobile Device… on the running desktop.");
    case "sshDesktopMismatch":
      return tx("The connected host doesn’t match the pairing code.");
    case "sshNotRunning":
      return tx("The server is stopped. Start the installed OpenIDEA server for this user?");
    case "io":
      return tx("Cannot read or save SSH connections on this phone.");
    case "camera":
      return tx("OpenIDEA can't use the camera. Allow it in Settings, or paste the pairing code.");
    default:
      return tx("Could not finish SSH setup. Check the connection or use P2P.");
  }
}

function PublicKey({ value }: { value: string }) {
  const t = useTx();
  const [result, setResult] = useState<"copied" | "manual">();
  async function share() {
    setResult(undefined);
    try {
      if (navigator.share) {
        await navigator.share({ text: value });
      } else {
        await navigator.clipboard.writeText(value);
        setResult("copied");
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) setResult("manual");
    }
  }
  return (
    <>
      <Button className={styles.link} variant="ghost" icon="copy" onClick={() => void share()}>
        Share Public Key
      </Button>
      {result === "copied" && <p role="status">{t("Public key copied.")}</p>}
      {result === "manual" && (
        <div className={gate.step}>
          <p role="status">{t("Select and copy this public key.")}</p>
          <code className={styles.fingerprint} tabIndex={0}>
            {value}
          </code>
        </div>
      )}
    </>
  );
}

type Task = "probe" | "connect" | "scan";

export function SshSetup({ server, onCancel, onConnected, onPair }: Props) {
  const t = useTx();
  const [host, setHost] = useState("");
  const [port, setPort] = useState("22");
  const [user, setUser] = useState("");
  const [key, setKey] = useState<Key>("phone");
  const [choosing, setChoosing] = useState(false);
  const keyToggle = useRef<HTMLButtonElement>(null);
  const [info, setInfo] = useState<KeyInfo>();
  const [retry, setRetry] = useState(0);
  const [code, setCode] = useState("");
  const [pin, setPin] = useState<Probe>();
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState<Task>();
  const [copied, setCopied] = useState<boolean>();
  const feedback = useRef<HTMLDivElement>(null);
  const current = useRef<{ task: Task } | null>(null);
  const changed = problem === "sshHostKeyChanged" || (!!pin?.saved && pin.saved !== pin.fingerprint);
  const stopped = server && problem === "sshNotRunning";
  const validPort = /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535;
  const ready = !!(host.trim() && validPort && user.trim() && info && (server || code.trim()));

  useEffect(() => {
    let live = true;
    void invokeRuntime<KeyInfo>("phone_ssh_info", { key }).then(
      (result) => {
        if (live) setInfo(result);
      },
      () => {
        if (live) setProblem("sshKeyUnavailable");
      },
    );
    return () => {
      live = false;
    };
  }, [key, retry]);

  const stop = useCallback(() => {
    const task = current.current?.task;
    current.current = null;
    if (task === "scan") cancelScan();
    else if (task) void cancelPhoneConnect().catch(() => {});
  }, []);
  useEffect(() => stop, [stop]);
  useEffect(() => {
    if (pin || problem) feedback.current?.focus();
  }, [pin, problem]);

  function edit() {
    setPin(undefined);
    setProblem("");
    setCopied(undefined);
  }

  function cancel() {
    stop();
    setBusy(undefined);
    onCancel();
  }

  async function run(task: Task, start = false) {
    if (current.current || changed || (task !== "scan" && (!ready || start !== stopped))) return;
    const operation = { task };
    current.current = operation;
    setBusy(task);
    setChoosing(false);
    setProblem("");
    const address = { host: host.trim(), port: Number(port), user: user.trim() };
    const ticket = server ? null : code.trim();
    try {
      if (task === "scan") {
        const value = await scanPairingCode();
        if (current.current === operation && value) setCode(value.trim());
      } else if (task === "probe") {
        const result = await invokeRuntime<Probe>("phone_ssh_probe", { address, ticket });
        if (current.current === operation) setPin(result);
      } else if (pin) {
        const session = await invokeRuntime<PhoneSession>("phone_ssh_pair", {
          request: { address, key, fingerprint: pin.fingerprint, server, start, ticket },
        });
        if (current.current !== operation) return;
        current.current = null;
        setBusy(undefined);
        onConnected(session);
      }
    } catch (error) {
      if (current.current !== operation) return;
      const kind = error && typeof error === "object" && "kind" in error ? String(error.kind) : "failed";
      if (kind === "sshHostKeyChanged") {
        // The key can change between the fingerprint check and the second, pinned handshake.
        const [saved, fingerprint] = phoneError(error).match(/SHA256:[A-Za-z0-9+/]{43}/g) ?? [];
        if (saved && fingerprint) setPin({ saved, fingerprint, desktop: null });
      } else if (kind === "sshTicket" || kind === "sshDesktopMismatch") {
        setPin(undefined);
        setCode("");
      }
      setProblem(error instanceof CameraDenied ? "camera" : kind);
    } finally {
      if (current.current === operation) {
        current.current = null;
        setBusy(undefined);
      }
    }
  }

  if (busy === "scan") {
    return (
      <div className={clsx(gate.scanner, styles.scanner)}>
        <div className={gate.viewfinder} />
        <p className={gate.scannerHint}>{t("Point the camera at the QR code on your computer.")}</p>
        <Button onClick={cancelScan}>Cancel</Button>
      </div>
    );
  }

  const keyName = key === "phone" ? t("This phone") : t("Work key");
  const locked = !!busy || changed;
  const keyUnavailable = problem === "sshKeyUnavailable";
  const submit = !pin ? t("Verify Host Key") : server ? t("Trust and Connect") : t("Trust and Join");
  function field(value: string, set: (next: string) => void) {
    return {
      value,
      readOnly: locked,
      required: true,
      onChange(event: ChangeEvent<HTMLInputElement>) {
        edit();
        set(event.currentTarget.value);
      },
    };
  }

  function retryKey() {
    edit();
    setInfo(undefined);
    setRetry((n) => n + 1);
  }

  async function copyDetails() {
    if (!pin?.saved) return;
    try {
      await navigator.clipboard.writeText(
        `${host.trim()}:${port}\n${t("Saved fingerprint")}: ${pin.saved}\n${t("Received fingerprint")}: ${pin.fingerprint}`,
      );
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <form
      className={clsx(gate.form, styles.form)}
      onSubmit={(event) => {
        event.preventDefault();
        void run(pin ? "connect" : "probe");
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.key !== "Escape") return;
        event.preventDefault();
        if (choosing) {
          setChoosing(false);
          keyToggle.current?.focus();
        } else cancel();
      }}
    >
      {!keyUnavailable && (
        <>
          <div className={styles.address}>
            <label className={gate.step}>
              {t("Host")}
              <Input {...field(host, setHost)} inputMode="url" enterKeyHint="next" />
            </label>
            <label className={gate.step}>
              {t("Port")}
              <Input {...field(port, setPort)} autoSelect inputMode="numeric" maxLength={5} invalid={!validPort} />
            </label>
          </div>
          <label className={gate.step}>
            {t("User")}
            <Input {...field(user, setUser)} />
          </label>
          <div>
            <Button
              ref={keyToggle}
              className={styles.key}
              variant="ghost"
              disabled={locked}
              aria-expanded={choosing}
              aria-description={info?.store}
              onClick={() => setChoosing(!choosing)}
            >
              <Icon name="lock" size={18} />
              <strong>{t("SSH Key")}</strong>
              <span>{info ? `${keyName} · ${info.algorithm}` : keyName}</span>
              <Icon name={choosing ? "chevron-up" : "chevron-down"} size={14} />
            </Button>
            {choosing && (
              <RadioGroup<Key>
                inline
                className={styles.keys}
                aria-label="SSH Key"
                value={key}
                options={[
                  { value: "phone", label: "This phone" },
                  { value: "work", label: "Work key" },
                ]}
                onChange={(next) => {
                  edit();
                  setKey(next);
                  setInfo(undefined);
                }}
              />
            )}
            {info ? <PublicKey key={info.publicKey} value={info.publicKey} /> : <Spinner label={t("Loading…")} />}
          </div>
          {!server && !pin && (
            <div className={gate.step}>
              <p>{t("On your computer, open OpenIDEA and choose Tools › Pair Mobile Device…")}</p>
              <label className={gate.step}>
                {t("Pairing code")}
                <Input {...field(code, setCode)} type="password" placeholder="Paste a one-time code" />
              </label>
              <Button icon="mobile" disabled={locked} onClick={() => void run("scan")}>
                Scan QR Code
              </Button>
            </div>
          )}
        </>
      )}
      {(pin || problem) && (
        <div className={clsx(gate.step, styles.feedback)} ref={feedback} tabIndex={-1}>
          {changed ? (
            <>
              <div className={clsx(gate.tip, styles.error)} role="alert">
                <Icon name="error" size={17} />
                <div>
                  <strong>{t("Host key changed")}</strong>
                  <p>{t("Connection stopped. Check with the server owner before trusting a different key.")}</p>
                </div>
              </div>
              {pin?.saved && (
                <>
                  <strong>{t("Saved fingerprint")}</strong>
                  <code className={styles.fingerprint}>{pin.saved}</code>
                  <strong>{t("Received fingerprint")}</strong>
                  <code className={styles.fingerprint}>{pin.fingerprint}</code>
                </>
              )}
              {copied !== undefined && (
                <p role="status">{copied ? t("Copied") : t("Select the fingerprints to copy them.")}</p>
              )}
            </>
          ) : (
            <>
              {pin && (
                <>
                  <strong>{t("Verify Host Key")}</strong>
                  <p>
                    {pin.desktop
                      ? t`Compare this fingerprint with the one shown on ${pin.desktop}.`
                      : t("Compare this fingerprint with the one shown on the server.")}
                  </p>
                  <code className={styles.fingerprint}>{pin.fingerprint}</code>
                </>
              )}
              {problem && (
                <div className={clsx(gate.tip, !stopped && styles.error)} role="alert">
                  <Icon name={stopped ? "info" : "error"} size={17} />
                  <span>{explanation(problem)}</span>
                </div>
              )}
            </>
          )}
        </div>
      )}
      {!changed &&
        !problem &&
        (server ? (
          <p>{t("OpenIDEA will ask before starting a server. Nothing is installed automatically.")}</p>
        ) : (
          <div className={gate.tip}>
            <Icon name="info" size={17} />
            <div>
              <strong>{t("Join the running session only")}</strong>
              <p>{t("OpenIDEA must allow this phone. SSH access alone won’t open a desktop session.")}</p>
            </div>
          </div>
        ))}
      {problem && !changed && (
        <Button variant="ghost" className={styles.link} icon="p2p" onClick={onPair}>
          Use P2P
        </Button>
      )}
      <div className={clsx(gate.actions, styles.actions)}>
        {changed ? (
          <>
            {pin?.saved && <Button onClick={() => void copyDetails()}>Copy Details</Button>}
            <Button onClick={cancel} variant="primary">
              Close
            </Button>
          </>
        ) : (
          <>
            <Button onClick={cancel}>Cancel</Button>
            {keyUnavailable ? (
              <Button onClick={retryKey}>Retry</Button>
            ) : stopped ? (
              <Button variant="primary" onClick={() => void run("connect", true)}>
                Start Server and Connect
              </Button>
            ) : (
              <Button type="submit" variant="primary" disabled={!ready || !!busy}>
                {busy ? <Spinner label={busy === "probe" ? t("Checking host key…") : t("Connecting…")} /> : submit}
              </Button>
            )}
          </>
        )}
      </div>
    </form>
  );
}
