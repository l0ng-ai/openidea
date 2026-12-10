/**
 * The phone starts only the features of its fixed pages. Showing another tool window starts
 * its feature; More, which lists every tool window, starts them all.
 */
let start: ((toolWindow?: string) => void) | undefined;

export function setDeferredFeatures(activate: (toolWindow?: string) => void) {
  start = activate;
}

/** Starts the feature of `toolWindow`, or every one not started yet. */
export function startDeferredFeatures(toolWindow?: string) {
  start?.(toolWindow);
}
