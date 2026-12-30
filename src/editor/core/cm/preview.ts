/**
 * Code previews outside editor tabs (Find in Files, bookmarks): the
 * editor's font, tab size, colours, line numbers, syntax highlighting and text
 * actions, without folding or contributions. Editing is opt-in.
 */
import { EditorState, StateField, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, highlightSpecialChars, lineNumbers, type DecorationSet } from "@codemirror/view";
import { syntaxHighlighting, type Language, type LRLanguage } from "@codemirror/language";
import { highlightTree } from "@lezer/highlight";
import { embeddedEditorFocus } from "@/editor/api";
import type { EditorSettings } from "@/platform/ipc";
import type { DocBackend } from "../backend";
import { previewColours } from "./backendHighlights";
import { embeddedEditorKeys } from "./baseKeymap";
import { openideaHighlightStyle } from "./highlight";
import { openideaTheme, textCursorFor } from "./theme";
import { languageAndModeFor, languageAttribute, languageDescriptionFor, loadSupport } from "./languages";
import { compartments, fontExtension, wrapExtension } from "./setup";
import { fileTabSizeExtension } from "../fileTabSize";
import { tx } from "@/platform/i18n";
import { usePlatform } from "@/platform/platformInfo";
import { selectableText } from "@/ui";

/**
 * Syntax colours alone (`fieldLanguage`), painted from a separate parse: with the
 * language in the state, its word characters, comments and tree would change what Delete Word or
 * Vim's `gcc` and `daf` do in the field.
 */
function syntaxColours(language: Language): Extension {
  const colours = (state: EditorState) => {
    // The whole text is parsed again on every change.
    if (state.doc.length > 3000) return Decoration.none;
    const marks: Range<Decoration>[] = [];
    highlightTree(language.parser.parse(state.doc.toString()), openideaHighlightStyle, (from, to, cls) =>
      marks.push(Decoration.mark({ class: cls }).range(from, to)),
    );
    return Decoration.set(marks);
  };
  return StateField.define<DecorationSet>({
    create: colours,
    update: (value, tr) => (tr.docChanged ? colours(tr.state) : value),
    provide: (field) => EditorView.decorations.from(field),
  });
}

/** The colours of the language `path` is shown with in the editor; none for one without a CodeMirror mode. */
export async function fieldLanguage(path: string, backend?: DocBackend): Promise<Extension> {
  const desc = await languageDescriptionFor(path, undefined, backend);
  const support = desc && (await loadSupport(desc));
  if (!support) return [];
  // An expression has no `<?php` before it; a PHP file is a template until one.
  const language =
    desc.name === "PHP" ? (support.language as LRLanguage).configure({ top: "Program" }) : support.language;
  // The highlighter finds no language in the state: it supplies the style's classes and CSS.
  return [syntaxHighlighting(openideaHighlightStyle), syntaxColours(language), languageAttribute(desc)];
}

export async function previewExtensions(
  path: string,
  settings: EditorSettings | undefined,
  backend?: DocBackend,
  editable = false,
): Promise<Extension> {
  const { language, desc } = await languageAndModeFor(path, undefined, backend);
  const colours = await previewColours(path, language, desc);
  return [
    fontExtension(settings),
    textCursorFor(usePlatform.getState().os),
    openideaTheme,
    fileTabSizeExtension(path),
    compartments.wrap.of(wrapExtension(settings, path)),
    lineNumbers(),
    highlightSpecialChars(),
    syntaxHighlighting(openideaHighlightStyle),
    EditorState.readOnly.of(!editable),
    EditorView.editable.of(editable),
    embeddedEditorFocus,
    embeddedEditorKeys,
    // Read-only previews still support selection, Copy and keyboard focus.
    EditorView.contentAttributes.of({ "aria-label": tx`Preview of ${path}`, class: selectableText, tabindex: "0" }),
    colours ?? [],
  ];
}
