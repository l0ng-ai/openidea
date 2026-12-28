/**
 * Backend colours (`text_highlights`) for views of a file outside its editor tab, such as
 * diffs and previews, when its language has no CodeMirror mode.
 */
import type { Extension } from "@codemirror/state";
import { ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { LanguageDescription } from "@codemirror/language";
import { call, commands } from "@/platform/ipc";
import { loadSupport } from "./languages";
import { setSyntaxHighlights, syntaxHighlightField } from "./syntaxHighlight";

/** Texts past this stay uncoloured rather than being sent to the backend after every edit. */
const MAX_BACKEND_HIGHLIGHT_CHARS = 2_000_000;
const backendHighlighting = new Map<string, Extension>();

/**
 * The colours an editor of `path` gets from the backend when its language has no CodeMirror
 * mode (a plugin's syntax provider, a grammar-only language): asked for the pane's own text
 * (`text_highlights`), and again a moment after it changes.
 */
export function backendHighlights(path: string): Extension {
  let extension = backendHighlighting.get(path);
  if (extension) return extension;
  extension = [
    syntaxHighlightField,
    ViewPlugin.define((view) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let ticket = 0;
      let shown = false;
      const request = () => {
        const mine = ++ticket;
        const doc = view.state.doc;
        if (doc.length > MAX_BACKEND_HIGHLIGHT_CHARS) return;
        void call(commands.textHighlights(path, doc.toString())).then(
          (highlights) => {
            if (mine !== ticket || (!shown && !highlights.data.length)) return;
            shown = true;
            view.dispatch({ effects: setSyntaxHighlights.of(highlights) });
          },
          () => {},
        );
      };
      request();
      return {
        update(u: ViewUpdate) {
          if (!u.docChanged) return;
          clearTimeout(timer);
          timer = setTimeout(request, 300);
        },
        destroy() {
          clearTimeout(timer);
          ticket++;
        },
      };
    }),
  ];
  if (backendHighlighting.size > 100) backendHighlighting.clear();
  backendHighlighting.set(path, extension);
  return extension;
}

/** What colours a preview of `path`: the mode `desc`, or the backend for a `language` without one. */
export async function previewColours(
  path: string,
  language: string | null,
  desc: LanguageDescription | null,
): Promise<Extension | null> {
  if (desc) return loadSupport(desc);
  return language && language !== "plaintext" ? backendHighlights(path) : null;
}
