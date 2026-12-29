/**
 * Backend colours (`text_highlights`) for views of a file outside its editor tab, such as
 * diffs and previews, when its language has no CodeMirror mode.
 */
import { Facet, type EditorState, type Extension, type StateEffectType, type Text } from "@codemirror/state";
import { ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { LanguageDescription } from "@codemirror/language";
import { call, commands, type SyntaxHighlights } from "@/platform/ipc";
import { loadSupport } from "./languages";
import { setSyntaxHighlights, syntaxHighlightField } from "./syntaxHighlight";

/** Texts past this stay uncoloured rather than being sent to the backend after every edit. */
const MAX_BACKEND_HIGHLIGHT_CHARS = 2_000_000;
const backendHighlighting = new Map<string, Extension>();

/** The path `backendHighlights` colours a view for; null in other views. */
const highlightedPath = Facet.define<string, string | null>({ combine: (paths) => paths[0] ?? null });

/**
 * In a `backendHighlights` view, asks the backend for the colours of a text of its state, and
 * again a moment after that text changes; `effect` sets them.
 */
export function requestHighlights(
  textOf: (state: EditorState) => Text,
  effect: StateEffectType<SyntaxHighlights>,
): Extension {
  return ViewPlugin.define((view) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ticket = 0;
    let shown = false;
    const request = () => {
      const mine = ++ticket;
      const path = view.state.facet(highlightedPath);
      const text = textOf(view.state);
      if (path === null || text.length > MAX_BACKEND_HIGHLIGHT_CHARS) return;
      void call(commands.textHighlights(path, text.toString())).then(
        (highlights) => {
          if (mine !== ticket || (!shown && !highlights.data.length)) return;
          shown = true;
          view.dispatch({ effects: effect.of(highlights) });
        },
        () => {},
      );
    };
    request();
    return {
      update(u: ViewUpdate) {
        if (
          u.startState.facet(highlightedPath) === u.state.facet(highlightedPath) &&
          textOf(u.startState) === textOf(u.state)
        )
          return;
        clearTimeout(timer);
        ticket++;
        timer = setTimeout(request, 300);
      },
      destroy() {
        clearTimeout(timer);
        ticket++;
      },
    };
  });
}

/**
 * The colours an editor of `path` gets from the backend when its language has no CodeMirror
 * mode (a plugin's syntax provider, a grammar-only language): asked for the pane's own text
 * (`text_highlights`), and again a moment after it changes.
 */
export function backendHighlights(path: string): Extension {
  let extension = backendHighlighting.get(path);
  if (extension) return extension;
  extension = [
    highlightedPath.of(path),
    syntaxHighlightField,
    requestHighlights((state) => state.doc, setSyntaxHighlights),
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
