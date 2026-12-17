import { useEffect, useState } from "react";
import { executeAction } from "@/platform/actions";
import { tx, useTx } from "@/platform/i18n";
import { commands, type IrohHostInfo, type RemoteServerMismatch, type RemoteSession } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";
import { Button, Icon, IconButton, T } from "@/ui";
import styles from "./ServerMismatchBanner.module.css";

/** Summary text describing why a P2P host's `openidea-server` does not match this desktop app. */
export function serverMismatchText(host: string, mismatch: RemoteServerMismatch): string {
  if (mismatch.serverVersion !== mismatch.appVersion) {
    return tx`openidea-server ${mismatch.serverVersion} on ${host} does not match OpenIDEA ${mismatch.appVersion}. Some features may not work until the server is updated.`;
  }
  return tx`openidea-server on ${host} is a different build than this OpenIDEA app. Some features may not work until the server is updated.`;
}

function sessionKey(session: RemoteSession | null): string | null {
  if (!session || session.target.kind !== "iroh" || !session.serverMismatch) return null;
  const { serverVersion, appVersion, serverBuild, expectedBuild } = session.serverMismatch;
  return `${session.target.host}|${session.root}|${serverVersion}|${appVersion}|${serverBuild ?? ""}|${expectedBuild ?? ""}`;
}

/** Non-intrusive warning banner shown when a P2P session connects to an outdated `openidea-server`. */
export function ServerMismatchBanner() {
  const t = useTx();
  const session = useRemote((s) => s.session);
  const lost = useRemote((s) => s.lost !== null);
  const reconnecting = useRemote((s) => s.reconnecting);
  const key = sessionKey(session);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [linked, setLinked] = useState<{ hostId: string; sshConfig: string | null } | null>(null);

  const hostId = session?.target.kind === "iroh" && session.serverMismatch ? session.target.host : null;
  useEffect(() => {
    if (!hostId) return;
    let live = true;
    void commands
      .irohHosts()
      .then((hosts: IrohHostInfo[]) => {
        if (!live) return;
        setLinked({ hostId, sshConfig: hosts.find((h) => h.id === hostId)?.sshConfig ?? null });
      })
      .catch(() => {
        if (live) setLinked({ hostId, sshConfig: null });
      });
    return () => {
      live = false;
    };
  }, [hostId]);

  if (!session || !key || lost || dismissedKey === key || !session.serverMismatch) return null;
  const linkedSsh = hostId && linked?.hostId === hostId ? linked.sshConfig : null;

  return (
    <div className={styles.banner} role="status" aria-live="polite" data-remote-server-mismatch="">
      <Icon name="warning" size={14} className={styles.icon} />
      <span className={styles.message}>{serverMismatchText(session.host, session.serverMismatch)}</span>
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.action}
          disabled={reconnecting}
          onClick={() => void executeAction("remote.upgradeServer")}
        >
          <T>Update Remote Server</T>
        </button>
        {linkedSsh && (
          <Button
            size="small"
            disabled={reconnecting}
            onClick={() => void executeAction("remote.reconnectViaSsh", linkedSsh)}
          >
            <T>Reconnect via SSH</T>
          </Button>
        )}
        <IconButton
          icon="close"
          size="small"
          aria-label={t("Dismiss")}
          title={t("Dismiss")}
          onClick={() => setDismissedKey(key)}
        />
      </div>
    </div>
  );
}
