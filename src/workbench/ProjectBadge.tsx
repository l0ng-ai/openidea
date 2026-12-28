import { useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import type { RemoteTarget } from "@/platform/ipc";
import { parseRemoteLocation } from "@/platform/remote";
import { Icon } from "@/ui";
import { projectInitials } from "./projectColor";
import { useProjectIcon } from "./projectIcon";
import { subscribeTabColors, tabColorOverride, tabColorVars, tabColorsVersion } from "./tabColors";
import styles from "./ProjectBadge.module.css";

/** Corner badge overlaid on the bottom-right of a remote project's avatar (emerald peer-mesh for P2P, blue server for SSH/other). */
export function RemoteProjectCorner({ kind, className }: { kind?: RemoteTarget["kind"]; className?: string }) {
  const isP2p = kind === "iroh";
  return (
    <i
      className={clsx(styles.remoteCorner, isP2p && styles.remoteCornerP2p, className)}
      data-remote-kind={kind}
      aria-hidden="true"
    >
      <Icon name={isP2p ? "p2p" : "remote"} size={8} />
    </i>
  );
}

/** Compact inline transport tag (`SSH`, `P2P`, `WSL`, `Dev Container`) beside a remote project's name. */
export function RemoteKindTag({
  kind,
  label,
  className,
}: {
  kind: RemoteTarget["kind"];
  label: string;
  className?: string;
}) {
  return (
    <span
      className={clsx(
        styles.kindTag,
        kind === "iroh" && styles.kindTagP2p,
        kind === "ssh" && styles.kindTagSsh,
        className,
      )}
      data-remote-kind={kind}
    >
      {label}
    </span>
  );
}

/** Twin connected transport badges overlaid along the bottom of a 2-hop bridged remote avatar (e.g. P2P → SSH). */
function RemoteHopChain({ first, second }: { first: RemoteTarget["kind"]; second: RemoteTarget["kind"] }) {
  const firstP2p = first === "iroh";
  const secondP2p = second === "iroh";
  return (
    <span className={styles.hopChain} data-remote-hops={`${first}->${second}`} aria-hidden="true">
      <i className={clsx(styles.hopChip, firstP2p && styles.remoteCornerP2p)} data-remote-kind={first}>
        <Icon name={firstP2p ? "p2p" : "remote"} size={8} />
      </i>
      <span className={styles.hopArrow}>
        <Icon name="arrow-right" size={7} />
      </span>
      <i className={clsx(styles.hopChip, secondP2p && styles.remoteCornerP2p)} data-remote-kind={second}>
        <Icon name={secondP2p ? "p2p" : "remote"} size={8} />
      </i>
    </span>
  );
}

/** Square project avatar for a two-line row: the title bar widget's colour and initials. */
export function ProjectBadge({
  name,
  path,
  viaTransport,
  className,
}: {
  name: string;
  path: string;
  viaTransport?: RemoteTarget["kind"];
  className?: string;
}) {
  useSyncExternalStore(subscribeTabColors, tabColorsVersion);
  const remote = parseRemoteLocation(path);
  const bridged = !!(remote && viaTransport);
  return (
    <span
      className={clsx(styles.badge, remote && styles.remote, bridged && styles.bridged, className)}
      style={tabColorVars(name, tabColorOverride(path))}
      data-remote-badge={remote ? "" : undefined}
      data-remote-kind={remote?.target.kind}
      data-remote-bridged={bridged ? "" : undefined}
      aria-hidden
    >
      <ProjectAvatar name={name} root={path} />
      {remote &&
        (viaTransport ? (
          <RemoteHopChain first={viaTransport} second={remote.target.kind} />
        ) : (
          <RemoteProjectCorner kind={remote.target.kind} />
        ))}
    </span>
  );
}

/**
 * An avatar's content: the project's own icon (Change Project Icon…, `.idea/icon.svg`) or an
 * automatically detected icon when it has one, else its initials. An image that fails to load
 * (a GitHub avatar offline, a deleted file) falls back to the initials instead of a blank tile.
 * The avatar drops its colour behind an icon (`:has(> img)`).
 */
export function ProjectAvatar({ name, root }: { name: string; root: string | null | undefined }) {
  const icon = useProjectIcon(root);
  const [failed, setFailed] = useState<string | null>(null);
  if (icon && icon !== failed)
    return (
      <img
        className={styles.icon}
        src={icon}
        alt=""
        draggable={false}
        referrerPolicy="no-referrer"
        onError={() => setFailed(icon)}
      />
    );
  return <>{projectInitials(name)}</>;
}
