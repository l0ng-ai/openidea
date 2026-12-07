/**
 * View › Show Macro Expansion (C, C++, Objective-C): what the macro at the caret expands to, as
 * CLion shows it. clangd puts the expansion in its hover, after a `// Expands to` line of the
 * macro's code block; it is shown in a popup of its own.
 */
import type { EditorView } from "@codemirror/view";
import type { Markup } from "@/bindings";
import { docOf, reportLspError } from "./lsp";
import { requestHover } from "./hover";
import { rangeToOffsets } from "./positions";
import { showHint } from "./hint";
import { caretAnchor, openPopup } from "./popupStore";

const C_FAMILY = new Set(["c", "cpp", "objective-c", "objective-cpp"]);
const FENCE = /```[\w+#-]*[^\n]*\n([\s\S]*?)```/g;
const EXPANDS_TO = /^\s*\/\/ Expands to\s*$/m;

/** The expansion in clangd's hover markup, or null when it shows none (not a macro, or not expanded). */
export function macroExpansion(m: Markup | null | undefined): string | null {
  if (!m) return null;
  const blocks = m.kind === "markdown" ? [...m.value.matchAll(FENCE)].map((b) => b[1]!) : [m.value];
  for (const block of blocks) {
    const at = EXPANDS_TO.exec(block);
    if (!at) continue;
    const expansion = block.slice(at.index + at[0].length).trim();
    if (expansion) return expansion;
  }
  return null;
}

export async function showMacroExpansion(view: EditorView) {
  const doc = docOf(view);
  if (!doc || !C_FAMILY.has(doc.language ?? "")) {
    showHint(view, "Macro expansion is shown in C, C++ and Objective-C files");
    return;
  }
  const pos = view.state.selection.main.head;
  try {
    const hover = await requestHover(view, pos);
    const expansion = macroExpansion(hover?.contents);
    if (!expansion) {
      showHint(view, "No macro to expand at the caret");
      return;
    }
    openPopup({
      kind: "doc",
      anchor: caretAnchor(view, hover?.range ? rangeToOffsets(view.state.doc, hover.range).from : pos),
      entries: [
        {
          markup: { kind: "markdown", value: `\`\`\`${doc.uiMode ?? "cpp"}\n${expansion}\n\`\`\`` },
          language: doc.uiMode ?? null,
        },
      ],
      index: 0,
      themeClasses: view.themeClasses,
    });
  } catch (e) {
    reportLspError(view, e, true);
  }
}
