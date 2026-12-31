/**
 * IDEA's "Copy property key to the clipboard" and "Copy property value to the clipboard" on the
 * `.properties` entry at the caret (or the start of the selection): the text the application reads, with escapes resolved and
 * continued lines joined.
 */
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { propertiesEntryAt } from "@/editor/core/copyReference";
import { tx } from "@/platform/i18n";
import { copyText } from "../copyText";

export function propertiesCopyIntentions({ state }: EditorView): ContributedIntention[] {
  const entry = propertiesEntryAt(state.doc, state.doc.lineAt(state.selection.main.from).number);
  if (!entry) return [];
  const { key, value } = entry;
  const intentions: ContributedIntention[] = [];
  if (key)
    intentions.push({
      id: "properties.copyKey",
      label: tx("Copy property key to the clipboard"),
      icon: "bulb",
      run: () => copyText(key),
    });
  if (value)
    intentions.push({
      id: "properties.copyValue",
      label: tx("Copy property value to the clipboard"),
      icon: "bulb",
      run: () => copyText(value),
    });
  return intentions;
}
