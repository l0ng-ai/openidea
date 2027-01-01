/**
 * The Submit Review popup (`GHPRSubmitReviewPopup`, `CodeReviewSubmitPopupHandler`): bold
 * "Submit Review" with the pending comment count, the discard (pending review with
 * comments) and close buttons, the review comment editor, the error, then Approve /
 * Request Changes (not for the author) and Comment. Shown above the button that opened
 * it, or centred in the window. 500×200, resizable.
 */
import { useEffect, useState } from "react";
import { TextField } from "@/editor/TextField";
import { Button, IconButton, Popup, Spinner, T } from "@/ui";
import { resolveMonoFont } from "@/platform/fonts";
import { useTx, tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { ask } from "@/workbench/messages";
import type { GHPullRequestReviewEvent } from "../api/types";
import { deleteReview, submitOrCreateReview } from "../data/operations";
import { loadPullRequestData, usePullRequestData } from "../data/pullRequest";
import { useGhRepository } from "../data/repository";
import { openDialog } from "../ui/dialogs";
import {
  clearReviewError,
  clearSentReviewText,
  reviewDraftKey,
  runReviewRequest,
  setReviewText,
  useReviewRequest,
  useReviewText,
} from "./state";
import styles from "./Details.module.css";

/** Opens the popup for pull request `number`; resolves when it closes. */
export function showSubmitReview(number: number, anchor?: Element | null): Promise<unknown> {
  const draftKey = reviewDraftKey(useGhRepository.getState().connection, number);
  if (draftKey === null) return Promise.resolve(null);
  // The details and the pending review are needed for the buttons and the header.
  void loadPullRequestData(number, "details").catch(() => undefined);
  void loadPullRequestData(number, "pendingReview").catch(() => undefined);
  return openDialog<true>((done) => (
    <SubmitReview
      number={number}
      draftKey={draftKey}
      anchor={anchor?.isConnected ? anchor : "center"}
      onClose={() => done(null)}
    />
  ));
}

function SubmitReview(props: { number: number; draftKey: string; anchor: Element | "center"; onClose: () => void }) {
  const { number, draftKey, anchor, onClose } = props;
  const t = useTx();
  const details = usePullRequestData(number, "details").value;
  const pending = usePullRequestData(number, "pendingReview").value;
  const text = useReviewText((s) => s.text[draftKey] ?? "");
  const activeDraftKey = useGhRepository((s) => reviewDraftKey(s.connection, number));
  const editor = useProject((s) => s.settings?.editor);
  const { family, size } = resolveMonoFont(undefined, editor);
  const busy = useReviewRequest((s) => s.requests[draftKey]?.busy ?? false);
  const error = useReviewRequest((s) => s.requests[draftKey]?.error ?? null);
  // A popup reopened during a request takes the next text; the one that sent it waits.
  const [started, setStarted] = useState(false);
  const waiting = busy && started;
  useEffect(() => {
    if (activeDraftKey !== draftKey) onClose();
  }, [activeDraftKey, draftKey, onClose]);
  if (activeDraftKey !== draftKey) return null;

  const comments = pending?.commentsCount ?? 0;
  const hasAnyComment = text.length > 0 || comments > 0;
  const isAuthor = details?.viewerDidAuthor ?? false;

  const submit = async (event: GHPullRequestReviewEvent) => {
    const connection = useGhRepository.getState().connection;
    if (!connection || reviewDraftKey(connection, number) !== draftKey) return;
    const sent = useReviewText.getState().text[draftKey] ?? "";
    await runReviewRequest(draftKey, async () => {
      setStarted(true);
      if (!(await submitOrCreateReview(number, event, sent, connection))) return;
      clearSentReviewText(draftKey, sent);
      onClose();
    });
  };
  const discard = async () => {
    const connection = useGhRepository.getState().connection;
    if (!pending || reviewDraftKey(connection, number) !== draftKey) return;
    const r = await ask({
      title: tx("Discard Pending Review"),
      body: tx("Are you sure you want to delete all pending comments?"),
      buttons: [
        { id: "yes", label: "Yes", primary: true },
        { id: "no", label: "No" },
      ],
      cancel: false,
    });
    if (r.button !== "yes" || useGhRepository.getState().connection !== connection) return;
    await runReviewRequest(draftKey, async () => {
      setStarted(true);
      await deleteReview(number, pending.id);
    });
  };
  return (
    <Popup
      open
      anchor={anchor}
      placement="top-start"
      onClose={(reason) => {
        // A click outside does not drop a review while it is being sent.
        if (reason !== "outside" || !waiting) onClose();
      }}
      role="dialog"
      aria-label={t("Submit Review")}
      className={styles.submitPopup}
      resizable="both"
      minWidth={260}
      minHeight={160}
    >
      <div className={styles.submitHeader}>
        <div className={styles.submitHeading}>
          <span className={styles.bold}>
            <T>Submit Review</T>
          </span>
          {comments > 0 && (
            <span className={styles.submitCount}>
              {comments === 1 ? t`${comments} pending comment` : t`${comments} pending comments`}
            </span>
          )}
        </div>
        <div className={styles.submitHeaderActions}>
          {pending && comments > 0 && (
            <IconButton icon="trash" size="small" title="Discard pending comments" disabled={busy} onClick={discard} />
          )}
          <IconButton icon="close" size="small" title="Close" onClick={onClose} />
        </div>
      </div>
      <TextField
        autoFocus
        path="openidea://github-review-comment"
        className={styles.submitEditor}
        placeholder={t("Review comment")}
        ariaLabel={t("Review comment")}
        spellCheck
        readOnly={waiting}
        style={{
          fontFamily: family,
          fontSize: size,
          lineHeight: editor?.lineHeight ? `${editor.lineHeight}px` : undefined,
        }}
        value={text}
        onChange={(value) => {
          clearReviewError(draftKey);
          setReviewText(draftKey, value);
        }}
      />
      {error && (
        <div className={styles.submitError} role="alert">
          <T>Failed to submit review</T>
          <div className={styles.secondary}>{error}</div>
        </div>
      )}
      <div className={styles.submitButtons}>
        {!isAuthor && (
          <>
            <Button variant="primary" disabled={busy} onClick={() => void submit("APPROVE")}>
              Approve
            </Button>
            <Button disabled={busy || !hasAnyComment} onClick={() => void submit("REQUEST_CHANGES")}>
              Request Changes
            </Button>
          </>
        )}
        <Button
          disabled={busy || !hasAnyComment}
          title="Submit general feedback without explicit approval"
          onClick={() => void submit("COMMENT")}
        >
          Comment
        </Button>
        {busy && <Spinner size={14} />}
      </div>
    </Popup>
  );
}
