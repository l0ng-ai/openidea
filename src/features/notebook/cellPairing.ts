import { closeBrackets } from "@codemirror/autocomplete";
import { Prec, type Extension } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { pairingExtension } from "@/editor/core/cm/prefs";
import { deletePairBackward } from "@/editor/core/cm/smartKeys";
import { editorPrefs } from "@/platform/editorSettings";
import type { EditorSettings } from "@/platform/ipc";

/** Code cells pair brackets and quotes as the regular editor does, following Smart Keys. */
export function cellPairing(editor: EditorSettings | undefined, type: string): Extension {
  if (type !== "code") return [];
  return [
    closeBrackets(),
    pairingExtension({ prefs: editorPrefs({ editor }), language: "python", readOnly: false }),
    Prec.high(keymap.of([{ key: "Backspace", run: deletePairBackward }])),
  ];
}
