/**
 * Text of another language inside an editor (a Markdown code fence, a Vue component's `<script>`) carries
 * that language as `data-language`, so a Color Scheme's per-language colours apply inside it as in a file
 * of that language.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { previewLanguage } from "./renderLineContent";

type Ranges = readonly { from: number; to: number }[];

const marks = new Map<string, Decoration>();

/** Marks a range as text of the mode `name` (`LanguageDescription.name`, as an editor's `data-language`). */
export function scopeMark(name: string): Decoration {
  let mark = marks.get(name);
  if (!mark) marks.set(name, (mark = Decoration.mark({ attributes: { "data-language": name } })));
  return mark;
}

/** Shows the {@link scopeMark}s that `scopes` finds in the visible ranges. */
export function languageScopes(scopes: (state: EditorState, ranges: Ranges) => DecorationSet): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = scopes(view.state, view.visibleRanges);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged || syntaxTree(update.state) !== syntaxTree(update.startState))
          this.decorations = scopes(update.state, update.view.visibleRanges);
      }
    },
    // Outer decorations wrap the highlight spans, so the scoped colour variables reach them.
    {
      provide: (plugin) =>
        EditorView.outerDecorations.of((view) => view.plugin(plugin)?.decorations ?? Decoration.none),
    },
  );
}

/** `<script>` bodies, TypeScript ones too: one Color Scheme page has both languages. */
const SCRIPT_LANGUAGE = "JavaScript";

/** `data-language` marks over the `<script>` bodies in `ranges`. */
export function scriptScopes(state: EditorState, ranges: Ranges): DecorationSet {
  const marked: Range<Decoration>[] = [];
  for (const { from, to } of ranges)
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== "Script") return;
        const start = Math.max(node.from, from);
        const end = Math.min(node.to, to);
        if (start < end) marked.push(scopeMark(SCRIPT_LANGUAGE).range(start, end));
        return false;
      },
    });
  return Decoration.set(marked, true);
}

function inScript(state: EditorState, pos: number): boolean {
  for (let node = syntaxTree(state).resolveInner(pos, 1).node; ; node = node.parent) {
    if (node.name === "Script") return true;
    if (!node.parent) return false;
  }
}

/** Colours the `<script>` bodies of a component with the Color Scheme's JavaScript and TypeScript page. */
export const scriptLanguageScope: Extension = [
  languageScopes(scriptScopes),
  previewLanguage.of((state, pos) => (inScript(state, pos) ? SCRIPT_LANGUAGE : null)),
];
