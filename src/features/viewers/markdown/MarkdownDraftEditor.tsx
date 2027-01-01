import { useCallback, useEffect, useEffectEvent, useState } from "react";
import { history } from "@codemirror/commands";
import { EditorView, keymap } from "@codemirror/view";
import { codePreviewExtensions, embeddedEditorExtensions } from "@/editor/api";
import { editorBaseKeymap } from "@/editor/core/cm/baseKeymap";
import { codeSoftWraps } from "@/editor/core/cm/prefs";
import { editorPrefs } from "@/platform/editorSettings";
import { tx } from "@/platform/i18n";
import { Spinner } from "@/ui";
import { useEditorTabId, type MarkdownDraftEditorProps } from "@/workbench/contributions";
import { MarkdownEditor } from "./MarkdownEditor";
import { MarkdownLayoutActions } from "./MarkdownLayoutActions";
import { markdownLivePlugin, useLiveMarkdown } from "./live";
import { DRAFT_SCHEME } from "./modes";
import styles from "./Markdown.module.css";

/** A form owns the text, not a file or an untitled document: Save All must never publish it. */
export function MarkdownDraftEditor({ initialValue, onChange, ariaLabel, children }: MarkdownDraftEditorProps) {
  const tabId = useEditorTabId();
  if (!tabId) throw new Error("A Markdown draft requires an editor tab");
  const path = `${DRAFT_SCHEME}${tabId}/draft.md`;
  const [source, setSource] = useState<EditorView>();
  const [error, setError] = useState<string>();
  const publish = useEffectEvent(onChange);
  useEffect(() => {
    let disposed = false;
    let view: EditorView | undefined;
    void codePreviewExtensions(path, true)
      .then((extensions) => {
        if (disposed) return;
        view = new EditorView({
          doc: initialValue,
          extensions: [
            codeSoftWraps(true, editorPrefs().general.softWrapIndent),
            history(),
            extensions,
            embeddedEditorExtensions(path),
            keymap.of(editorBaseKeymap),
            markdownLivePlugin(path),
            EditorView.updateListener.of((update) => {
              if (update.docChanged) publish(update.state.doc.toString());
            }),
          ],
        });
        setSource(view);
      })
      .catch((e: unknown) => {
        if (!disposed) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      disposed = true;
      view?.destroy();
      useLiveMarkdown.setState((s) => {
        const next = { ...s };
        delete next[path];
        return next;
      }, true);
    };
  }, [initialValue, path]);
  useEffect(() => {
    source?.contentDOM.setAttribute("aria-label", ariaLabel);
  }, [source, ariaLabel]);
  const mount = useCallback(
    (host: HTMLDivElement | null) => {
      if (host && source) host.append(source.dom);
    },
    [source],
  );

  return (
    <div className={styles.draft}>
      <div className={styles.draftHeader}>
        {children}
        {source && <MarkdownLayoutActions path={path} tabId={tabId} />}
      </div>
      {error ? (
        <div role="alert">{error}</div>
      ) : source ? (
        <MarkdownEditor path={path} tabId={tabId} draftView={source} actionsInTabs>
          <div className={styles.editor} ref={mount} />
        </MarkdownEditor>
      ) : (
        <Spinner label={tx("Loading")} />
      )}
    </div>
  );
}
