type Point = { clientX: number; clientY: number };

/** Where the pointer was at the last key press, until it moves or the wheel scrolls. */
let held: Point | null = null;
let last: Point | null = null;

/**
 * Whether the pointer still rests where it was when a key was pressed. Rows that scroll or appear under it
 * then are not hovered, though the browser reports them entered (WebKit also a move at the same place):
 * the keyboard keeps the selection, as in menus.
 */
export function pointerRests({ clientX, clientY }: Point): boolean {
  // Mouse events report whole pixels where pointer events don't.
  return !!held && Math.abs(held.clientX - clientX) < 1 && Math.abs(held.clientY - clientY) < 1;
}

if (typeof window !== "undefined") {
  const opts = { capture: true, passive: true };
  window.addEventListener("keydown", () => (held = last), opts);
  window.addEventListener("wheel", () => (held = null), opts);
  window.addEventListener(
    "pointermove",
    (e) => {
      if (!pointerRests(e)) held = null;
      last = { clientX: e.clientX, clientY: e.clientY };
    },
    opts,
  );
}
