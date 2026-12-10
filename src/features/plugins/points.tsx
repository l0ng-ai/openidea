/**
 * Client side of the first-party UI extension points: how each validated
 * declaration is projected onto the workbench, and how its items appear on
 * the plugin details page. One `defineUiPoint` per contribution type.
 */
import type { PluginEditor } from "@/bindings";
import { activeEditor } from "@/editor/api";
import { defineCoreUiPoints } from "./corePoints";
import { providePluginEditorContext } from "./editorContext";
import { defineViewUiPoints } from "./uiPoints";

export { commandArgs, pluginActionId } from "./corePoints";

type EditorViewOf = NonNullable<ReturnType<typeof activeEditor>>["view"];

/** First and last document line (0-based) the scroller shows, partly shown ones included. */
export function visibleLines(view: EditorViewOf): [number, number] | null {
  const height = view.scrollDOM.clientHeight;
  if (!height || !view.dom.isConnected) return null;
  const top = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
  const { doc } = view.state;
  const first = doc.lineAt(view.lineBlockAtHeight(top).from).number - 1;
  const last = doc.lineAt(view.lineBlockAtHeight(top + height - 1).to).number - 1;
  return [first, Math.max(first, last)];
}

function activePluginEditor(): PluginEditor | null {
  const editor = activeEditor();
  if (!editor?.ctx.path) return null;
  const { doc, selection } = editor.view.state;
  const pos = (offset: number) => {
    const line = doc.lineAt(offset);
    return { line: line.number - 1, col: offset - line.from };
  };
  return {
    path: editor.ctx.path,
    language: editor.ctx.language,
    selections: selection.ranges.map((r) => ({ start: pos(r.from), end: pos(r.to) })),
    visibleLines: visibleLines(editor.view),
  };
}

/** Registers the client side of every first-party UI point. */
export function defineBuiltinUiPoints({ progressBar = true } = {}): () => void {
  const disposers = [
    providePluginEditorContext(activePluginEditor),
    defineCoreUiPoints(),
    defineViewUiPoints({ progressBar }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
