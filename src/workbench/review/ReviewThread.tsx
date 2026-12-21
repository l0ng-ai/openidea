import { useState, type ReactNode } from "react";
import { tx, useTx } from "@/platform/i18n";
import styles from "./review.module.css";

interface Props<T> {
  id: string;
  comments: readonly T[];
  renderComment: (comment: T, first: boolean) => ReactNode;
  renderReply?: (cancel: () => void) => ReactNode;
  resolve?: { label: string; busy: boolean; toggle: () => void };
  error?: string | null;
}

/** An inline discussion. The provider renders the comments and supplies only allowed actions. */
export function ReviewThread<T extends { id: string }>({
  id,
  comments,
  renderComment,
  renderReply,
  resolve,
  error,
}: Props<T>) {
  const t = useTx();
  const [expanded, setExpanded] = useState(false);
  const [replying, setReplying] = useState(false);
  const folded = !expanded && comments.length > 3;
  const shown = folded ? [comments[0]!, comments[comments.length - 1]!] : comments;
  const hidden = comments.length - 2;
  return (
    <div className={styles.thread} data-thread={id}>
      {shown.map((comment, i) => (
        <div key={comment.id}>
          {renderComment(comment, i === 0)}
          {folded && i === 0 && (
            <div className={styles.moreReplies}>
              <button type="button" className={styles.link} onClick={() => setExpanded(true)}>
                … {tx`${hidden} more replies`}
              </button>
            </div>
          )}
        </div>
      ))}
      {error && <div className={styles.error}>{error}</div>}
      {replying && renderReply
        ? renderReply(() => setReplying(false))
        : (renderReply || resolve) && (
            <div className={styles.compactFooter}>
              {renderReply && (
                <button type="button" className={styles.link} onClick={() => setReplying(true)}>
                  {t("Reply")}
                </button>
              )}
              {resolve && (
                <button type="button" className={styles.link} disabled={resolve.busy} onClick={resolve.toggle}>
                  {t(resolve.label)}
                </button>
              )}
            </div>
          )}
    </div>
  );
}
