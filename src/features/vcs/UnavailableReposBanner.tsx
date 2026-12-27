import { useShallow } from "zustand/react/shallow";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { Icon, T } from "@/ui";
import { lostRoots, refreshNow, repoName, useVcs } from "./store";
import styles from "./common.module.css";

/** Banner shown in Commit and Git Log views while one or more mapped repositories are unreachable. */
export function UnavailableReposBanner() {
  const unavailableRoots = useVcs(useShallow(lostRoots));
  const loading = useVcs((s) => s.unavailableRoots.length > 0 && s.loading);
  const tx = useTx();
  if (!unavailableRoots.length) return null;
  const name = repoName(unavailableRoots[0]!);
  const count = unavailableRoots.length;
  const label = count === 1 ? tx`Repository ${name} is unavailable` : tx`${count} repositories are unavailable`;
  return (
    <div className={styles.banner} role="status" aria-label={label}>
      <Icon name="warning" size={14} />
      <span className={styles.bannerText} title={unavailableRoots.join("\n")}>
        {label}
      </span>
      <button
        type="button"
        className={styles.linkButton}
        disabled={loading}
        onClick={() => {
          void refreshNow();
          // Drops worktrees Git removed; the backend's VcsChanged refreshes again when it does.
          void call(commands.vcsRefreshRoots()).catch(() => undefined);
          void executeAction("project.refresh");
        }}
      >
        <T>Retry</T>
      </button>
      <button
        type="button"
        className={styles.linkButton}
        onClick={() => void executeAction("file.settings", "vcs.mappings")}
      >
        <T>Directory Mappings…</T>
      </button>
    </div>
  );
}
