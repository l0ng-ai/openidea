/** Check RegExp (⌥↵ on a JavaScript or TypeScript regular expression literal): tries it on a sample text. */
import {
  activeEditor,
  intentionProviders,
  onEditorEvent,
  registerEditorContribution,
  type ContributedIntention,
} from "@/editor/api";
import type { EditorView } from "@codemirror/view";
import { tx } from "@/platform/i18n";
import { registerOverlay } from "@/workbench/contributions";
import { CheckRegExpHost } from "./CheckRegExpPopup";
import { regExpLiteralAt } from "./literal";
import { closeCheckRegExp, literalTracker, openCheckRegExp, useCheckRegExp } from "./session";

// The web view checks with the kind of engine that runs these languages; others have regex flavours of their own.
const LANGUAGES = new Set(["javascript", "javascriptreact", "typescript", "typescriptreact"]);

export function checkRegExpIntentions(view: EditorView): ContributedIntention[] {
  if (!regExpLiteralAt(view.state, view.state.selection.main.head)) return [];
  return [{ id: "checkRegExp", label: tx("Check RegExp"), run: () => openCheckRegExp(view) }];
}

export function activate(): () => void {
  const disposers = [
    registerEditorContribution({
      id: "checkRegExp",
      extensions: (ctx) =>
        LANGUAGES.has(ctx.language) ? [intentionProviders.of(checkRegExpIntentions), literalTracker] : [],
    }),
    registerOverlay({ id: "checkRegExp", component: CheckRegExpHost }),
    onEditorEvent((e) => {
      const { session } = useCheckRegExp.getState();
      if (e.type === "activeEditorChanged" && session && activeEditor()?.view !== session.view) closeCheckRegExp();
    }),
  ];
  return () => {
    closeCheckRegExp();
    for (const dispose of disposers) dispose();
  };
}
