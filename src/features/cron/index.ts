/** Inlay hints that put the cron expression of a `@Scheduled` method in words. */
import { StateEffect } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import { offsetToPos, registerEditorContribution, type EditorDocContext } from "@/editor/api";
import { inlayDecorations } from "@/editor/lsp/inlay";
import { editorPrefs } from "@/platform/editorSettings";
import { useI18n } from "@/platform/i18n";
import type { InlayHint } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { describeCron } from "./describe";
import { scheduledCrons } from "./scheduled";

const LANGUAGES = new Set(["java", "kotlin"]);

const refresh = StateEffect.define<null>();

function cronHints(view: EditorView, language: string) {
  const prefs = editorPrefs().inlay;
  const shown =
    useProject.getState().settings?.editor?.inlayHints !== false &&
    prefs.other &&
    !prefs.disabledLanguages.includes(language);
  const hints: InlayHint[] = [];
  for (const cron of shown ? scheduledCrons(view.state.doc.toString()) : []) {
    const label = describeCron(cron.expression, cron.dialect);
    if (label)
      hints.push({
        position: offsetToPos(view.state.doc, cron.end),
        label,
        kind: "other",
        paddingLeft: true,
        paddingRight: false,
        tooltip: null,
        parts: [],
        textEdits: [],
      });
  }
  return inlayDecorations(view, hints);
}

export function cronHintExtension({ language, virtual, large }: EditorDocContext) {
  if (!LANGUAGES.has(language) || virtual || large) return [];
  return ViewPlugin.define(
    (view) => {
      const update = () => view.dispatch({ effects: refresh.of(null) });
      const disposers = [
        useProject.subscribe((s, previous) => {
          if (s.settings !== previous.settings) update();
        }),
        useI18n.subscribe(update),
      ];
      return {
        decorations: cronHints(view, language),
        update(u) {
          if (u.docChanged || u.transactions.some((tr) => tr.effects.some((e) => e.is(refresh))))
            this.decorations = cronHints(view, language);
        },
        destroy() {
          for (const dispose of disposers) dispose();
        },
      };
    },
    { decorations: (plugin) => plugin.decorations },
  );
}

export const activate = () => registerEditorContribution({ id: "cronHints", extensions: cronHintExtension });
