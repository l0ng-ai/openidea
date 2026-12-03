/** "Hidden languages" (`files.hiddenLanguages`): languages kept out of creation and
 * selection menus (New Scratch File, language pickers) by id; opening a file of a hidden
 * language keeps full syntax highlighting and language support. */
import { useProject } from "./project";

/** Whether `id` is hidden from creation and selection menus. */
export function isHiddenLanguage(id: string): boolean {
  return (useProject.getState().settings?.files?.hiddenLanguages ?? []).includes(id);
}

/** Filters `languages` down to the ones the menus show. */
export function visibleLanguages<T extends { id: string }>(languages: readonly T[]): T[] {
  return languages.filter((l) => !isHiddenLanguage(l.id));
}
