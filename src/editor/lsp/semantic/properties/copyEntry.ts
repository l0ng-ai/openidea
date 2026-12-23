/**
 * IDEA's "Copy property key to the clipboard" and "Copy property value to the clipboard" on the
 * `.properties` entry at the caret (or the start of the selection): the text the application reads, with escapes resolved and
 * continued lines joined.
 */
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { recordClipboard } from "@/editor/core/clipboardHistory";
import { propertiesEntryAt } from "@/editor/core/copyReference";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { notifications } from "@/workbench/contributions";

async function copy(text: string) {
  try {
    await writeClipboardText(text);
    recordClipboard(text);
  } catch (error) {
    notifications().notify({
      level: "error",
      title: tx("Cannot access the clipboard"),
      body: error instanceof Error ? error.message : String(error),
    });
  }
}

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
      run: () => copy(key),
    });
  if (value)
    intentions.push({
      id: "properties.copyValue",
      label: tx("Copy property value to the clipboard"),
      icon: "bulb",
      run: () => copy(value),
    });
  return intentions;
}
