/**
 * Where the image diff's swipe divider sits, as a percentage of the image's width:
 * left of it shows the before revision, right of it the after one.
 */

/**
 * The divider's position when a diff opens.
 */
export const INITIAL_SWIPE_POSITION = 50;

const SMALL_STEP = 1;
const LARGE_STEP = 10;

function clampPosition(position: number): number {
  return Math.min(100, Math.max(0, position));
}

/**
 * The divider position under a pointer at `pointerX`, for an image that starts at
 * `planeLeft` and is `planeWidth` wide (client pixels); clamped to the image.
 */
export function swipePositionAt(pointerX: number, planeLeft: number, planeWidth: number): number {
  if (planeWidth <= 0) {
    return INITIAL_SWIPE_POSITION;
  }
  return clampPosition((100 * (pointerX - planeLeft)) / planeWidth);
}

/**
 * The divider position after a key press, as a slider moves: the arrow keys by 1%
 * (10% with Shift), Page Up/Down by 10%, Home and End to the edges. Null for other keys.
 */
export function swipePositionAfterKey(key: string, shiftKey: boolean, position: number): number | null {
  const arrowStep = shiftKey ? LARGE_STEP : SMALL_STEP;
  const steps: Record<string, number> = {
    ArrowLeft: -arrowStep,
    ArrowDown: -arrowStep,
    ArrowRight: arrowStep,
    ArrowUp: arrowStep,
    PageDown: -LARGE_STEP,
    PageUp: LARGE_STEP,
  };
  if (key === "Home") {
    return 0;
  }
  if (key === "End") {
    return 100;
  }
  const step = steps[key];
  if (step === undefined) {
    return null;
  }
  return clampPosition(Math.round(position) + step);
}
