/** SQL on a query result's toolbar, as in IDEA: the statement that produced the rows. */
import { useEffect, useRef, useState, type RefObject } from "react";
import { Button, IconButton, Popup, Toolbar } from "@/ui";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { CodePreview } from "./CodePreview";
import { openResultStatement, statementDeleted, type ResultTab } from "./store";
import styles from "./Database.module.css";

interface StatementProps {
  tab: ResultTab;
  busy: boolean;
  /** Runs the statement again, as the toolbar's Rerun Query. */
  onExecute: () => void;
}

export function StatementButton(props: StatementProps) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        ref={button}
        variant="ghost"
        size="small"
        title="Show the query that produced this result set"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        SQL
      </Button>
      {open && <StatementPopup {...props} anchor={button} onClose={() => setOpen(false)} />}
    </>
  );
}

function StatementPopup({
  tab,
  busy,
  onExecute,
  anchor,
  onClose,
}: StatementProps & { anchor: RefObject<HTMLButtonElement | null>; onClose: () => void }) {
  const { text } = tab.outcome.statement;
  const [hasFile, setHasFile] = useState(false);
  useEffect(() => {
    let mounted = true;
    call(commands.fsProbe(tab.path)).then(
      () => mounted && setHasFile(true),
      () => {},
    );
    return () => {
      mounted = false;
    };
  }, [tab.path]);
  return (
    <Popup
      open
      anchor={anchor}
      placement="bottom-end"
      onClose={onClose}
      aria-label={tx("SQL")}
      className={styles.statementPopup}
      trapFocus
    >
      <Toolbar className={styles.toolbar} aria-label="Query actions">
        <IconButton
          icon="run"
          title="Execute"
          disabled={busy}
          onClick={() => {
            onClose();
            onExecute();
          }}
        />
        <IconButton icon="copy" title="Copy" onClick={() => void writeClipboardText(text)} />
        <IconButton
          icon="edit-source"
          title="Navigate to Source"
          disabled={!hasFile || statementDeleted(tab)}
          onClick={() => {
            onClose();
            void openResultStatement(tab);
          }}
        />
      </Toolbar>
      <CodePreview sql focusable text={text} className={styles.statementText} />
    </Popup>
  );
}
