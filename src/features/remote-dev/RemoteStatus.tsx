import { useEffect, useState, type MouseEvent } from "react";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { commands, type IrohHostInfo, type IrohLinkInfo, type RemoteSession } from "@/platform/ipc";
import { localGlobalSettings, useRemote } from "@/platform/remote";
import { sshLabel, type SshConfigValid, validateRemote } from "@/platform/remoteSettings";
import { BarButton, Icon, showContextMenu, Spinner, type MenuItem } from "@/ui";
import { canMonitorRemoteHost } from "./resources";
import { serverMismatchText } from "./ServerMismatchBanner";
import styles from "./RemoteDev.module.css";

const BADGE: Record<RemoteSession["target"]["kind"], string> = {
  ssh: "SSH",
  wsl: "WSL",
  devContainer: "Dev Container",
  iroh: "P2P",
};

/** Status bar label of a remote window: where its project runs (explicitly marks relayed iroh P2P). */
export function remoteBadge(
  session: Pick<RemoteSession, "target" | "host">,
  irohLink?: Pick<IrohLinkInfo, "direct"> | null,
): string {
  if (session.target.kind === "iroh" && irohLink && !irohLink.direct) {
    return `P2P (Relay): ${session.host}`;
  }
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
    // Poll quickly right after connect to catch asynchronous UDP hole-punching upgrades (Relay -> Direct).
    const earlyTimers = [1_000, 3_000, 6_000].map((ms) => setTimeout(poll, ms));
    const timer = setInterval(poll, 15_000);
    return () => {
      live = false;
      for (const t of earlyTimers) clearTimeout(t);
      clearInterval(timer);
    };
  }, [isIroh, session?.host]);

  if (!session) return null;
  const activeIrohLink =
    isIroh && session.target.kind === "iroh" && irohLink?.hostId === session.target.host ? irohLink : null;
  const relayed = Boolean(activeIrohLink && !activeIrohLink.direct);
  const label = remoteBadge(session, activeIrohLink);

  const openRemoteMenu = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    // Keyboard activation (Enter/Space) fires click with detail === 0 and clientX/Y === (0, 0).
    const rect = e.detail === 0 ? e.currentTarget.getBoundingClientRect() : null;
    const anchor = {
      clientX: rect ? rect.left : e.clientX,
      clientY: rect ? rect.top : e.clientY,
      target: e.currentTarget,
    };

    void (async () => {
      const transportItems: MenuItem[] = [];
      if (session.target.kind === "ssh") {
        const sshId = session.target.config;
        const hosts: IrohHostInfo[] = await commands.irohHosts().catch(() => []);
        const linked = hosts.find((h) => h.sshConfig === sshId) ?? null;
        if (linked) {
          transportItems.push({
            kind: "action",
            action: "remote.switchToP2p",
            arg: linked.id,
            label: tx`Switch to P2P (${linked.name})`,
            disabled: reconnecting,
          });
        } else {
          transportItems.push({
            kind: "action",
            action: "remote.pairP2p",
            label: tx("Pair Host for P2P…"),
            disabled: reconnecting,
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
        if (linkedSsh) {
          const sshName = linkedSsh.name.trim() || sshLabel(linkedSsh);
          if (session.serverMismatch) {
            transportItems.push({
              kind: "action",
              action: "remote.reconnectViaSsh",
              arg: linkedSsh.id,
              label: tx`Reconnect via SSH to Update Server (${sshName})`,
              disabled: reconnecting,
            });
          }
          transportItems.push({
            kind: "action",
            action: "remote.switchToSsh",
            arg: linkedSsh.id,
            label: tx`Switch to SSH (${sshName})`,
            disabled: reconnecting,
          });
        } else if (sshConfigs.length > 0) {
          transportItems.push({
            label: tx("Switch to SSH"),
            disabled: reconnecting,
            submenu: sshConfigs.map((cfg) => ({
              kind: "action" as const,
              action: "remote.switchToSsh",
              arg: cfg.id,
              label: cfg.name.trim() || sshLabel(cfg),
              verbatim: true,
            })),
          });
        }
      }

      const items: MenuItem[] = [
        ...transportItems,
        ...(transportItems.length > 0 ? [{ kind: "separator" as const }] : []),
        { kind: "action", action: "remote.connect" },
        { kind: "action", action: "remote.settings" },
        ...(session.target.kind === "ssh" || session.target.kind === "iroh"
          ? [
              {
                kind: "action" as const,
                action: "mobile.pairRemote",
                arg: session,
                label: tx`Pair Mobile Device with ${session.host}…`,
              },
            ]
          : []),
        ...(session.target.kind === "iroh" && session.serverMismatch
          ? [{ kind: "action" as const, action: "remote.upgradeServer", disabled: reconnecting }]
          : []),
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
      : activeIrohLink.customRelay
        ? activeIrohLink.rttMs != null
          ? tx`Project runs on ${label} (Custom iroh relay, ${activeIrohLink.rttMs} ms)`
          : tx`Project runs on ${label} (Custom iroh relay)`
        : activeIrohLink.rttMs != null
          ? tx`Project runs on ${label} (Public iroh relay, ${activeIrohLink.rttMs} ms — bandwidth may be throttled; click to switch to SSH)`
          : tx`Project runs on ${label} (Public iroh relay — bandwidth may be throttled; click to switch to SSH)`
    : tx`Project runs on ${label}`;
  const mismatch = session.target.kind === "iroh" ? session.serverMismatch : null;
  const tooltip = mismatch ? `${linkTooltip}\n${serverMismatchText(session.host, mismatch)}` : linkTooltip;
  const warn = relayed || Boolean(mismatch);
  return (
    <BarButton
      data-no-tooltip=""
      tooltip={tooltip}
      aria-label={label}
      disabled={reconnecting}
      onClick={openRemoteMenu}
      onContextMenu={openRemoteMenu}
    >
      <span className={warn ? styles.relayed : styles.statusContent}>
        {reconnecting ? (
          <Spinner size={10} />
        ) : (
          <Icon name={session.target.kind === "iroh" ? "p2p" : "remote"} size={13} />
        )}
        <span className={styles.statusLabel}>{label}</span>
      </span>
    </BarButton>
  );
}
