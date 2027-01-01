import { bindingsFor, formatBinding, isMacHost, isMouseBinding, normalizeBinding, strokeOf } from "@/platform/keymap";

/** Whether `e` is a key of project.delete, the Delete that IDEA's VCS lists share (`$Delete`). */
export function isDeleteStroke(e: KeyboardEvent): boolean {
  // A held ⌫ that has just emptied the tree's speed search must not go on to delete.
  if (e.repeat) return false;
  const stroke = strokeOf(e);
  return !!stroke && bindingsFor("project.delete").some((b) => normalizeBinding(b) === stroke);
}

/** The menu label of a project.delete key that isDeleteStroke matches, or none when no such key is bound. */
export function deleteShortcut(): string | undefined {
  // One keystroke: the trees see a chord's strokes one at a time, and no mouse button.
  const keys = bindingsFor("project.delete").filter((b) => !/\s/.test(b.trim()) && !isMouseBinding(b));
  const key = isMacHost() && keys.includes("Backspace") ? "Backspace" : keys[0];
  return key ? formatBinding(key) : undefined;
}
