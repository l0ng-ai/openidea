/**
 * Keyboard focus for a window that has none. A new window's page starts with nothing focused, and
 * keys that need a focused element (F7 in a diff, arrows in a tree) do nothing until a click.
 * Every window used to place focus itself, and the ones that didn't shipped without it (the diff
 * window, the comparison window). This places it for them:
 *
 * - while the window opens, as soon as its content can take focus;
 * - when the focused element is removed (the content replaced, such as the next diff).
 *
 * A window marks where its focus belongs with `[data-autofocus]` (Settings and the dialog windows
 * already do). Without one, the first editor host, tree, grid, list or editor text gets it.
 * Focus the user moved stays where it is: a click on empty space leaves nothing focused on purpose.
 */

/** In order of preference; within each, the first in document order. */
const TARGETS = [
  "[data-autofocus]",
  "[data-editor-focus]",
  '[role="tree"]',
  '[role="treegrid"]',
  '[role="grid"]',
  '[role="listbox"]',
  ".cm-content",
];

/** How long a window may take to show content that can take focus. */
const OPENING_MS = 15_000;

const nothingFocused = (doc: Document) => !doc.activeElement || doc.activeElement === doc.body;

function usable(el: HTMLElement): boolean {
  if (!el.isConnected || el.closest("[hidden], [inert], [aria-hidden='true']")) return false;
  if (el.matches(":disabled")) return false;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = el.ownerDocument.defaultView?.getComputedStyle(node);
    if (!style) continue;
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  }
  const editable = el.isContentEditable || el.getAttribute("contenteditable") === "true";
  return editable || el.hasAttribute("tabindex") || el.tabIndex >= 0;
}

function* focusTargets(root: ParentNode): Generator<HTMLElement> {
  for (const selector of TARGETS)
    for (const el of root.querySelectorAll<HTMLElement>(selector)) if (usable(el)) yield el;
}

/** Where focus goes in `root` when nothing has it, or null when nothing there can take it. */
export function initialFocusTarget(root: ParentNode): HTMLElement | null {
  return focusTargets(root).next().value ?? null;
}

/** Tries candidates in order until one accepts focus; disabled or CSS-hidden ones don't block fallbacks. */
function focusInitialTarget(root: ParentNode, doc: Document): boolean {
  for (const el of focusTargets(root)) {
    el.focus({ preventScroll: true });
    if (!nothingFocused(doc)) return true;
  }
  return false;
}

/**
 * Installs the rule on `win`'s document. `warn` reports a window whose content never offered a
 * focus target while opening (development builds), so a new kind of window can't ship without one.
 */
export function installInitialFocus(
  win: Window = window,
  warn: (message: string) => void = import.meta.env.DEV ? (m) => console.warn(m) : () => {},
): () => void {
  const doc = win.document;
  /** Until something has focus, the user acts, or the window gives up waiting. */
  let opening = true;
  /** The element that last had focus: once it is gone with nothing focused, the content was replaced. */
  let last: Element | null = null;
  /** A replacement is still awaited: keep trying until one actually accepts focus. */
  let restoring = false;

  const place = () => !nothingFocused(doc) || focusInitialTarget(doc, doc);
  const endOpening = () => {
    opening = false;
    clearTimeout(deadline);
  };
  const deadline = setTimeout(() => {
    if (!opening) return;
    endOpening();
    warn("This window opened with nothing to focus: mark its focus target with data-autofocus.");
  }, OPENING_MS);

  const observer = new MutationObserver(() => {
    if (opening) {
      if (place()) endOpening();
    } else if (restoring) {
      if (place()) restoring = false;
    } else if (last && !last.isConnected && nothingFocused(doc)) {
      restoring = !place();
    }
  });
  const onFocusIn = (e: FocusEvent) => {
    last = e.target as Element;
  };
  // The user took over: leave focus where they put it.
  const onInput = () => {
    if (opening) endOpening();
    restoring = false;
  };

  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("pointerdown", onInput, true);
  doc.addEventListener("keydown", onInput, true);
  observer.observe(doc.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["hidden", "inert"],
  });
  if (place()) endOpening();
  return () => {
    endOpening();
    observer.disconnect();
    doc.removeEventListener("focusin", onFocusIn, true);
    doc.removeEventListener("pointerdown", onInput, true);
    doc.removeEventListener("keydown", onInput, true);
  };
}
