/**
 * Whether every deferred feature finished activating. Features that restore
 * state (editor sessions, tool window layouts, the startup launch) wait for
 * this so editor kinds and tool windows are registered before they run.
 */
let ready: Promise<void> = Promise.resolve();
let finish: (() => void) | null = null;

/**
 * Whether the features needed to handle input and open the editor are active
 * (keymap claims, actions, editor service, overlays). The global dispatcher
 * and queued early keys wait only for these, not for the rest of the workbench.
 */
let interactive: Promise<void> = Promise.resolve();
let finishInteractive: (() => void) | null = null;

/** Starts a new readiness period (called by `activateFeatures`). */
export function beginFeaturesReady(): void {
  ready = new Promise<void>((resolve) => {
    finish = resolve;
  });
  interactive = new Promise<void>((resolve) => {
    finishInteractive = resolve;
  });
}

/** Marks the current readiness period done. */
export function finishFeaturesReady(): void {
  const resolve = finish;
  finish = null;
  resolve?.();
}

/** Marks the features on the first-interaction path done. */
export function finishInteractiveReady(): void {
  const resolve = finishInteractive;
  finishInteractive = null;
  resolve?.();
}

/** Resolves once every deferred feature finished activating. */
export function featuresReady(): Promise<void> {
  return ready;
}

/** Resolves once the features needed to handle early input finished activating. */
export function interactiveFeaturesReady(): Promise<void> {
  return interactive;
}

/** Synchronous check for callers that cannot wait (e.g. a save triggered before activation finishes). */
export function featuresReadyNow(): boolean {
  return finish === null;
}

/** Tests only. */
export function _resetFeaturesReadyForTests(): void {
  ready = Promise.resolve();
  finish = null;
  interactive = Promise.resolve();
  finishInteractive = null;
}
