import { useUsagesStatus } from "./navigation";
import styles from "./Popups.module.css";

export function UsagesStatus() {
  const text = useUsagesStatus((s) => s.text);
  if (!text) return null;
  return (
    <span className={styles.statusMessage} role="status" title={text}>
      {text}
    </span>
  );
}
