import { useEffect, useState, type MouseEvent } from "react";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, type IrohHostInfo, type IrohLinkInfo, type RemoteSession } from "@/platform/ipc";
import { localGlobalSettings, switchRemoteTransport, useRemote } from "@/platform/remote";
import { sshLabel, type SshConfigValid, validateRemote } from "@/platform/remoteSettings";
import { BarButton, Icon, showContextMenu, Spinner, type MenuItem } from "@/ui";
import { notifications } from "@/workbench/contributions";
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

  const openRemoteMenu = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    const anchor = { clientX: e.clientX, clientY: e.clientY, target: e.currentTarget };
    const notifyError = (title: string, err: unknown) =>
      notifications().notify({
        level: "error",
        title,
        body: err instanceof Error ? err.message : String(err),
      });

    void (async () => {
      const transportItems: MenuItem[] = [];
      if (session.target.kind === "ssh") {
        const sshId = session.target.config;
        const hosts: IrohHostInfo[] = await commands.irohHosts().catch(() => []);
        const linked = hosts.find((h) => h.sshConfig === sshId) ?? null;
        if (linked) {
          transportItems.push({
            label: tx`Switch to P2P (${linked.name})`,
            disabled: reconnecting,
            run: () => {
              void switchRemoteTransport({ kind: "iroh", host: linked.id }).catch((err: unknown) =>
                notifyError(tx("Switch to P2P"), err),
              );
            },
          });
        } else {
          transportItems.push({
            label: tx("Pair Host for P2P…"),
            disabled: reconnecting,
            run: () => {
              void call(commands.irohPairCurrentSsh())
                .then((paired) => {
                  notifications().notify({
                    level: "info",
                    title: tx("P2P Host Paired"),
                    body: tx`Paired ${paired.name}. You can now switch to P2P from the status bar.`,
                  });
                })
                .catch((err: unknown) => notifyError(tx("P2P Pairing"), err));
            },
          });
        }
      } else if (session.target.kind === "iroh") {
        const hostId = session.target.host;
        const [hosts, settings] = await Promise.all([
          commands.irohHosts().catch(() => [] as IrohHostInfo[]),
          localGlobalSettings().catch(() => null),
        ]);
        const sshConfigs: SshConfigValid[] = settings ? validateRemote(settings).ssh.configs : [];
        const currentHost = hosts.find((h) => h.id === hostId) ?? null;
        const linkedSsh = currentHost?.sshConfig
          ? (sshConfigs.find((c) => c.id === currentHost.sshConfig) ?? null)
          : null;
        const switchToSsh = (cfg: SshConfigValid) => {
          void call(commands.irohLinkSsh(hostId, cfg.id))
            .catch(() => {})
            .then(() => switchRemoteTransport({ kind: "ssh", config: cfg.id }))
            .catch((err: unknown) => notifyError(tx("Switch to SSH"), err));
        };
        if (linkedSsh) {
          const sshName = linkedSsh.name.trim() || sshLabel(linkedSsh);
          transportItems.push({
            label: tx`Switch to SSH (${sshName})`,
            disabled: reconnecting,
            run: () => switchToSsh(linkedSsh),
          });
        } else if (sshConfigs.length > 0) {
          transportItems.push({
            label: tx("Switch to SSH"),
            disabled: reconnecting,
            submenu: sshConfigs.map((cfg) => ({
              label: cfg.name.trim() || sshLabel(cfg),
              verbatim: true,
              run: () => switchToSsh(cfg),
            })),
          });
        }
      }

      const items: MenuItem[] = [
        ...transportItems,
        ...(transportItems.length > 0 ? [{ kind: "separator" as const }] : []),
        { kind: "action", action: "remote.connect" },
        { kind: "action", action: "remote.settings" },
        ...(canMonitorRemoteHost(session) ? [{ kind: "action" as const, action: "remote.showResources" }] : []),
        { kind: "action", action: "remote.reloadEnvironment" },
        { kind: "separator" },
        { kind: "action", action: "remote.disconnect" },
        { kind: "action", action: "remote.stopBackend" },
      ];
      showContextMenu(anchor, items, { owner: anchor.target });
    })();
  };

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
      disabled={reconnecting}
      onClick={openRemoteMenu}
      onContextMenu={openRemoteMenu}
    >
      {reconnecting ? <Spinner size={10} /> : <Icon name="remote" size={13} />}
      <span className={styles.statusLabel}>{label}</span>
    </BarButton>
  );
}
