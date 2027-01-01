/** IDE-wide Go rename policy, shared by the Settings window and the editors. */
const KEY = "openidea.rename.goStructTags";
export type GoTagRenameMode = "ask" | "rename" | "keep";

export function goTagRenameMode(): GoTagRenameMode {
  try {
    const value = localStorage.getItem(KEY);
    return value === "ask" || value === "rename" ? value : "keep";
  } catch {
    return "keep";
  }
}

export function setGoTagRenameMode(value: GoTagRenameMode) {
  localStorage.setItem(KEY, value);
}
