/**
 * Splash hold for the window's startup launch. The workbench mounts before the
 * deferred app feature installs launch handling, so the hold is registered
 * before the first frame and released when the launch opens its project (or
 * settles with nothing to open).
 */
let release!: () => void;
let hold: Promise<void> = new Promise<void>((resolve) => {
  release = resolve;
});
let released = false;
let installed = false;

/** The promise the splash waits on; call before `hideSplash()`. */
export function startupSplashHold(): Promise<void> {
  return hold;
}

/** The app feature's launch handling has been installed (it will release the hold). */
export function startupLaunchHandlingInstalled(): void {
  installed = true;
}

/** Whether launch handling was installed; used to release the splash when it never is. */
export function startupLaunchHandlingWasInstalled(): boolean {
  return installed;
}

/** Uncovers the splash (project started opening, or the launch settled). */
export function releaseStartupSplash(): void {
  if (released) return;
  released = true;
  release();
}

/** Tests only. */
export function _resetStartupSplashForTests(): void {
  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  released = false;
  installed = false;
}
