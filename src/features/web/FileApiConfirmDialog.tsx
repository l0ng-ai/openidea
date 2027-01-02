/** Localized modal confirmation in the target project window for external `/api/file` requests. */
import { useTx } from "@/platform/i18n";
import { Dialog } from "@/ui";
import { answerFileApiConfirm, useFileApiConfirm, type FileApiConfirmPrompt } from "./fileApiConfirm";
import styles from "./Web.module.css";

export function FileApiConfirmHost() {
  const head = useFileApiConfirm((s) => s.queue[0]);
  return head ? <FileApiConfirmDialog key={head.id} prompt={head} /> : null;
}

function FileApiConfirmDialog({ prompt: p }: { prompt: FileApiConfirmPrompt }) {
  const tx = useTx();
  const source =
    p.source === "an external web page"
      ? tx("an external web page")
      : p.source === "an app on this computer"
        ? tx("an app on this computer")
        : p.source;
  const target = p.line != null ? `${p.path}:${p.line}` : p.path;
  const cancel = () => answerFileApiConfirm(p, false);
  const open = () => answerFileApiConfirm(p, true);

  return (
    <Dialog
      open
      icon="warning"
      title={tx("Open File Request")}
      onClose={cancel}
      width={480}
      buttons={[
        { label: "Open", role: "default", onClick: open },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.confirmBody}>
        <div>{tx`An external request from ${source} wants to open:`}</div>
        <div className={styles.confirmPath}>{target}</div>
        <div>{tx("Allow opening files from this source?")}</div>
      </div>
    </Dialog>
  );
}
