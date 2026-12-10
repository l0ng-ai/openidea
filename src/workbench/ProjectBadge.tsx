import { useSyncExternalStore } from "react";
import clsx from "clsx";
import { parseRemoteLocation } from "@/platform/remote";
import { Icon } from "@/ui";
import { projectInitials } from "./projectColor";
import { useProjectIcon } from "./projectIcon";
import { subscribeTabColors, tabColorOverride, tabColorVars, tabColorsVersion } from "./tabColors";
import styles from "./ProjectBadge.module.css";

/** Accent server badge overlaid on the bottom-right corner of a remote project's avatar. */
export function RemoteProjectCorner({ className }: { className?: string }) {
  return (
    <i className={clsx(styles.remoteCorner, className)} aria-hidden="true">
      <Icon name="remote" size={8} />
    </i>
  );
}

/** Square project avatar for a two-line row: the title bar widget's colour and initials. */
export function ProjectBadge({ name, path, className }: { name: string; path: string; className?: string }) {
  useSyncExternalStore(subscribeTabColors, tabColorsVersion);
  const remote = Boolean(parseRemoteLocation(path));
  return (
    <span
      className={clsx(styles.badge, remote && styles.remote, className)}
      style={tabColorVars(name, tabColorOverride(path))}
      data-remote-badge={remote ? "" : undefined}
      aria-hidden
    >
      <ProjectAvatar name={name} root={path} />
      {remote && <RemoteProjectCorner />}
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
