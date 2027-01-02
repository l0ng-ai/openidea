import { Icon, T } from "@/ui";
import { useTx } from "@/platform/i18n";
import { refreshNow, useVcs } from "./store";
import styles from "./common.module.css";

/** Banner above the changes while they could not be read: the list below is old, and Commit waits. */
export function StatusErrorBanner() {
  const error = useVcs((s) => s.statusError);
  const loading = useVcs((s) => s.statusError !== null && s.loading);
  const tx = useTx();
  if (error === null) return null;
  const label = tx("Could not load local changes");
  return (
    <div className={styles.banner} role="status" aria-label={label}>
      <Icon name="warning" size={14} />
      <span className={styles.bannerText} title={error}>
        {label}
      </span>
      <button type="button" className={styles.linkButton} disabled={loading} onClick={() => void refreshNow()}>
        <T>Retry</T>
      </button>
    </div>
  );
}
