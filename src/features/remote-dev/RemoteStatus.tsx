import { useEffect, useState } from "react";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { commands, type IrohLinkInfo, type RemoteSession } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";
import { BarButton, Icon, showContextMenu, Spinner } from "@/ui";
import { canMonitorRemoteHost } from "./resources";
import styles from "./RemoteDev.module.css";

const BADGE: Record<RemoteSession["target"]["kind"], string> = {
  ssh: "SSH",
  wsl: "WSL",
  devContainer: "Dev Container",
  iroh: "P2P",
};

/** Status bar label of a remote window: where its project runs. */
export function remoteBadge(session: Pick<RemoteSession, "target" | "host">): string {
  return `${BADGE[session.target.kind]}: ${session.host}`;
}

export function RemoteStatus() {
  const session = useRemote((s) => s.session);
  const lost = useRemote((s) => s.lost !== null);
  const takenOver = useRemote((s) => s.takenOver);
  const reconnecting = useRemote((s) => s.reconnecting);
  const [irohLink, setIrohLink] = useState<IrohLinkInfo | null>(null);
  const isIroh = session?.target.kind === "iroh" && !lost;

  useEffect(() => {
    if (!isIroh) return;
    let live = true;
    const poll = () => {
      void commands
        .irohLinkStatus()
        .then((info) => {
          if (live) setIrohLink(info);
        })
        .catch(() => {});
    };
    poll();
    const timer = setInterval(poll, 15_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [isIroh, session?.host]);

  if (!session) return null;
  const label = remoteBadge(session);
  const activeIrohLink =
    isIroh && session.target.kind === "iroh" && irohLink?.hostId === session.target.host ? irohLink : null;
  if (lost)
    return (
      <BarButton
        data-no-tooltip=""
        tooltip={
          reconnecting
            ? tx`Reconnecting to ${session.host}…`
            : takenOver
              ? tx("Another window took over this remote session")
              : tx`Lost the connection to ${session.host}. Click to reconnect.`
        }
        aria-label={tx`${label} (disconnected)`}
        disabled={reconnecting}
        onClick={() => void executeAction("remote.reconnect")}
      >
        <span className={styles.lost}>
          {reconnecting ? <Spinner size={10} /> : <Icon name="warning" size={13} />}
          <span className={styles.statusLabel}>{label}</span>
        </span>
      </BarButton>
    );
  const linkTooltip = activeIrohLink
    ? activeIrohLink.direct
      ? activeIrohLink.rttMs != null
        ? tx`Project runs on ${label} (Direct P2P, ${activeIrohLink.rttMs} ms)`
        : tx`Project runs on ${label} (Direct P2P)`
      : activeIrohLink.rttMs != null
        ? tx`Project runs on ${label} (Relayed P2P, ${activeIrohLink.rttMs} ms)`
        : tx`Project runs on ${label} (Relayed P2P)`
    : tx`Project runs on ${label}`;
  return (
    <BarButton
      data-no-tooltip=""
      tooltip={linkTooltip}
      aria-label={label}
      onClick={() => void executeAction("remote.connect")}
      onContextMenu={(e) => {
        e.preventDefault();
        showContextMenu(e, [
          { kind: "action", action: "remote.connect" },
          { kind: "action", action: "remote.settings" },
          ...(canMonitorRemoteHost(session) ? [{ kind: "action" as const, action: "remote.showResources" }] : []),
          { kind: "action", action: "remote.reloadEnvironment" },
          { kind: "separator" },
          { kind: "action", action: "remote.disconnect" },
          { kind: "action", action: "remote.stopBackend" },
        ]);
      }}
    >
      <Icon name="remote" size={13} />
      <span className={styles.statusLabel}>{label}</span>
    </BarButton>
  );
}
