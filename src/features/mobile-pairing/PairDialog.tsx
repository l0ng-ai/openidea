import { useEffect, useState } from "react";
import { call, commands, onIdeEvent, type MobileDevice, type RemoteSession } from "@/platform/ipc";
import { remoteInvoke, useRemote } from "@/platform/remote";
import { formatDateTime } from "@/platform/dateFormat";
import { tx, useTx } from "@/platform/i18n";
import { hostLabels } from "@/platform/phoneWorkspace";
import { Button, copyText, Dialog, Icon, T } from "@/ui";
import { Spinner } from "@/ui/Spinner";
import { notifications } from "@/workbench/contributions";
import { closePairDialog, countdown, pairingHost, remoteDevices, usePairDialog, type Pairing } from "./model";
import styles from "./PairDialog.module.css";

export function PairHost() {
  const { open, remote } = usePairDialog();
  useEffect(() => {
    if (!remote) return;
    // Leave reconnection to the remote window's existing Reconnect flow.
    return useRemote.subscribe(() => {
      if (pairingHost() !== remote) closePairDialog();
    });
  }, [remote]);
  return open ? <PairDialog key={remote ? "remote" : "desktop"} remote={remote} /> : null;
}

function errorText(error: unknown) {
  return error && typeof error === "object" && "message" in error ? String(error.message) : String(error);
}

function PairDialog({ remote }: { remote: RemoteSession | null }) {
  const t = useTx();
  const title = remote ? tx`Pair Mobile Device with ${remote.host}` : t("Pair Mobile Device with This Computer");
  const devicesTitle = remote ? tx`Devices Paired with ${remote.host}` : t("Paired Devices");
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [left, setLeft] = useState(0);
  const [devices, setDevices] = useState<MobileDevice[] | null>(null);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [revision, refresh] = useState(0);
  const [paired, setPaired] = useState<Pick<MobileDevice, "id" | "name"> | null>(null);
  const requestId = pairing?.requestId;
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    const load = async () => {
      if (remote && pairingHost() !== remote) return;
      try {
        const list = remote ? await remoteDevices() : await call(commands.mobileDevices());
        if (!live) return;
        setDevices(list);
        setDeviceError(null);
        if (remote && requestId !== undefined && !paired && pairingHost() === remote) {
          const result = await remoteInvoke<Pick<MobileDevice, "id" | "name"> | null>("pair_result", { requestId });
          if (live && result) setPaired(result);
        }
      } catch (e) {
        if (live) setDeviceError(errorText(e));
      }
      if (live && remote) timer = window.setTimeout(load, 2000);
    };
    void load();
    const off = remote ? undefined : onIdeEvent("mobileDevicesChanged", () => void load());
    return () => {
      live = false;
      window.clearTimeout(timer);
      off?.();
    };
  }, [remote, revision, requestId, paired]);

  const remove = async (id: string) => {
    try {
      if (remote) {
        if (pairingHost() !== remote) return;
        await remoteInvoke("phone_revoke", { device: id });
      } else {
        await call(commands.mobileDeviceRemove(id));
      }
      refresh((n) => n + 1);
    } catch (e) {
      notifications().notify({ level: "error", title, body: errorText(e) });
    }
  };

  const [attempt, setAttempt] = useState(0);
  const newCode = () => {
    setPairing(null);
    setPaired(null);
    setError(null);
    setAttempt((n) => n + 1);
  };
  useEffect(() => {
    let live = true;
    const start = async () => {
      if (!live || (remote && pairingHost() !== remote)) return;
      try {
        const p: Pairing = remote
          ? await remoteInvoke<Pairing>("pair_mobile_start")
          : await call(commands.mobilePair());
        if (!live) {
          if (remote && pairingHost() === remote) await remoteInvoke("pair_mobile_cancel", { requestId: p.requestId });
          return;
        }
        setPairing(p);
        setLeft(p.expiresInSecs);
      } catch (e) {
        if (live) setError(errorText(e));
        else if (remote && pairingHost() === remote)
          notifications().notify({ level: "error", title: remote.host, body: errorText(e) });
      }
    };
    queueMicrotask(() => void start());
    return () => {
      live = false;
    };
  }, [attempt, remote]);
  useEffect(() => {
    if (!pairing || paired) return;
    const started = Date.now();
    const timer = window.setInterval(() => {
      setLeft(Math.max(0, pairing.expiresInSecs - (Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [pairing, paired]);

  const close = () => {
    const report = (e: unknown) => notifications().notify({ level: "error", title, body: errorText(e) });
    if (!remote) {
      void call(commands.mobileCancelPairing()).catch(report);
    } else if (requestId !== undefined && !paired && pairingHost() === remote) {
      void remoteInvoke("pair_mobile_cancel", { requestId }).catch(report);
    }
    closePairDialog();
  };
  const expired = pairing !== null && left <= 0;
  const labels = hostLabels(devices ?? []);
  const name = paired && labels.get(paired.id);

  return (
    <Dialog
      open
      onClose={close}
      title={title}
      width={460}
      buttons={[{ label: "Close", role: "cancel", autoFocus: true }]}
    >
      <div className={styles.content}>
        <div className={styles.pair}>
          <div className={styles.code}>
            {error || expired || paired ? (
              <Button onClick={newCode}>{error ? t("Try Again") : t("New Code")}</Button>
            ) : pairing ? (
              <img
                className={styles.qr}
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairing.qrSvg)}`}
                alt={t("Pairing QR code")}
              />
            ) : (
              <Spinner label="Creating a pairing code" />
            )}
          </div>
          <div className={styles.steps}>
            {error ? (
              <p role="alert" className={styles.error}>
                {error}
              </p>
            ) : (
              <p className={styles.lead} role="status">
                {paired && remote
                  ? name && tx`${name} paired with ${remote.host}.`
                  : t("Open OpenIDEA on your phone and scan this code.")}
              </p>
            )}
            <p className={styles.hint}>
              {remote
                ? tx`Your phone connects directly to ${remote.host}. This computer can be off while OpenIDEA Server is running on the host.`
                : t("The phone works with this computer's projects, agents, databases and repositories.")}
            </p>
            <p className={styles.hint}>
              {paired ? null : expired ? (
                <T>The code expired.</T>
              ) : pairing ? (
                <>
                  {tx`The code works once and expires in ${countdown(left)}.`}{" "}
                  <button type="button" className={styles.link} onClick={() => void copyText(pairing.ticket)}>
                    <T>Copy Pairing Code</T>
                  </button>
                </>
              ) : null}
            </p>
          </div>
        </div>
        <div className={styles.separator}>
          <span>{devicesTitle}</span>
        </div>
        {deviceError ? (
          <p role="alert" className={styles.error}>
            {deviceError}
          </p>
        ) : !devices ? (
          <Spinner />
        ) : devices.length === 0 ? (
          <p className={styles.empty}>
            <T>No paired devices</T>
          </p>
        ) : (
          <ul className={styles.devices} aria-label={devicesTitle}>
            {devices.map((d) => {
              const label = labels.get(d.id)!;
              return (
                <li key={d.id} className={styles.device}>
                  <Icon name="mobile" size={16} className={styles.deviceIcon} />
                  <span className={styles.deviceInfo}>
                    <span className={styles.deviceName} title={label} dir={label === d.name ? undefined : "rtl"}>
                      <bdi>{label}</bdi>
                    </span>
                    <span className={styles.deviceMeta}>
                      {d.online ? t("Connected") : t("Not connected")} ·{" "}
                      {tx`Paired ${formatDateTime(new Date(d.pairedAtMs ?? 0))}`}
                    </span>
                  </span>
                  <button
                    type="button"
                    className={styles.link}
                    aria-label={remote ? t`Revoke Access for ${label}` : t`Remove paired device ${label}`}
                    onClick={() => void remove(d.id)}
                  >
                    {remote ? t("Revoke Access") : t("Remove")}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Dialog>
  );
}
