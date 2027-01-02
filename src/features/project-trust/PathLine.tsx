import styles from "./trust.module.css";

/** One line; a long path loses its middle, so the final folder stays visible. */
export function PathLine({ path }: { path: string }) {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return (
    <span className={styles.pathLine} title={path}>
      <span className={styles.pathHead}>{path.slice(0, Math.max(cut, 0))}</span>
      <span className={styles.pathTail}>{path.slice(Math.max(cut, 0))}</span>
    </span>
  );
}
