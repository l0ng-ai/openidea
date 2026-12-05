/**
 * Bridge from the Project tree store to plugin workbench events.
 * Kept tiny so `project-tree/store` does not import `runtimeUi`.
 */

type Listener = (paths: readonly string[]) => void;

let listener: Listener | null = null;

/** Registered by the plugin runtime while the workbench UI is live. */
export function onProjectTreeExpanded(next: Listener | null) {
  listener = next;
}

/** Absolute directory paths newly expanded in the Project tree. */
export function notifyProjectTreeExpanded(paths: readonly string[]) {
  if (!paths.length || !listener) return;
  listener(paths);
}
