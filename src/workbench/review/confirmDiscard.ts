import { tx } from "@/platform/i18n";
import { ask } from "@/workbench/messages";

export async function confirmDiscard(text: string) {
  return !text.trim() || confirmDiscardComments();
}

export async function confirmDiscardComments() {
  // `MessageDialogBuilder.yesNo`.
  const r = await ask({
    title: "Discard Comment",
    body: tx("Are you sure you want to discard the unsaved comment?"),
    buttons: [
      { id: "yes", label: "Yes", primary: true },
      { id: "no", label: "No" },
    ],
    cancel: false,
  });
  return r.button === "yes";
}
