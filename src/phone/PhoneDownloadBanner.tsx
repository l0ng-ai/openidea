import { tx } from "@/platform/i18n";
import { Icon, IconButton, ProgressBar } from "@/ui";
import { cancelActivePhoneDownload, usePhoneDownloads, type ActivePhoneDownload } from "@/workbench/phoneDownload";
import styles from "./PhoneDownloadBanner.module.css";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function progressLabel(item: ActivePhoneDownload): string {
  if (item.cancelling) return tx("Cancelling…");
  if (item.total === null) return tx("Downloading…");
  if (item.total <= 0) return formatBytes(item.done);
  const pct = Math.min(100, Math.round((item.done / item.total) * 100));
  return `${formatBytes(item.done)} / ${formatBytes(item.total)} · ${pct}%`;
}

export function PhoneDownloadBanner() {
  const items = usePhoneDownloads((s) => s.items);
  if (!items.length) return null;
  return (
    <div className={styles.stack} role="status" aria-live="polite">
      {items.map((item) => {
        const fraction = item.total && item.total > 0 ? Math.min(1, item.done / item.total) : null;
        return (
          <div key={item.request} className={styles.row}>
            <Icon name="download" size={14} className={styles.icon} />
            <div className={styles.body}>
              <div className={styles.header}>
                <span className={styles.name}>{item.name}</span>
                <span className={styles.detail}>{progressLabel(item)}</span>
              </div>
              <ProgressBar value={fraction} className={styles.progress} aria-label={item.name} />
            </div>
            <IconButton
              icon="close"
              size="small"
              className={styles.cancel}
              title={tx("Cancel")}
              disabled={item.cancelling}
              onClick={() => cancelActivePhoneDownload(item.request)}
            />
          </div>
        );
      })}
    </div>
  );
}
