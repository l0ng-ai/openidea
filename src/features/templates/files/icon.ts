import { fileIconName } from "@/ui/icons";
import type { FileTemplate } from "./model";

/**
 * The icon a template shows in New, the New File dialog and the settings list: its own, or for
 * one with the generic file icon (a template added in Settings) the icon of the file type its
 * extension or fixed name gives, as IDEA does.
 */
export function templateIcon(t: Pick<FileTemplate, "icon" | "extension" | "defaultName" | "fileName">): string {
  if (t.icon && t.icon !== "file") return t.icon;
  const name = t.fileName || t.defaultName || (t.extension ? `name.${t.extension.replace(/^\./, "")}` : "");
  return name ? fileIconName(name) : "file";
}
