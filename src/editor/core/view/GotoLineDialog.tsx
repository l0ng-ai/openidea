/** ⌘L: "Go to Line:Column" (1-based `line[:col]`). */
import { useId, useState, type FormEvent } from "react";
import { revealDiffPosition } from "@/editor/api";
import { Dialog, Input, T } from "@/ui";
import { editorController, useEditorStatus, useGotoLine } from "../controller";
import styles from "./EditorArea.module.css";

export function parseLineCol(text: string): { line: number; col: number } | null {
  const m = /^\s*(\d+)\s*(?:[:,]\s*(\d+))?\s*$/.exec(text);
  if (!m) return null;
  const line = Number(m[1]);
  const col = m[2] ? Number(m[2]) : 1;
  if (line < 1 || col < 1) return null;
  return { line: line - 1, col: col - 1 };
}

export function GotoLineDialog() {
  const open = useGotoLine((s) => s.open);
  if (!open) return null;
  return <GotoLineInner />;
}

function GotoLineInner() {
  const pane = useGotoLine((s) => s.pane);
  const status = useEditorStatus((s) => s.status);
  const available = !!pane || !!status;
  const coordinatesId = useId();
  const [value, setValue] = useState(() => {
    if (!pane) return status ? `${status.line + 1}:${status.col + 1}` : "";
    const head = pane.state.selection.main.head;
    const line = pane.state.doc.lineAt(head);
    return `${line.number}:${head - line.from + 1}`;
  });
  const parsed = parseLineCol(value);
  const close = () => useGotoLine.setState({ open: false, pane: undefined });
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!parsed || !available) return;
    close();
    if (pane) {
      if (!pane.dom.isConnected) return;
      const line = pane.state.doc.line(Math.min(parsed.line + 1, pane.state.doc.lines));
      pane.focus();
      pane.state.facet(revealDiffPosition)?.(pane, line.from + Math.min(parsed.col, line.length));
    } else if (status) {
      void editorController().openFile(status.path, { selection: parsed, focus: true });
    }
  };
  return (
    <Dialog
      open
      onClose={close}
      title="Go to Line:Column"
      width={340}
      buttons={[
        { label: "OK", role: "default", disabled: !parsed || !available, onClick: () => submit() },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <form onSubmit={submit} className={styles.gotoBody}>
        <label className={styles.gotoLabel} htmlFor={coordinatesId}>
          <T>Line and column</T>
        </label>
        <Input
          id={coordinatesId}
          data-autofocus=""
          value={value}
          invalid={!!value && !parsed}
          onChange={(e) => setValue(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          aria-describedby={available ? undefined : `${coordinatesId}-hint`}
          placeholder="line[:column]"
        />
        {!available && (
          <span className={styles.gotoHint} id={`${coordinatesId}-hint`}>
            <T>No active editor</T>
          </span>
        )}
      </form>
    </Dialog>
  );
}
