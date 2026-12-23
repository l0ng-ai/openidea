/**
 * Whether every deferred feature finished activating. Features that restore
 * state (editor sessions, tool window layouts, the startup launch) wait for
 * this so editor kinds and tool windows are registered before they run.
 */
let ready: Promise<void> = Promise.resolve();
let finish: (() => void) | null = null;

/** Starts a new readiness period (called by `activateFeatures`). */
export function beginFeaturesReady(): void {
  ready = new Promise<void>((resolve) => {
    finish = resolve;
  });
}

/** Marks the current readiness period done. */
export function finishFeaturesReady(): void {
  const resolve = finish;
  finish = null;
  resolve?.();
}

/** Resolves once every deferred feature finished activating. */
export function featuresReady(): Promise<void> {
  return ready;
}

/** Synchronous check for callers that cannot wait (e.g. a save triggered before activation finishes). */
export function featuresReadyNow(): boolean {
  return finish === null;
}

/** Tests only. */
export function _resetFeaturesReadyForTests(): void {
  ready = Promise.resolve();
  finish = null;
}
