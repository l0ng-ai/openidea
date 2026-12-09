import { useCallback, useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { call, commands } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { Button, Dialog } from "@/ui";
import type { MobilePairSessionInfo, MobilePairStatus, PairedMobileDevice } from "@/bindings";
import styles from "./PairMobileDialog.module.css";

interface MobilePairDialogStore {
  open: boolean;
  setOpen: (open: boolean) => void;
}

export const useMobilePairDialog = create<MobilePairDialogStore>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));

export function openMobilePairDialog() {
  useMobilePairDialog.getState().setOpen(true);
}

function QrSvg({ size, modules, label }: { size: number; modules: string; label: string }) {
  const quiet = 2;
  const viewSize = size + quiet * 2;
  const pathData = useMemo(() => {
    const parts: string[] = [];
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (modules.charCodeAt(y * size + x) === 49) {
          parts.push(`M${x + quiet},${y + quiet}h1v1h-1z`);
        }
      }
    }
    return parts.join("");
  }, [size, modules]);

  return (
    <svg
      className={styles.qrSvg}
      viewBox={`0 0 ${viewSize} ${viewSize}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label={label}
    >
      <path d={pathData} fill="currentColor" />
    </svg>
  );
}

export function PairMobileDialogHost() {
  const open = useMobilePairDialog((s) => s.open);
  const setOpen = useMobilePairDialog((s) => s.setOpen);
  return open ? <PairMobileDialog onClose={() => setOpen(false)} /> : null;
}

export function PairMobileDialog({ onClose }: { onClose: () => void }) {
  const tx = useTx();
  const [session, setSession] = useState<MobilePairSessionInfo | null>(null);
  const [status, setStatus] = useState<MobilePairStatus | null>(null);
  const [devices, setDevices] = useState<PairedMobileDevice[]>([]);
  const [mode, setMode] = useState<"direct" | "sshFallback">("direct");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadDevices = useCallback(async () => {
    try {
      const list = await call(commands.mobilePairedDevices());
      setDevices(list);
    } catch {
      // Ignore transient errors while reading authorized_keys.
    }
  }, []);

  const startSession = useCallback(async () => {
    try {
      const info = await call(commands.mobilePairStart(null, 120));
      setError(null);
      setCopied(false);
      setSession(info);
      setStatus({ sessionId: info.sessionId, state: { state: "waiting", expires_at_ms: info.expiresAtMs } });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    let active = true;
    void call(commands.mobilePairStart(null, 120))
      .then((info) => {
        if (!active) return;
        setSession(info);
        setStatus({ sessionId: info.sessionId, state: { state: "waiting", expires_at_ms: info.expiresAtMs } });
      })
      .catch((e: unknown) => {
        if (!active) return;
        setError(e instanceof Error ? e.message : String(e));
      });
    void call(commands.mobilePairedDevices())
      .then((list) => {
        if (active) setDevices(list);
      })
      .catch(() => {});
    return () => {
      active = false;
      void call(commands.mobilePairCancel()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!session) return;
    const poll = window.setInterval(() => {
      setNowMs(Date.now());
      void call(commands.mobilePairStatus())
        .then((next) => {
          setStatus(next);
          if (next.state.state === "paired") {
            void loadDevices();
          }
        })
        .catch(() => {});
    }, 1000);
    return () => window.clearInterval(poll);
  }, [session, loadDevices]);

  const remainingSec =
    session && session.expiresAtMs !== null
      ? Math.min(120, Math.max(0, Math.ceil((session.expiresAtMs - nowMs) / 1000)))
      : 0;
  const activeUri = session ? (mode === "direct" ? session.pairUri : session.sshFallbackUri) : "";
  const qrSize = session ? (mode === "direct" ? session.qrSize : session.fallbackQrSize) : 0;
  const qrModules = session ? (mode === "direct" ? session.qrModules : session.fallbackQrModules) : "";

  const copyUri = async () => {
    if (!activeUri) return;
    try {
      await navigator.clipboard.writeText(activeUri);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be restricted in headless contexts.
    }
  };

  const revoke = async (deviceId: string) => {
    try {
      await call(commands.mobileRevokeDevice(deviceId));
      await loadDevices();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const stateKind = status?.state.state ?? "idle";
  const pairedDeviceName = status?.state.state === "paired" ? status.state.device.name : "";
  const statusClass =
    stateKind === "paired"
      ? `${styles.statusBanner} ${styles.statusSuccess}`
      : stateKind === "failed" || stateKind === "expired" || error
        ? `${styles.statusBanner} ${styles.statusError}`
        : styles.statusBanner;

  const statusText = error
    ? error
    : stateKind === "paired"
      ? tx`Paired ${pairedDeviceName} — listener closed`
      : stateKind === "expired"
        ? tx("QR code expired. Generate a new code to pair.")
        : stateKind === "failed" && status?.state.state === "failed"
          ? status.state.message
          : tx("Waiting for OpenIDEA Mobile scan…");

  return (
    <Dialog
      open
      title={tx("Pair Mobile over SSH")}
      onClose={onClose}
      width={540}
      buttons={[
        { label: "New QR Code", onClick: () => void startSession() },
        { label: "Close", role: "cancel" },
      ]}
    >
      <div className={styles.container}>
        <p className={styles.intro}>
          {tx(
            "Scan this QR code in OpenIDEA Mobile to pin this machine's SSH host fingerprint and deploy your phone's public key directly over SSH. No account or relay server is used.",
          )}
        </p>

        <div className={styles.modeBar}>
          <div className={styles.segmented} role="group" aria-label={tx("Pairing mode")}>
            <button
              type="button"
              className={styles.segButton}
              aria-pressed={mode === "direct"}
              onClick={() => setMode("direct")}
            >
              {tx("1-Scan Key Deploy")}
            </button>
            <button
              type="button"
              className={styles.segButton}
              aria-pressed={mode === "sshFallback"}
              onClick={() => setMode("sshFallback")}
            >
              {tx("Zero-Port SSH URI")}
            </button>
          </div>
          <div className={styles.uriActions}>
            <Button variant="secondary" size="small" onClick={() => void copyUri()} disabled={!activeUri}>
              {copied ? tx("Copied") : tx("Copy URI")}
            </Button>
          </div>
        </div>

        {session && (
          <div className={styles.qrLayout}>
            <div className={styles.qrFrame}>
              <QrSvg size={qrSize} modules={qrModules} label={tx("Mobile pairing QR code")} />
            </div>
            <div className={styles.metaPanel}>
              <div className={styles.metaRow}>
                <span className={styles.metaLabel}>{tx("Machine")}</span>
                <span className={styles.metaValue}>{session.label}</span>
              </div>
              <div className={styles.metaRow}>
                <span className={styles.metaLabel}>{tx("SSH Target")}</span>
                <span className={styles.metaValue}>
                  {`${session.user}@${session.hosts[0] ?? "localhost"}:${session.sshPort}`}
                </span>
              </div>
              <div className={styles.metaRow}>
                <span className={styles.metaLabel}>{tx("Host Fingerprint")}</span>
                <span className={styles.metaValue}>{session.hostFingerprint}</span>
              </div>
            </div>
          </div>
        )}

        <div className={statusClass} role="status">
          <span>{statusText}</span>
          {stateKind === "waiting" && <span>{`${remainingSec}s`}</span>}
        </div>

        <div className={styles.devicesSection}>
          <div className={styles.devicesHeader}>{tx("Paired Mobile Devices")}</div>
          {devices.length === 0 ? (
            <div className={styles.emptyDevices}>{tx("No mobile devices paired yet.")}</div>
          ) : (
            <div className={styles.deviceList}>
              {devices.map((dev) => (
                <div key={dev.id} className={styles.deviceRow}>
                  <div className={styles.deviceInfo}>
                    <span className={styles.deviceName}>{dev.name}</span>
                    <span className={styles.deviceFp}>{`${dev.keyType} · ${dev.fingerprint}`}</span>
                  </div>
                  <Button variant="secondary" size="small" onClick={() => void revoke(dev.id)}>
                    {tx("Revoke")}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}
