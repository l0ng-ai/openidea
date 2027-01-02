import { useEffect, useRef, useState } from "react";
import { Compartment, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useStore } from "zustand";
import type { Pos } from "@/bindings";
import { embeddedEditorExtensions } from "@/editor/api";
import { editorIn, usePaneFind } from "@/editor/core/view/paneFind";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { Button, showContextMenu } from "@/ui";
import { usePaneShown, type EditorInput } from "@/workbench/contributions";
import { firstLineOf, languageFor, viewerBase } from "./cm";
import { confirmDialog } from "./dialogs";
import { baseName } from "./model";
import { emptyStagedStatus, stagedDocument, type StagedDocument } from "./stagedDocument";
import { LOCAL_ACTION, stagedComparisonItems, type StagedInput } from "./stagedVersion";
import styles from "./StagedEditor.module.css";
import diffStyles from "./DiffEditor.module.css";

function mountStagedView(doc: StagedDocument, parent: HTMLElement, find: Extension, caret?: Pos) {
  const language = new Compartment();
  const view = new EditorView({
    parent,
    doc: doc.status.getState().text,
    extensions: [
      doc.extension(),
      viewerBase({ readOnly: false, path: doc.path, findBar: true }),
      find,
      language.of([]),
      embeddedEditorExtensions(doc.path),
      EditorView.contentAttributes.of({ "aria-label": tx("Staged version editor") }),
    ],
  });
  let mounted = true;
  void doc.reload().then(async () => {
    if (!mounted) return;
    if (caret) {
      const line = view.state.doc.line(Math.min(caret.line + 1, view.state.doc.lines));
      view.dispatch({ selection: { anchor: line.from + Math.min(caret.col, line.length) }, scrollIntoView: true });
    }
    const support = await languageFor(doc.path, firstLineOf(doc.status.getState().text));
    if (support && mounted) view.dispatch({ effects: language.reconfigure(support) });
  });
  return () => {
    mounted = false;
    view.destroy();
  };
}

export function StagedEditor({ input }: { input: EditorInput }) {
  const data = input.data as StagedInput;
  const [doc] = useState(() => stagedDocument(data.path, input.key));
  const host = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const find = usePaneFind(`staged:${input.key}`, root, () => editorIn(host.current));
  const findKeys = find.keys;
  const { error, loading, closing } = useStore(doc?.status ?? emptyStagedStatus);
  const shown = usePaneShown();
  useEffect(
    () => (doc && host.current ? mountStagedView(doc, host.current, findKeys(0), data.caret) : undefined),
    [doc, data.caret, findKeys],
  );
  useEffect(() => {
    if (!shown || loading) return;
    const frame = requestAnimationFrame(() => {
      const view = host.current;
      if (view?.closest("[data-editor-focus]") === document.activeElement) {
        view?.querySelector<HTMLElement>(".cm-content")?.focus();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [loading, shown]);
  const reload = async () => {
    if (!doc) return;
    if (
      doc.dirty &&
      !(await confirmDialog({
        title: "Reload Staged Version",
        message: tx("Discard your edits and reload the staged version?"),
        okLabel: "Reload",
      }))
    )
      return;
    await doc.reload(true);
  };
  return (
    <div className={styles.root} ref={root} onKeyDown={find.onKeyDown}>
      <div className={styles.banner}>
        <span>{tx`This is the staged version of ${baseName(data.path)}`}</span>
        <Button variant="ghost" onClick={() => void executeAction(LOCAL_ACTION, input.key)}>
          Show Local Version
        </Button>
        <Button
          variant="ghost"
          aria-haspopup="menu"
          disabled={loading || closing}
          onClick={(event) => {
            const anchor = event.currentTarget.getBoundingClientRect();
            showContextMenu({ x: anchor.left, y: anchor.bottom }, stagedComparisonItems(input.key));
          }}
        >
          Compare
        </Button>
      </div>
      {error && (
        <div className={styles.banner} role="alert">
          <span>{error}</span>
          <Button variant="ghost" disabled={closing} onClick={() => void reload()}>
            Reload Staged Version
          </Button>
        </div>
      )}
      {loading && (
        <div className={styles.banner} role="status">
          {tx("Loading…")}
        </div>
      )}
      {find.isOpen() && (
        <div className={diffStyles.findRow}>
          <div>{find.panel()}</div>
        </div>
      )}
      <div className={styles.editor} ref={host} />
    </div>
  );
}
