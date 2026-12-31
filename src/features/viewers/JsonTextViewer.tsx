/** A `JsonText` in an editor tab: formatted, read-only. */
import { useEffect, useId, useRef } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { codePreviewExtensions } from "@/editor/api";
import { editorBaseKeymap } from "@/editor/core/cm/baseKeymap";
import { findExtension } from "@/editor/core/cm/find";
import { foldingFor } from "@/editor/core/cm/setup";
import { editorIn, usePaneFind } from "@/editor/core/view/paneFind";
import { formatJsonText } from "@/platform/losslessJson";
import { useProject } from "@/platform/project";
import type { EditorInput } from "@/workbench/contributions";
import { useForwardFocus } from "./forwardFocus";
import type { JsonText } from "./jsonText";
import styles from "./JsonTextViewer.module.css";

function formatted(json: string): string {
  try {
    return formatJsonText(json, 2, true) ?? json;
  } catch {
    // Nested too deep to format.
    return json;
  }
}

export function JsonTextViewer({ input }: { input: EditorInput }) {
  const { json } = input.data as JsonText;
  const root = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const find = usePaneFind(`jsonText:${useId()}`, root, () => editorIn(host.current));
  const findKeys = find.keys;
  useForwardFocus(root);
  useEffect(() => {
    let view: EditorView | undefined;
    let disposed = false;
    void codePreviewExtensions("text.json").then((extensions) => {
      if (disposed || !host.current) return;
      view = new EditorView({
        parent: host.current,
        state: EditorState.create({
          doc: formatted(json),
          extensions: [
            findKeys(0),
            extensions,
            foldingFor(useProject.getState().settings?.editor),
            findExtension(),
            keymap.of(editorBaseKeymap),
          ],
        }),
      });
      if (document.activeElement === root.current) view.focus();
    });
    return () => {
      disposed = true;
      view?.destroy();
    };
  }, [json, findKeys]);
  return (
    <div
      ref={root}
      className={styles.root}
      tabIndex={-1}
      onFocus={(e) => {
        if (e.target === root.current) editorIn(host.current)?.focus();
      }}
      onKeyDown={find.onKeyDown}
    >
      {find.panel()}
      <div ref={host} className={styles.editor} />
    </div>
  );
}
