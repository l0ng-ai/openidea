/**
 * Focus scopes: containers marked `data-focus-scope` that show whether they hold focus, as
 * IDEA's tab strips do (the selected tab is accented only in the part that has focus).
 *
 * The scopes containing the last element focused inside any scope get `data-focus-active`.
 * Focus moving outside every scope (popups, menus, dialogs, the body) keeps the marks, so a
 * context menu opened from a tab leaves its strip active.
 */

const FOCUS_SCOPE_ATTR = "data-focus-scope";
export const FOCUS_ACTIVE_ATTR = "data-focus-active";

let markCurrent: ((target: Element | null) => void) | null = null;

/** Updates the active focus scope marks for `target` (e.g. a focused plugin iframe). */
export function syncFocusScope(target: Element | null) {
  markCurrent?.(target);
}

/** Marks the scopes holding focus. Returns an uninstaller that clears the marks. */
export function installFocusScopeTracking(): () => void {
  const mark = (target: Element | null) => {
    const chain: Element[] = [];
    for (let el = target?.closest(`[${FOCUS_SCOPE_ATTR}]`); el; el = el.parentElement?.closest(`[${FOCUS_SCOPE_ATTR}]`))
      chain.push(el);
    if (!chain.length) return;
    // Read the marked scopes from the document instead of keeping an array of elements: a pane
    // that closes unmounts its scope, and a remembered element would keep that whole DOM tree
    // (React props, editor views) alive.
    for (const el of document.querySelectorAll(`[${FOCUS_SCOPE_ATTR}][${FOCUS_ACTIVE_ATTR}]`))
      if (!chain.includes(el)) el.removeAttribute(FOCUS_ACTIVE_ATTR);
    for (const el of chain) el.setAttribute(FOCUS_ACTIVE_ATTR, "");
  };
  markCurrent = mark;
  const onFocusIn = (e: FocusEvent) => mark(e.target instanceof Element ? e.target : null);
  const checkIframe = () => {
    const el = document.activeElement;
    if (el instanceof HTMLIFrameElement && document.hasFocus()) mark(el);
  };
  const onWindowBlur = () => {
    checkIframe();
    queueMicrotask(checkIframe);
  };
  document.addEventListener("focusin", onFocusIn);
  window.addEventListener("blur", onWindowBlur);
  mark(document.activeElement);
  return () => {
    if (markCurrent === mark) markCurrent = null;
    document.removeEventListener("focusin", onFocusIn);
    window.removeEventListener("blur", onWindowBlur);
    for (const el of document.querySelectorAll(`[${FOCUS_SCOPE_ATTR}][${FOCUS_ACTIVE_ATTR}]`))
      el.removeAttribute(FOCUS_ACTIVE_ATTR);
  };
}
