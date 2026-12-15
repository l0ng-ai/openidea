import { useSyncExternalStore } from "react";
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

/** Square project avatar for a two-line row: the title bar widget's colour and initials. */
export function ProjectBadge({ name, path, className }: { name: string; path: string; className?: string }) {
  useSyncExternalStore(subscribeTabColors, tabColorsVersion);
  const remote = parseRemoteLocation(path);
  return (
    <span
      className={clsx(styles.badge, remote && styles.remote, className)}
      style={tabColorVars(name, tabColorOverride(path))}
      data-remote-badge={remote ? "" : undefined}
      data-remote-kind={remote?.target.kind}
      aria-hidden
    >
      <ProjectAvatar name={name} root={path} />
      {remote && <RemoteProjectCorner kind={remote.target.kind} />}
    </span>
  );
}

/**
 * An avatar's content: the project's own icon (Change Project Icon…, `.idea/icon.svg`) when it has
 * one, else its initials. The avatar drops its colour behind an icon (`:has(> img)`).
 */
export function ProjectAvatar({ name, root }: { name: string; root: string | null | undefined }) {
  const icon = useProjectIcon(root);
  return icon ? <img className={styles.icon} src={icon} alt="" draggable={false} /> : <>{projectInitials(name)}</>;
}
