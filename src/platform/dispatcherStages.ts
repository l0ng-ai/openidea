import { installKeyboardDispatcher } from "./keymap";
import { featuresReady, interactiveFeaturesReady } from "./startupReadiness";

/**
 * Installs the keyboard dispatcher as feature activation progresses, and again whenever a later
 * stage of it completes. Features register capture-phase key handlers when they activate, and
 * those run ahead of the dispatcher only when they were registered before it (the terminal keeps
 * ⌘K from the keymap that way): installing the dispatcher again puts it behind the handlers of
 * the stage that just finished. Keys held for an action such a stage registers are replayed
 * after that. `release` runs after each install and must be idempotent (the queued early keys
 * are). Returns what uninstalls the dispatcher.
 */
export function dispatchAfterFeatureStages(release: () => void): () => void {
  let uninstall: (() => void) | null = null;
  let disposed = false;
  const install = () => {
    if (disposed) return;
    uninstall?.();
    uninstall = installKeyboardDispatcher();
    release();
  };
  void interactiveFeaturesReady().then(install);
  void featuresReady().then(install);
  return () => {
    disposed = true;
    uninstall?.();
    uninstall = null;
  };
}
