/** The TypeScript errors a rename added, each opening its file at the error's line. */
import type { RenameCheckError } from "@/bindings";
import { openCodeLocation } from "@/editor/api";
import { useTx } from "@/platform/i18n";
import { relativePath, useProject } from "@/platform/project";
import styles from "./RenameErrorList.module.css";

/** Most errors listed inline; the rest are counted. */
const MAX_LISTED = 5;

export function renameErrorList(errors: readonly RenameCheckError[]) {
  return <RenameErrorList errors={errors} />;
}

export function RenameErrorList({ errors }: { errors: readonly RenameCheckError[] }) {
  const tx = useTx();
  const root = useProject((s) => s.project?.root ?? "");
  const shown = errors.slice(0, MAX_LISTED);
  const rest = errors.length - shown.length;
  return (
    <ul className={styles.errors}>
      {shown.map((error) => {
        const path = relativePath(root, error.path);
        return (
          <li key={`${error.path}:${error.line}:${error.code ?? ""}:${error.message}`} className={styles.row}>
            <button
              type="button"
              className={styles.location}
              title={error.path}
              onClick={() => void openCodeLocation(error.path, { line: error.line, col: 0 })}
            >
              {path || error.path}:{error.line + 1}
            </button>
            <span className={styles.message}>
              {error.message}
              {error.code ? ` (${error.code})` : ""}
            </span>
          </li>
        );
      })}
      {rest > 0 && <li className={styles.more}>{tx`and ${rest} more`}</li>}
    </ul>
  );
}
