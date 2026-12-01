import { useTx } from "@/platform/i18n";
import { basename } from "@/platform/project";
import { Dialog } from "@/ui";
import { answerConfirm, useMcpConfirms } from "./requests";
import styles from "./ConfirmDialog.module.css";

export function McpConfirmHost() {
  const request = useMcpConfirms((s) => s.queue[0]);
  const waiting = useMcpConfirms((s) => s.queue.length - 1);
  const t = useTx();
  if (!request) return null;
  const deny = () => answerConfirm(request, false);
  const background = !!request.background;
  return (
    <Dialog
      // A background project's request shows over the user's work in this window and leaves the
      // focus there; the window's own requests take it. Each background request mounts its own
      // dialog, so focus left in one never answers the next.
      key={background ? `background-${request.id}` : "own"}
      open
      takesFocus={!background}
      icon="warning"
      title={t`${request.client} wants to run ${request.subject}`}
      onClose={deny}
      width={480}
      footerStart={waiting > 0 ? <span>{t`${waiting} more waiting`}</span> : undefined}
      buttons={[
        { label: "Allow", role: "extra", onClick: () => answerConfirm(request, true) },
        { label: "Deny", role: "default", autoFocus: true, onClick: deny },
      ]}
    >
      <div className={styles.content}>
        {background ? (
          <div className={styles.background}>
            <div className={styles.backgroundName}>
              {t`Background project ${basename(request.project) || request.project}`}
            </div>
            <div className={styles.backgroundPath}>{request.project}</div>
          </div>
        ) : (
          <div>{t`Project: ${request.project}`}</div>
        )}
        <div>{t`Tool: ${request.tool}`}</div>
        {request.detail && <pre className={styles.detail}>{request.detail}</pre>}
        {request.error && <div role="alert">{t`Could not send the answer: ${request.error}`}</div>}
      </div>
    </Dialog>
  );
}
