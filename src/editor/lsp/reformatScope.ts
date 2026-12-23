/**
 * IDEA's remembered "Only VCS changed text": chosen in Reformat File… or the project view's
 * Reformat Code dialog, reused by Reformat Code (⌥⌘L) and kept between sessions.
 */
const KEY = "openidea.reformat.changedTextOnly";

export function reformatChangedTextOnly(): boolean {
  try {
    return localStorage.getItem(KEY) === "true";
  } catch {
    return false;
  }
}

export function setReformatChangedTextOnly(on: boolean) {
  try {
    localStorage.setItem(KEY, String(on));
  } catch {
    // Storage unavailable: remembered for this session only.
  }
}
