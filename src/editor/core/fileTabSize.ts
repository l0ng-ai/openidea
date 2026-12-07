/**
 * The tab width a file's text is drawn with outside its editor tab (previews, diff panes), so
 * its tabs line up as they do in its editor: the open document's (an indent chosen in the status
 * bar, `.editorconfig`, detected indents), else Code Style's for the language of the file's name.
 */
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import type { EditorSettings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { languagesForPath } from "./cm/languages";
import { effectiveIndent } from "./cm/setup";
import { useDocMeta } from "./model/document";

const codeStyleTabSize = (path: string, settings: EditorSettings | undefined) =>
  effectiveIndent(settings, languagesForPath(path)?.[0]).tabSize;

const currentTabSize = (path: string) =>
  useDocMeta.getState()[path]?.indent.tabSize ?? codeStyleTabSize(path, useProject.getState().settings?.editor);

/** `EditorState.tabSize` for a view of `path`, following settings and the open document. */
export function fileTabSizeExtension(path: string): Extension {
  const slot = new Compartment();
  const initial = currentTabSize(path);
  return [
    slot.of(EditorState.tabSize.of(initial)),
    ViewPlugin.define((view) => {
      let shown = initial;
      const sync = () => {
        const size = currentTabSize(path);
        if (size === shown) return;
        shown = size;
        view.dispatch({ effects: slot.reconfigure(EditorState.tabSize.of(size)) });
      };
      const stop = [
        useDocMeta.subscribe((s, prev) => s[path] !== prev[path] && sync()),
        useProject.subscribe((s, prev) => s.settings !== prev.settings && sync()),
      ];
      return { destroy: () => stop.forEach((unsubscribe) => unsubscribe()) };
    }),
  ];
}

/** The tab size `path`'s text is drawn with, for views that are not CodeMirror editors. */
export function useFileTabSize(path: string | null): number | undefined {
  const open = useDocMeta((s) => (path ? s[path]?.indent.tabSize : undefined));
  const settings = useProject((s) => s.settings?.editor);
  return path ? (open ?? codeStyleTabSize(path, settings)) : undefined;
}
